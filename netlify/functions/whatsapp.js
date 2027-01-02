// Bandeja de WhatsApp y usuarios del panel.
// Variables: DASHBOARD_KEY, SUPABASE_URL, SUPABASE_SECRET_KEY
// Por QR: WASENDER_API_KEY, WASENDER_WEBHOOK_SECRET. API oficial: WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, META_APP_SECRET
// Para pasar a la API oficial: cargar las tres de Meta y borrar WASENDER_API_KEY.
const crypto = require("crypto");

const META = ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_ID", "META_APP_SECRET"];
const WASENDER = ["WASENDER_API_KEY", "WASENDER_WEBHOOK_SECRET"];
const WASENDER_URL = "https://www.wasenderapi.com/api";
const falta = (lista) => lista.filter((v) => !process.env[v]);
const porQR = () => !!process.env.WASENDER_API_KEY || falta(META).length > 0;
const faltantes = () => falta(porQR() ? WASENDER : META);
const VENTANA = 24 * 60 * 60 * 1000;
const graph = (ruta) => "https://graph.facebook.com/" + (process.env.META_API_VERSION || "v26.0") + "/" + ruta;
const hash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

async function db(ruta, opciones = {}, prefer = "return=representation") {
  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, "Content-Type": "application/json", Prefer: prefer };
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

async function mediaQR(guardado) {
  const { clave, datos } = JSON.parse(guardado);
  const info = await fetch(WASENDER_URL + "/decrypt-media", {
    method: "POST", headers: { Authorization: "Bearer " + process.env.WASENDER_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ data: { messages: { key: { id: crypto.randomUUID() }, message: { [clave]: datos } } } }),
  });
  const { publicUrl } = info.ok ? await info.json() : {};
  if (!publicUrl) return json(502, { error: "WhatsApp ya no tiene ese archivo" });
  const r = await fetch(publicUrl);
  if (!r.ok) return json(502, { error: "No se pudo descargar" });
  const archivo = Buffer.from(await r.arrayBuffer());
  if (archivo.length > 4 * 1024 * 1024) return json(413, { error: "El archivo es muy pesado para verlo acá" });
  return {
    statusCode: 200, isBase64Encoded: true,
    headers: { "Content-Type": datos.mimetype || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    body: archivo.toString("base64"),
  };
}

