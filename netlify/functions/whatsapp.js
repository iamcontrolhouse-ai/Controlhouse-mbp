// Bandeja de WhatsApp y usuarios del panel.
// Variables: DASHBOARD_KEY, SUPABASE_URL, SUPABASE_SECRET_KEY, WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, META_APP_SECRET
const crypto = require("crypto");

const NECESARIAS = ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_ID", "META_APP_SECRET"];
const VENTANA = 24 * 60 * 60 * 1000;
const graph = (ruta) => "https://graph.facebook.com/" + (process.env.META_API_VERSION || "v26.0") + "/" + ruta;
const hash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

async function db(ruta, opciones = {}) {
  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, "Content-Type": "application/json", Prefer: "return=representation" };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  const r = await fetch(process.env.SUPABASE_URL + "/rest/v1/" + ruta, { ...opciones, headers });
  const texto = await r.text();
  if (!r.ok) { const e = new Error("Supabase " + r.status + ": " + texto); e.status = r.status; throw e; }
  return texto ? JSON.parse(texto) : null;
}

// Devuelve { nombre, rol } o null. La clave maestra es el Admin; el resto sale de panel_usuarios.
async function autenticar(event) {
  const clave = event.headers["x-clave"];
  if (!clave) return null;
  const maestra = process.env.DASHBOARD_KEY;
  if (maestra && crypto.timingSafeEqual(Buffer.from(hash(clave)), Buffer.from(hash(maestra)))) return { nombre: "Admin", rol: "admin" };
  const [u] = await db("panel_usuarios?select=nombre,rol&activo=is.true&clave_hash=eq." + hash(clave));
  return u || null;
}

const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });
const conv = (tel, extra = "") => "wa_conversaciones?telefono=eq." + tel + extra;
const cambiar = (ruta, datos) => db(ruta, { method: "PATCH", body: JSON.stringify(datos) });

async function verMedia(id) {
  const [m] = await db("wa_mensajes?select=media_id&id=eq." + id);
  if (!m || !m.media_id) return json(404, { error: "No hay archivo" });
  const auth = { headers: { Authorization: "Bearer " + process.env.WHATSAPP_TOKEN } };
  const info = await fetch(graph(encodeURIComponent(m.media_id)), auth);
  if (!info.ok) return json(502, { error: "Meta ya no tiene ese archivo" });
  const { url, mime_type, file_size } = await info.json();
  if (file_size > 4 * 1024 * 1024) return json(413, { error: "El archivo es muy pesado para verlo acá" });
  const r = await fetch(url, auth);
  if (!r.ok) return json(502, { error: "No se pudo descargar" });
  return {
    statusCode: 200, isBase64Encoded: true,
    headers: { "Content-Type": mime_type || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    body: Buffer.from(await r.arrayBuffer()).toString("base64"),
  };
}

async function enviar(yo, tel, textoCrudo) {
  const texto = String(textoCrudo || "").trim();
  if (!texto || texto.length > 4096) return json(400, { error: "El mensaje está vacío o es demasiado largo" });
  if (NECESARIAS.some((v) => !process.env[v])) return json(503, { error: "WhatsApp todavía no está conectado" });

  let [c] = await db(conv(tel));
  if (!c) return json(404, { error: "No existe esa conversación" });
  if (c.asignado_a && c.asignado_a !== yo.nombre) return json(409, { error: "La está atendiendo " + c.asignado_a });
  if (!c.ultimo_entrante_at || Date.now() - new Date(c.ultimo_entrante_at) > VENTANA)
    return json(422, { error: "Pasaron más de 24 horas desde su último mensaje: hace falta una plantilla aprobada" });
  if (!c.asignado_a) {
    [c] = await cambiar(conv(tel, "&asignado_a=is.null"), { asignado_a: yo.nombre });
    if (!c) return json(409, { error: "Otra persona la tomó recién" });
  }

  const r = await fetch(graph(process.env.WHATSAPP_PHONE_ID + "/messages"), {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.WHATSAPP_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: tel, type: "text", text: { body: texto } }),
  });
  const res = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("Meta:", r.status, res.error && res.error.code, res.error && res.error.message);
    return json(502, { error: "Meta no lo aceptó (código " + ((res.error && res.error.code) || r.status) + ")" });
  }
  // Ya salió: si falla el guardado se avisa, para que nadie lo mande dos veces
  try {
    await db("wa_mensajes", { method: "POST", body: JSON.stringify({ wamid: res.messages[0].id, telefono: tel, direccion: "sale", autor: yo.nombre, texto, estado: "sent" }) });
    await cambiar(conv(tel), { ultimo_texto: texto.slice(0, 120), ultimo_at: new Date().toISOString(), sin_leer: 0, cerrada: false });
  } catch (e) {
    console.error("Enviado sin guardar:", e.message);
    return json(200, { ok: true, aviso: "Se envió, pero no quedó guardado en el panel. No lo mandes de nuevo." });
  }
  return json(200, { ok: true });
}

