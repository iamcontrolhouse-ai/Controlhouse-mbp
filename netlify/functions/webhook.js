const crypto = require("crypto");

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

function supabase(ruta, opciones = {}) {
  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  return fetch(process.env.SUPABASE_URL + "/rest/v1/webhook_events" + ruta, { ...opciones, headers });
}

function firmaValida(event, cuerpo) {
  const secreto = process.env.META_APP_SECRET;
  if (!secreto) return true; // sin App Secret no se valida (solo para pruebas)
  const esperada = Buffer.from("sha256=" + crypto.createHmac("sha256", secreto).update(cuerpo).digest("hex"));
  const recibida = Buffer.from(event.headers["x-hub-signature-256"] || "");
  return esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
}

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
      const clave = process.env.DASHBOARD_KEY;
      if (!clave || event.headers["x-clave"] !== clave) return { statusCode: 401, body: "Clave incorrecta" };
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

    const r = await supabase("", { method: "POST", body: JSON.stringify({ source: datos.object || "desconocido", payload: datos }) });
    if (!r.ok) {
      console.error("No se pudo guardar:", r.status, await r.text());
      return { statusCode: 500, body: "No se pudo guardar" };
    }
    return { statusCode: 200, body: "EVENT_RECEIVED" };
  }

  return { statusCode: 405, body: "Método no permitido" };
};