async function verMedia(id) {
  const [m] = await db("wa_mensajes?select=media_id&id=eq." + id);
  if (!m || !m.media_id) return json(404, { error: "No hay archivo" });
  if (m.media_id.startsWith("ig:")) {
    const u = new URL(m.media_id.slice(3));
    if (u.protocol !== "https:" || !/(^|\.)(fbcdn\.net|cdninstagram\.com|fbsbx\.com)$/.test(u.hostname)) return json(400, { error: "Archivo inválido" });
    const r = await fetch(u, { redirect: "error" });
    if (!r.ok) return json(502, { error: "Instagram ya no tiene ese archivo" });
    const archivo = Buffer.from(await r.arrayBuffer());
    if (archivo.length > 4 * 1024 * 1024) return json(413, { error: "El archivo es muy pesado para verlo acá" });
    return { statusCode: 200, isBase64Encoded: true, headers: { "Content-Type": r.headers.get("content-type") || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }, body: archivo.toString("base64") };
  }
  if (m.media_id.startsWith("ws:")) return mediaQR(m.media_id.slice(3));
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

// Pide el envío a Wasender. "para" es +teléfono o el identificador de un grupo.
async function mandar(para, texto) {
  let error;
  for (let intento = 0; intento < 2; intento++) {
    try {
      const r = await fetch(WASENDER_URL + "/send-message", {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { Authorization: "Bearer " + process.env.WASENDER_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ to: para, text: texto }),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok && res.success !== false) return { msgId: res.data && res.data.msgId };
      console.error("Wasender:", r.status, res.message);
      error = "WhatsApp no lo aceptó (código " + r.status + ")";
      // La protección de cuenta permite un mensaje cada 5 segundos
      if (r.status !== 429 || Number(res.retry_after) > 10) break;
      if (intento === 0) await new Promise((s) => setTimeout(s, (Number(res.retry_after) || 5) * 1000 + 500));
    } catch (e) {
      // Sin respuesta no se sabe si salió: no se reintenta, para no mandarlo dos veces
      console.error("Wasender:", e.message);
      return { error: "No hubo respuesta. Fijate en el celular si salió antes de repetirlo" };
    }
  }
  return { error };
}

// Mensaje a un cliente. Se guarda antes de enviar, para reconocer después el eco que manda WhatsApp.
async function despachar(tel, texto, autor) {
  const [fila] = await db("wa_mensajes", { method: "POST", body: JSON.stringify({ wamid: "ws-" + crypto.randomUUID(), telefono: tel, direccion: "sale", autor, texto, estado: "pending" }) });
  const { error, msgId } = await mandar("+" + tel, texto);
  if (error) { await cambiar("wa_mensajes?id=eq." + fila.id, { estado: "failed", error }); return { ok: false, error }; }
  // Aceptado no es entregado: con este número después se consulta si salió de verdad
  if (msgId) await cambiar("wa_mensajes?id=eq." + fila.id + "&wamid=eq." + fila.wamid, { wamid: "ws-m" + msgId }).catch((e) => console.error(e.message));
  // Lo que contesta Chloe queda como sin leer, para que el equipo lo vea
  await cambiar(conv(tel), { ultimo_texto: texto.slice(0, 120), ultimo_at: new Date().toISOString(), cerrada: false, ...(autor === "Chloe" ? {} : { sin_leer: 0, seguimiento: null }) })
    .catch((e) => console.error("Enviado sin actualizar:", e.message));
  return { ok: true };
}

const pedirWasender = async (ruta) => {
  const r = await fetch(WASENDER_URL + ruta, { headers: { Authorization: "Bearer " + process.env.WASENDER_API_KEY }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error("Wasender " + ruta.split("/")[1] + " " + r.status);
  return r.json();
};

// Pregunta a Wasender por los mensajes que todavía no confirmó
async function confirmar(mensajes) {
  const edad = (m) => Date.now() - Date.parse(m.created_at);
  const dudosos = mensajes.filter((m) => m.direccion === "sale" && m.estado === "pending" && edad(m) > 8000).slice(0, 3);
  await Promise.all(dudosos.map(async (m) => {
    let estado, clave;
    try {
      if (/^ws-m\d+$/.test(m.wamid)) {
        const { data } = await pedirWasender("/messages/" + m.wamid.slice(4) + "/info");
        estado = { 0: "failed", 2: "sent", 3: "delivered", 4: "read", 5: "read" }[data && data.status];
        clave = data && data.key && data.key.id;
      }
    } catch (e) { console.error(e.message); }
    if (estado) {
      m.estado = estado; m.error = estado === "failed" ? "WhatsApp no lo entregó" : null;
      await cambiar("wa_mensajes?id=eq." + m.id, { estado, error: m.error });
      if (clave) await cambiar("wa_mensajes?id=eq." + m.id, { wamid: clave }).catch((e) => { if (e.status !== 409) throw e; });
    } else if (edad(m) > 90000) m.error = "Wasender no confirmó que haya salido";
  }));
}

// Grupos que conocemos por fuera de la lista de Wasender: { identificador: nombre }
async function gruposVistos() {
  const [a] = await db("wa_ajustes?select=valor&clave=eq.grupos_vistos");
  try { return JSON.parse(a.valor) || {}; } catch { return {}; }
}
async function recordarGrupo(id, nombre) {
  const vistos = await gruposVistos();
  if (vistos[id] && (!nombre || vistos[id] === nombre)) return;
  if (!nombre) nombre = await pedirWasender("/groups/" + encodeURIComponent(id) + "/metadata").then((r) => r.data && r.data.subject, (e) => { console.error(e.message); }) || "Grupo sin nombre";
  const lista = Object.entries({ ...vistos, [id]: nombre }).slice(-30);
  await cambiar("wa_ajustes?clave=eq.grupos_vistos", { valor: JSON.stringify(Object.fromEntries(lista)) });
}

async function enviar(yo, tel, textoCrudo) {
  const texto = String(textoCrudo || "").trim();
  if (!texto || texto.length > 4096) return json(400, { error: "El mensaje está vacío o es demasiado largo" });
  const esIG = tel.startsWith("ig");
  if (esIG && texto.length > 1000) return json(400, { error: "Instagram acepta hasta 1000 letras por mensaje" });
  if (esIG ? !process.env.META_IG_TOKEN : faltantes().length) return json(503, { error: (esIG ? "Instagram" : "WhatsApp") + " todavía no está conectado" });

  let [c] = await db(conv(tel));
  if (!c) return json(404, { error: "No existe esa conversación" });
  if (c.asignado_a && c.asignado_a !== yo.nombre) return json(409, { error: "La está atendiendo " + c.asignado_a });
  if (esIG && (!c.ultimo_entrante_at || Date.now() - new Date(c.ultimo_entrante_at) > VENTANA))
    return json(422, { error: "Pasaron más de 24 horas desde su último mensaje. Contestale desde la app de Instagram" });
  if (!esIG && !porQR() && (!c.ultimo_entrante_at || Date.now() - new Date(c.ultimo_entrante_at) > VENTANA))
    return json(422, { error: "Pasaron más de 24 horas desde su último mensaje: hace falta una plantilla aprobada" });
  if (!c.asignado_a) {
    [c] = await cambiar(conv(tel, "&asignado_a=is.null"), { asignado_a: yo.nombre });
    if (!c) return json(409, { error: "Otra persona la tomó recién" });
  }

  if (esIG) {
    const r = await require("./instagram.js").responder(tel, texto, yo.nombre);
    return r.ok ? json(200, r) : json(502, { error: r.error });
  }

  if (porQR()) {
    const r = await despachar(tel, texto, yo.nombre);
    return r.ok ? json(200, r) : json(502, { error: r.error });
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
    await cambiar(conv(tel), { ultimo_texto: texto.slice(0, 120), ultimo_at: new Date().toISOString(), sin_leer: 0, cerrada: false, seguimiento: null });
  } catch (e) {
    console.error("Enviado sin guardar:", e.message);
    return json(200, { ok: true, aviso: "Se envió, pero no quedó guardado en el panel. No lo mandes de nuevo." });
  }
  return json(200, { ok: true });
}

const ORIGENES = ["Facebook Ads", "Instagram Ads", "Instagram directo", "Página web", "WhatsApp directo", "Recomendación", "Otro"];
const ETAPAS = { venta: "venta_cerrada", presupuesto: "presupuesto_enviado", interesado: "interesado", perdido: "perdido" };
const SIGUE = ["interesado", "presupuesto"]; // todavía puede comprar: se agenda cuándo volver a escribirle
const NO_CARGA = ["cliente", "ajeno"]; // ya era cliente, o no es una consulta: solo se cierra
const origenDe = (tel, valor) => db("wa_ajustes?on_conflict=clave", { method: "POST", body: JSON.stringify({ clave: "origen_" + tel, valor, actualizado: new Date().toISOString() }) }, "resolution=merge-duplicates,return=minimal");
// Solo si todavía no se sabía de dónde vino
const origenInicial = (tel, valor) => db("wa_ajustes?on_conflict=clave", { method: "POST", body: JSON.stringify({ clave: "origen_" + tel, valor, actualizado: new Date().toISOString() }) }, "resolution=ignore-duplicates,return=minimal");

// Presupuestos que manda la web. "P/001", "p001" y "1" son el mismo
const numeroDe = (v) => { const m = String(v || "").trim().match(/^p?[\s\/-]*0*(\d{1,9})$/i); return m ? Number(m[1]) : 0; };
const buscarPresupuesto = async (v) => (await db("presupuestos?select=*&id=eq." + numeroDe(v)))[0] || null;
const hoyPY = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Asuncion" });
const anotar = (data, yo, action) => { data.logs = [{ id: Date.now() + 2, user: yo.nombre, action, timestamp: new Date().toLocaleString("es-PY", { timeZone: "America/Asuncion" }) }, ...(data.logs || [])].slice(0, 100); };

// Un presupuesto aprobado es una sola obra, se apruebe desde el chat o desde Proyectos
function obraDe(data, yo, p, o) {
  const obras = data.projects = data.projects || [];
  let obra = obras.find((x) => x.presupuesto === p.numero);
  if (!obra) {
    obra = { id: Date.now() + 1, presupuesto: p.numero, cliente: p.cliente, ubicacion: p.zona || "A definir", precio: Number(p.total), costo: p.costo_completo ? Number(p.costo) : 0, fecha: hoyPY(), estado: "activo", comisionPara: yo.rol === "marketing" ? yo.nombre : "" };
    obras.push(obra);
  }
  if (o && !obra.opportunityId) obra.opportunityId = o.id;
  return obra;
}

// Cambia los datos del panel sin pisar lo que otro guardó en el medio
async function cambiarDatos(fn) {
  for (let i = 0; i < 5; i++) {
    const [fila] = await db("app_state?id=eq.1&select=data,version");
    if (!fila || !fila.data) return "vacio";
    if (fn(fila.data) === false) return "igual";
    if ((await cambiar("app_state?id=eq.1&version=eq." + fila.version + "&select=version", { data: fila.data, version: fila.version + 1, updated_at: new Date().toISOString() })).length) return "listo";
  }
  return "ocupado";
}
const marcarAprobado = (yo, p) => cambiar("presupuestos?id=eq." + p.id, { estado: "aprobado", resuelto_por: yo.nombre, resuelto_at: new Date().toISOString() });
async function aprobarPresupuesto(yo, p) {
  const r = await cambiarDatos((data) => {
    if ((data.projects || []).some((x) => x.presupuesto === p.numero)) return false;
    const o = (data.opportunities || []).filter((x) => x.presupuesto === p.numero).pop();
    obraDe(data, yo, p, o);
    if (o) { o.etapa = "venta_cerrada"; o.valor = Number(p.total); }
    anotar(data, yo, "Presupuesto aprobado: " + p.numero + " · " + p.cliente);
  });
  if (r === "vacio" || r === "ocupado") throw new Error("Estado " + r);
  if (p.estado !== "aprobado") await marcarAprobado(yo, p);
}

// Suma el resultado del chat a los datos del panel. Repetir el mismo cierre no lo carga dos veces.
function anotarCierre(data, yo, c, d, p) {
  const ops = data.opportunities = data.opportunities || [], obras = data.projects = data.projects || [];
  if (ops.some((o) => o.cierreId === d.cierre)) return false;
  const etapa = ETAPAS[d.resultado], id = Date.now();
  // Una consulta que sigue abierta se actualiza; después de una venta, es una consulta nueva
  let o = ops.filter((x) => x.telefono === c.telefono).pop();
  if (!o || o.etapa === "venta_cerrada") { o = { id, telefono: c.telefono, valor: 0 }; ops.push(o); }
  Object.assign(o, { cliente: d.nombre, origen: d.origen, etapa, cierreId: d.cierre, gestiono: yo.nombre, motivo: d.resultado === "perdido" ? d.motivo : "", seguimiento: d.seguimiento });
  if (d.valor) o.valor = d.valor;
  if (p) { o.presupuesto = p.numero; o.valor = Number(p.total); }
  if (d.resultado === "venta" && p) obraDe(data, yo, p, o);
  else if (d.resultado === "venta" && !obras.some((p) => p.opportunityId === o.id))
    obras.push({ id: id + 1, opportunityId: o.id, cliente: d.nombre, ubicacion: "A definir", precio: o.valor, costo: 0, fecha: new Date().toLocaleDateString("en-CA", { timeZone: "America/Asuncion" }), estado: "activo", comisionPara: yo.rol === "marketing" ? yo.nombre : "" });
  const nombres = { venta: "Venta cerrada", presupuesto: "Presupuesto enviado", interesado: "Interesado", perdido: "Perdido" };
  anotar(data, yo, "Chat cerrado: " + d.nombre + " · " + nombres[d.resultado] + (p ? " " + p.numero : "") + " · " + d.origen);
  return true;
}

async function cerrarChat(yo, tel, d) {
  const carga = Object.hasOwn(ETAPAS, String(d.resultado));
  if (!carga && !NO_CARGA.includes(d.resultado)) return json(400, { error: "Elegí cómo terminó el chat" });
  const [c] = await db(conv(tel));
  if (!c) return json(404, { error: "No existe esa conversación" });
  let seguimiento = null;
  if (carga) {
    const limpio = { resultado: d.resultado, origen: d.origen, cierre: String(d.cierre || ""), valor: Math.round(Number(d.valor) || 0),
      motivo: String(d.motivo || "").trim().slice(0, 80), nombre: String(d.nombre || "").trim().slice(0, 60) || c.nombre || "+" + tel,
      seguimiento: SIGUE.includes(d.resultado) && /^\d{4}-\d\d-\d\d$/.test(d.seguimiento || "") && !isNaN(Date.parse(d.seguimiento)) ? d.seguimiento : null };
    seguimiento = limpio.seguimiento;
    if (!ORIGENES.includes(limpio.origen)) return json(400, { error: "Elegí de dónde vino" });
    if (!/^[\w-]{8,60}$/.test(limpio.cierre) || limpio.valor < 0 || limpio.valor > 1e11) return json(400, { error: "Dato inválido" });
    let p = null;
    if (String(d.presupuesto || "").trim() && ["venta", "presupuesto"].includes(d.resultado)) {
      p = numeroDe(d.presupuesto) ? await buscarPresupuesto(d.presupuesto) : null;
      if (!p) return json(400, { error: "No hay ningún presupuesto con ese número" });
      if (p.estado === "perdido") return json(400, { error: "Ese presupuesto está marcado como perdido" });
    }
    if (d.resultado === "venta" && !limpio.valor && !p) return json(400, { error: "Poné el precio acordado" });
    const r = await cambiarDatos((data) => anotarCierre(data, yo, c, limpio, p));
    if (r === "vacio") return json(503, { error: "El panel todavía no tiene datos en la nube" });
    if (r === "ocupado") return json(503, { error: "El panel está ocupado, probá de nuevo" });
    if (p && d.resultado === "venta" && p.estado !== "aprobado") await marcarAprobado(yo, p);
    await origenDe(tel, limpio.origen).catch((e) => console.error("Origen:", e.message));
  }
  await cambiar(conv(tel), { cerrada: true, sin_leer: 0, avisado: false, alertado: false, etapa: carga ? d.resultado : null, seguimiento });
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

Object.assign(exports, { numeroDe, buscarPresupuesto, aprobarPresupuesto, origenInicial, origenDe, autenticar, db, despachar, mandar, recordarGrupo, hash, WASENDER_URL });
exports.handler = async (event) => {
  try {
    const yo = await autenticar(event);
    if (!yo) return json(401, { error: "Clave incorrecta" });

    if (event.httpMethod === "GET") {
      const q = event.queryStringParameters || {};
      if (q.accion === "yo") return json(200, { ...yo, falta: faltantes(), instagram: !!process.env.META_IG_TOKEN, ventana: !porQR(),
        sesion: porQR() && !faltantes().length ? await pedirWasender("/status").then((s) => s.status || (s.data && s.data.status) || null, (e) => e.message) : null });
      if (q.accion === "media") return /^\d+$/.test(q.id || "") ? await verMedia(q.id) : json(400, { error: "Archivo inválido" });
      if (q.accion === "bandeja") {
        const tel = /^(ig)?\d{5,20}$/.test(q.tel || "") ? q.tel : null;
        const [lista, mensajes, [ajuste], [origen]] = await Promise.all([
          db("wa_conversaciones?select=*&order=ultimo_at.desc&limit=200"),
          tel ? db("wa_mensajes?select=id,wamid,direccion,autor,tipo,texto,media_id,estado,error,created_at&telefono=eq." + tel + "&order=created_at.desc,id.desc&limit=100") : [],
          db("wa_ajustes?select=valor&clave=eq.chloe_activa"),
          tel ? db("wa_ajustes?select=valor&clave=eq.origen_" + tel) : [],
        ]);
        if (porQR() && !faltantes().length) await confirmar(mensajes).catch((e) => console.error(e.message));
        return json(200, {
          lista, origen: origen ? origen.valor : null, chloe: !!ajuste && ajuste.valor === "si",
          mensajes: mensajes.reverse().map(({ wamid, ...m }) => ({ ...m, media_id: !!m.media_id })),
        });
      }
      return json(400, { error: "Acción desconocida" });
    }

    if (event.httpMethod !== "POST") return json(405, { error: "Método no permitido" });
    let d;
    try { d = JSON.parse(event.body) || {}; } catch { return json(400, { error: "JSON inválido" }); }
    if (["usuarios", "usuarioCrear", "usuarioBaja"].includes(d.accion)) return await usuarios(yo, d);

    if (d.accion === "chloe") {
      if (yo.rol !== "admin") return json(403, { error: "Solo un administrador prende o apaga a Chloe" });
      if (typeof d.activa !== "boolean") return json(400, { error: "Dato inválido" });
      await cambiar("wa_ajustes?clave=eq.chloe_activa", { valor: d.activa ? "si" : "no", actualizado: new Date().toISOString() });
      return json(200, { ok: true });
    }

    if (d.accion === "grupos" || d.accion === "grupo") {
      if (yo.rol !== "admin") return json(403, { error: "Solo un administrador elige el grupo de avisos" });
      if (!process.env.WASENDER_API_KEY) return json(503, { error: "WhatsApp todavía no está conectado" });
      if (d.accion === "grupos") {
        const [[a], g, vistos] = await Promise.all([
          db("wa_ajustes?select=valor&clave=eq.grupo_avisos"),
          pedirWasender("/groups").catch((e) => { console.error(e.message); return {}; }),
          gruposVistos(),
        ]);
        const crudos = [].concat(g.data && g.data.items ? g.data.items : g.data || []);
        if (!crudos.length) console.log("Wasender no listó grupos. Campos:", Object.keys(g).join(","));
        const todos = { ...vistos };
        for (const x of crudos) if (x.jid || x.id) todos[x.jid || x.id] = x.name || x.subject || vistos[x.jid || x.id] || "Sin nombre";
        return json(200, { elegido: (a && a.valor) || "", grupos: Object.entries(todos).map(([id, nombre]) => ({ id, nombre })) });
      }
      if (d.enlace) {
        const codigo = (String(d.enlace).match(/chat\.whatsapp\.com\/(?:invite\/)?([\w-]{10,60})/) || [])[1];
        if (!codigo) return json(400, { error: "Ese enlace no es de un grupo de WhatsApp" });
        const info = await pedirWasender("/groups/invite/" + codigo).catch((e) => { console.error(e.message); return {}; });
        const crudo = String((info.data && (info.data.id || info.data.jid)) || "");
        if (!crudo) return json(502, { error: "Wasender no encontró el grupo de ese enlace" });
        d.id = crudo.includes("@") ? crudo : crudo + "@g.us";
        if (/@g\.us$/.test(d.id)) await recordarGrupo(d.id, info.data.subject);
      }
      const jid = String(d.id || "");
      if (jid && !/^[\d-]{5,60}@g\.us$/.test(jid)) return json(400, { error: "Grupo inválido" });
      await cambiar("wa_ajustes?clave=eq.grupo_avisos", { valor: jid, actualizado: new Date().toISOString() });
      if (!jid) return json(200, { ok: true });
      const r = await mandar(jid, "✅ Este grupo va a recibir los avisos de clientes de Control House.");
      return r.error ? json(502, { error: "Quedó elegido, pero no salió el mensaje de prueba. " + r.error }) : json(200, { ok: true });
    }

    const tel = String(d.tel || "");
    if (!/^(ig)?\d{5,20}$/.test(tel)) return json(400, { error: "Conversación inválida" });
    if (d.accion === "enviar") return await enviar(yo, tel, d.texto);
    if (d.accion === "leer") { await cambiar(conv(tel), { sin_leer: 0 }); return json(200, { ok: true }); }
    if (d.accion === "tomar") {
      const filas = await cambiar(conv(tel, d.forzar === true ? "" : "&asignado_a=is.null"), { asignado_a: yo.nombre, cerrada: false });
      return filas.length ? json(200, { ok: true }) : json(409, { error: "Otra persona ya la tomó" });
    }
    if (d.accion === "soltar") { await cambiar(conv(tel), { asignado_a: null, avisado: false, alertado: false, chloe_desde: new Date().toISOString() }); return json(200, { ok: true }); }
    if (d.accion === "cerrar") return await cerrarChat(yo, tel, d);
    return json(400, { error: "Acción desconocida" });
  } catch (e) {
    console.error(e.message);
    return json(500, { error: "Error interno, probá de nuevo" });
  }
};
