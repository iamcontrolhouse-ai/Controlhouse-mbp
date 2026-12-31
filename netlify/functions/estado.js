// Guarda y lee los datos del panel en Supabase. Requiere DASHBOARD_KEY.
const { autenticar } = require("./whatsapp.js");

exports.handler = async (event) => {
  const yo = await autenticar(event);
  if (!yo) return { statusCode: 401, body: "Clave incorrecta" };
  if (yo.rol === "equipo") return { statusCode: 403, body: "Tu usuario solo tiene acceso a WhatsApp" };

  const key = process.env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, "Content-Type": "application/json", Prefer: "return=representation" };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  const url = process.env.SUPABASE_URL + "/rest/v1/app_state";
  const responder = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });

  if (event.httpMethod === "GET") {
    const r = await fetch(url + "?id=eq.1&select=data,version", { headers });
    if (!r.ok) return responder(r.status, { error: await r.text() });
    const [fila] = await r.json();
    if (fila && fila.data && yo.rol !== "admin") delete fila.data.chat; // el chat con el agente es de los administradores
    return responder(200, fila || { data: null, version: 0 });
  }

  if (event.httpMethod === "POST") {
    if (yo.rol !== "admin") return responder(403, { error: "Tu usuario puede ver los números, pero no cambiarlos" });
    let data, version;
    try { ({ data, version } = JSON.parse(event.body)); } catch { return responder(400, { error: "JSON inválido" }); }
    if (!data || !Number.isInteger(version)) return responder(400, { error: "Faltan datos" });

    // La versión evita que un dispositivo pise los cambios de otro
    const r = version === 0
      ? await fetch(url, { method: "POST", headers, body: JSON.stringify({ id: 1, data, version: 1 }) })
      : await fetch(url + "?id=eq.1&version=eq." + version, { method: "PATCH", headers, body: JSON.stringify({ data, version: version + 1, updated_at: new Date().toISOString() }) });
    if (r.status === 409) return responder(409, { error: "Conflicto" });
    if (!r.ok) return responder(r.status, { error: await r.text() });
    const [fila] = await r.json();
    return fila ? responder(200, { version: fila.version }) : responder(409, { error: "Conflicto" });
  }

  return responder(405, { error: "Método no permitido" });
};
