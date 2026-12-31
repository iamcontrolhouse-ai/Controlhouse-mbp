const crypto = require("crypto");
const { autenticar } = require("./whatsapp.js");

const PAGINA = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Control House | Mensajes</title>
<body style="font-family:sans-serif;background:#0b0f14;color:#e6edf3;padding:16px">
<p><a href="/" style="color:#22d3ee">← Panel</a></p><h2>Eventos recibidos</h2>
<input id="c" type="password" placeholder="Clave del panel" style="padding:10px">
<button id="b" style="padding:10px">Ver</button><p id="e"></p><div id="l"></div>
<script>
async function ver(){
  const r = await fetch("?ver=datos", { headers: { "x-clave": c.value } });
  if (!r.ok) { e.textContent = "Error " + r.status + ": " + await r.text(); return; }
  const d = await r.json();
  e.textContent = d.length + " eventos";
  l.replaceChildren(...d.map(x => {
    const p = document.createElement("pre");
    p.style.cssText = "white-space:pre-wrap;background:#161b22;padding:10px;border-radius:8px";
    p.textContent = new Date(x.received_at).toLocaleString("es-PY") + " · " + x.source + "\\n" + JSON.stringify(x.payload, null, 2);
    return p;
  }));
}
b.onclick = ver;
</script>`;

function supabase(ruta, opciones = {}, tabla = "webhook_events") {
  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  return fetch(process.env.SUPABASE_URL + "/rest/v1/" + tabla + ruta, { ...opciones, headers });
}

function firmaValida(event, cuerpo) {
  const secreto = process.env.META_APP_SECRET;
  if (!secreto) return true; // sin App Secret no se valida (solo para pruebas)
  const esperada = Buffer.from("sha256=" + crypto.createHmac("sha256", secreto).update(cuerpo).digest("hex"));
  const recibida = Buffer.from(event.headers["x-hub-signature-256"] || "");
  return esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
}

async function rpc(nombre, datos) {
  const r = await supabase("", { method: "POST", body: JSON.stringify(datos) }, "rpc/" + nombre);
  if (!r.ok) throw new Error(nombre + " " + r.status + ": " + await r.text());
}

const ETIQUETAS = { image: "Foto", audio: "Audio", video: "Video", document: "Documento", sticker: "Sticker", location: "Ubicación", contacts: "Contacto" };

function leerMensaje(m) {
  const media = m[m.type] || {};
  const texto = (m.text && m.text.body)
    || (m.button && m.button.text)
    || (m.interactive && (m.interactive.button_reply || m.interactive.list_reply || {}).title)
    || (m.reaction && "Reaccionó " + (m.reaction.emoji || "(quitó la reacción)"))
    || (m.location && "Ubicación: https://maps.google.com/?q=" + m.location.latitude + "," + m.location.longitude)
    || [ETIQUETAS[m.type] || "Mensaje no compatible", media.filename, media.caption].filter(Boolean).join(": ");
  // Meta reintenta hasta 7 días; una fecha más vieja es de una prueba
  const t = Number(m.timestamp) * 1000;
  const at = t > Date.now() - 7 * 864e5 && t <= Date.now() + 6e4 ? t : Date.now();
  return { texto, media: media.id || null, at: new Date(at).toISOString() };
}

// Pasa los mensajes y los estados de entrega a la bandeja
async function aBandeja(datos) {
  for (const entrada of datos.entry || []) for (const cambio of entrada.changes || []) {
    if (cambio.field !== "messages") continue;
    const v = cambio.value || {};
    for (const m of v.messages || []) {
      const tel = String(m.from || "").replace(/\D/g, "");
      if (!tel || !m.id) continue;
      const contacto = (v.contacts || []).find((c) => c.wa_id === m.from) || (v.contacts || [])[0];
      const { texto, media, at } = leerMensaje(m);
      await rpc("wa_recibir", { p_wamid: m.id, p_tel: tel, p_nombre: (contacto && contacto.profile && contacto.profile.name) || null, p_tipo: m.type || "otro", p_texto: texto, p_media: media, p_at: at });
    }
    for (const s of v.statuses || []) {
      const err = s.errors && s.errors[0];
      await rpc("wa_estado", { p_wamid: s.id, p_estado: s.status, p_error: err ? (err.title || "Error") + " (" + err.code + ")" : null });
    }
  }
}

const soloEstados = (d) => {
  const cambios = (d.entry || []).flatMap((e) => e.changes || []);
  return cambios.length > 0 && cambios.every((c) => c.value && c.value.statuses && !c.value.messages);
};

exports.handler = async (event) => {
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN;

  if (event.httpMethod === "GET") {
    const q = event.queryStringParameters || {};

    // Verificación de Meta
    if (q["hub.mode"] === "subscribe") {
      if (VERIFY_TOKEN && q["hub.verify_token"] === VERIFY_TOKEN) {
        return { statusCode: 200, body: q["hub.challenge"] };
      }
      return { statusCode: 403, body: "Token inválido" };
    }

    // Datos para el panel (con clave)
    if (q.ver === "datos") {
      const yo = await autenticar(event);
      if (!yo) return { statusCode: 401, body: "Clave incorrecta" };
      if (yo.rol === "equipo") return { statusCode: 403, body: "Sin acceso" };
      const r = await supabase("?select=received_at,source,payload&order=id.desc&limit=30");
      return { statusCode: r.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: await r.text() };
    }

    return { statusCode: 200, headers: { "Content-Type": "text/html; charset=utf-8" }, body: PAGINA };
  }

  if (event.httpMethod === "POST") {
    const cuerpo = Buffer.from(event.body || "", event.isBase64Encoded ? "base64" : "utf8");
    if (!firmaValida(event, cuerpo)) return { statusCode: 401, body: "Firma inválida" };

    let datos;
    try { datos = JSON.parse(cuerpo.toString("utf8")); }
    catch { return { statusCode: 400, body: "JSON inválido" }; }

    // Si algo falla se responde 500 y Meta reintenta; los repetidos se descartan por su id
    try {
      if (!soloEstados(datos)) {
        const r = await supabase("", { method: "POST", body: JSON.stringify({ source: datos.object || "desconocido", payload: datos }) });
        if (!r.ok) throw new Error("webhook_events " + r.status + ": " + await r.text());
      }
      await aBandeja(datos);
    } catch (e) {
      console.error("No se pudo guardar:", e.message);
      return { statusCode: 500, body: "No se pudo guardar" };
    }
    return { statusCode: 200, body: "EVENT_RECEIVED" };
  }

  return { statusCode: 405, body: "Método no permitido" };
};