async function usuarios(yo, d) {
  if (yo.rol !== "admin") return json(403, { error: "Solo un administrador maneja usuarios" });
  if (d.accion === "usuarios") return json(200, await db("panel_usuarios?select=id,nombre,rol,activo&order=nombre"));
  if (d.accion === "usuarioBaja") {
    if (!Number.isInteger(d.id)) return json(400, { error: "Usuario inválido" });
    const [u] = await cambiar("panel_usuarios?id=eq." + d.id, { activo: false });
    if (u) await cambiar("wa_conversaciones?asignado_a=eq." + encodeURIComponent(u.nombre), { asignado_a: null });
    return json(200, { ok: true });
  }
  const nombre = String(d.nombre || "").trim();
  if (!/^[\p{L}\p{N} ]{2,40}$/u.test(nombre) || /^admin$/i.test(nombre)) return json(400, { error: "Usá un nombre de 2 a 40 letras" });
  const clave = "ch-" + crypto.randomBytes(12).toString("hex").match(/.{6}/g).join("-");
  const fila = { clave_hash: hash(clave), rol: ["admin", "marketing"].includes(d.rol) ? d.rol : "equipo", activo: true };
  // Si ya existía, le cambia la clave y lo reactiva
  const [previo] = await cambiar("panel_usuarios?nombre=eq." + encodeURIComponent(nombre), fila);
  if (!previo) await db("panel_usuarios", { method: "POST", body: JSON.stringify({ nombre, ...fila }) });
  return json(200, { nombre, clave });
}

exports.autenticar = autenticar;
exports.handler = async (event) => {
  try {
    const yo = await autenticar(event);
    if (!yo) return json(401, { error: "Clave incorrecta" });

    if (event.httpMethod === "GET") {
      const q = event.queryStringParameters || {};
      if (q.accion === "yo") return json(200, { ...yo, falta: NECESARIAS.filter((v) => !process.env[v]) });
      if (q.accion === "media") return /^\d+$/.test(q.id || "") ? await verMedia(q.id) : json(400, { error: "Archivo inválido" });
      if (q.accion === "bandeja") {
        const tel = /^\d{5,20}$/.test(q.tel || "") ? q.tel : null;
        const [lista, mensajes] = await Promise.all([
          db("wa_conversaciones?select=*&order=ultimo_at.desc&limit=200"),
          tel ? db("wa_mensajes?select=id,direccion,autor,tipo,texto,media_id,estado,error,created_at&telefono=eq." + tel + "&order=created_at.desc,id.desc&limit=100") : [],
        ]);
        return json(200, { lista, mensajes: mensajes.reverse() });
      }
      return json(400, { error: "Acción desconocida" });
    }

    if (event.httpMethod !== "POST") return json(405, { error: "Método no permitido" });
    let d;
    try { d = JSON.parse(event.body) || {}; } catch { return json(400, { error: "JSON inválido" }); }
    if (["usuarios", "usuarioCrear", "usuarioBaja"].includes(d.accion)) return await usuarios(yo, d);

    const tel = String(d.tel || "");
    if (!/^\d{5,20}$/.test(tel)) return json(400, { error: "Teléfono inválido" });
    if (d.accion === "enviar") return await enviar(yo, tel, d.texto);
    if (d.accion === "leer") { await cambiar(conv(tel), { sin_leer: 0 }); return json(200, { ok: true }); }
    if (d.accion === "tomar") {
      const filas = await cambiar(conv(tel, d.forzar === true ? "" : "&asignado_a=is.null"), { asignado_a: yo.nombre, cerrada: false });
      return filas.length ? json(200, { ok: true }) : json(409, { error: "Otra persona ya la tomó" });
    }
    if (d.accion === "soltar") { await cambiar(conv(tel), { asignado_a: null }); return json(200, { ok: true }); }
    if (d.accion === "cerrar") { await cambiar(conv(tel), { cerrada: true, sin_leer: 0 }); return json(200, { ok: true }); }
    return json(400, { error: "Acción desconocida" });
  } catch (e) {
    console.error(e.message);
    return json(500, { error: "Error interno, probá de nuevo" });
  }
};
