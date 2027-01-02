// Mensajes directos de Instagram en la misma bandeja que WhatsApp.
// Variable: META_IG_TOKEN (llave de Meta con instagram_manage_messages y acceso a la página)
// Meta no avisa los mensajes hasta verificar el negocio: el panel pregunta mientras alguien lo tiene abierto.
const crypto = require("crypto");
const { db, autenticar } = require("./whatsapp.js");

const PAGINA = process.env.META_PAGE_ID || "1341454692376612";
const GRAPH = "https://graph.facebook.com/" + (process.env.META_ADS_API_VERSION || "v27.0") + "/";
const CADA = 40000; // entre todos los que tengan el panel abierto, una consulta cada 40 segundos
const DIA = 864e5;

async function graph(ruta, llave, datos) {
  const r = await fetch(GRAPH + ruta, {
    method: datos ? "POST" : "GET", signal: AbortSignal.timeout(9000),
    headers: { Authorization: "Bearer " + llave, "Content-Type": "application/json" }, body: datos && JSON.stringify(datos),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const x = j.error || {}; const e = new Error("Meta " + (x.code || r.status) + ": " + (x.message || "")); e.codigo = x.code; e.sub = x.error_subcode; throw e; }
  return j;
}

let pagina = null;
async function llaveDePagina() {
  if (pagina && Date.now() - pagina.t < 3600000) return pagina;
  const p = await graph(PAGINA + "?fields=access_token,instagram_business_account", process.env.META_IG_TOKEN);
  if (!p.access_token || !p.instagram_business_account) throw new Error("La llave no tiene acceso a la página o a su Instagram");
  return (pagina = { t: Date.now(), llave: p.access_token, ig: p.instagram_business_account.id });
}

function leer(m) {
  const a = m.attachments && m.attachments.data && m.attachments.data[0];
  const texto = String(m.message || "").trim();
  if (!a) return { tipo: texto ? "text" : "otro", texto: texto || "Mensaje que solo se ve en Instagram", media: null };
  const [tipo, etiqueta, url] = a.image_data ? ["image", "Foto", a.image_data.url] : a.video_data ? ["video", "Video", a.video_data.url]
    : /^audio/.test(a.mime_type || "") ? ["audio", "Audio", a.file_url] : ["document", "Archivo", a.file_url];
  return { tipo, texto: texto ? etiqueta + ": " + texto : etiqueta, media: url ? "ig:" + url : null };
}

async function guardarChat(c, ig, llave) {
  const otro = ((c.participants && c.participants.data) || []).find((p) => p.id !== ig);
  if (!otro || !/^\d{5,20}$/.test(otro.id)) return 0;
  const tel = "ig" + otro.id, nombre = otro.username ? "@" + otro.username : "Instagram";
  const { messages } = await graph(c.id + "?fields=messages.limit(20){id,created_time,from,message,attachments}", llave);
  const todos = ((messages && messages.data) || []).filter((m) => m.id && m.from && m.created_time).reverse();
  if (!todos.length) return 0;
  const ya = await db("wa_mensajes?select=id,wamid,texto,direccion,created_at&telefono=eq." + tel + "&order=id.desc&limit=200");
  const vistos = new Set(ya.map((m) => m.wamid));
  let nuevos = 0, ultimo = null;
  for (const m of todos) {
    if (vistos.has(m.id)) continue;
    const at = new Date(m.created_time).toISOString(), x = leer(m);
    if (m.from.id !== ig) {
      if (await db("rpc/wa_recibir", { method: "POST", body: JSON.stringify({ p_wamid: m.id, p_tel: tel, p_nombre: nombre, p_tipo: x.tipo, p_texto: x.texto, p_media: x.media, p_at: at }) })) nuevos++;
      ultimo = "entra"; continue;
    }
    // Salió de nuestra cuenta: es el eco de algo que mandó el panel, o alguien contestó desde la app
    const eco = ya.find((p) => p.direccion === "sale" && p.wamid.startsWith("igs-") && p.texto.trim() === x.texto && Math.abs(Date.parse(p.created_at) - Date.parse(at)) < 900000);
    if (eco) { eco.wamid = m.id; await db("wa_mensajes?id=eq." + eco.id, { method: "PATCH", body: JSON.stringify({ wamid: m.id }) }).catch((e) => { if (e.status !== 409) throw e; }); continue; }
    await db("wa_conversaciones?on_conflict=telefono", { method: "POST", body: JSON.stringify({ telefono: tel, nombre, ultimo_at: at }) }, "resolution=ignore-duplicates");
    await db("wa_mensajes?on_conflict=wamid", { method: "POST", body: JSON.stringify({ wamid: m.id, telefono: tel, direccion: "sale", autor: "Instagram", tipo: x.tipo, texto: x.texto, media_id: x.media, estado: "sent", created_at: at }) }, "resolution=ignore-duplicates,return=minimal");
    ultimo = { x, at };
  }
  // Si lo último fue nuestro, ya está contestado
  if (ultimo && ultimo !== "entra") await db("wa_conversaciones?telefono=eq." + tel + "&ultimo_at=lte." + ultimo.at, { method: "PATCH", body: JSON.stringify({ ultimo_texto: ultimo.x.texto.slice(0, 120), ultimo_at: ultimo.at, sin_leer: 0 }) });
  return nuevos;
}

async function sincronizar() {
  const ahora = new Date();
  const [turno] = await db("wa_ajustes?clave=eq.ig_turno&actualizado=lt." + new Date(ahora - CADA).toISOString(), { method: "PATCH", body: JSON.stringify({ actualizado: ahora.toISOString() }) });
  if (!turno) return { ok: true }; // otro equipo acaba de preguntar
  const { llave, ig } = await llaveDePagina();
  // La primera vez trae los últimos 7 días
  const hasta = Date.parse(turno.valor) || ahora - 7 * DIA;
  const { data = [] } = await graph(PAGINA + "/conversations?platform=instagram&fields=updated_time,participants&limit=15", llave);
  const cambiados = data.filter((c) => Date.parse(c.updated_time) > hasta - 60000).slice(0, 15);
  const r = await Promise.allSettled(cambiados.map((c) => guardarChat(c, ig, llave)));
  const mal = r.filter((x) => x.status === "rejected");
  mal.forEach((x) => console.error("Instagram:", x.reason.message));
  // Solo avanza si entró todo, así lo que falló se vuelve a pedir
  const max = Math.max(hasta, ...cambiados.map((c) => Date.parse(c.updated_time)));
  if (!mal.length && max > hasta) await db("wa_ajustes?clave=eq.ig_turno", { method: "PATCH", body: JSON.stringify({ valor: new Date(max).toISOString() }) });
  if (mal.length) throw mal[0].reason;
  return { ok: true, nuevos: r.reduce((a, x) => a + x.value, 0) };
}

const motivo = (e) => e.codigo === 190 ? "La llave de Instagram venció. Hay que generar otra."
  : [10, 200].includes(e.codigo) && e.sub === 2534022 ? "Pasaron más de 24 horas desde su último mensaje. Contestale desde la app de Instagram."
  : [3, 10, 200].includes(e.codigo) ? "Meta todavía no deja contestar desde el panel (código " + e.codigo + "). Contestale desde la app de Instagram."
  : "Instagram no respondió bien" + (e.codigo ? " (código " + e.codigo + ")" : "") + ".";

async function responder(tel, texto, autor) {
  const [fila] = await db("wa_mensajes", { method: "POST", body: JSON.stringify({ wamid: "igs-" + crypto.randomUUID(), telefono: tel, direccion: "sale", autor, texto, estado: "pending" }) });
  try {
    const { llave } = await llaveDePagina();
    await graph(PAGINA + "/messages", llave, { recipient: { id: tel.slice(2) }, messaging_type: "RESPONSE", message: { text: texto } });
  } catch (e) {
    console.error("Instagram:", e.message);
    const error = e.codigo ? motivo(e) : "No hubo respuesta. Fijate en Instagram si salió antes de repetirlo";
    await db("wa_mensajes?id=eq." + fila.id, { method: "PATCH", body: JSON.stringify({ estado: "failed", error }) });
    return { error };
  }
  await db("wa_mensajes?id=eq." + fila.id, { method: "PATCH", body: JSON.stringify({ estado: "sent" }) }).catch((e) => console.error(e.message));
  await db("wa_conversaciones?telefono=eq." + tel, { method: "PATCH", body: JSON.stringify({ ultimo_texto: texto.slice(0, 120), ultimo_at: new Date().toISOString(), cerrada: false, sin_leer: 0, seguimiento: null }) }).catch((e) => console.error(e.message));
  return { ok: true };
}

exports.responder = responder;
exports.handler = async (event) => {
  const json = (statusCode, o) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(o) });
  try {
    if (event.httpMethod !== "POST") return json(405, { error: "Método no permitido" });
    if (!(await autenticar(event))) return json(401, { error: "Clave incorrecta" });
    if (!process.env.META_IG_TOKEN) return json(200, { ok: true, falta: true });
    return json(200, await sincronizar());
  } catch (e) {
    console.error("Instagram:", e.message);
    return json(200, { error: motivo(e) });
  }
};
