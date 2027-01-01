// Números de las campañas de Meta (Facebook e Instagram), solo lectura.
// Variables: META_ADS_TOKEN (permiso ads_read) y, si hay más de una cuenta publicitaria, META_AD_ACCOUNT_ID
const { autenticar } = require("./whatsapp.js");

const PERIODOS = ["today", "yesterday", "last_7d", "last_30d", "this_month", "last_month"];
const CHAT = "onsite_conversion.messaging_conversation_started_7d";
const CAMPOS = "spend,reach,impressions,inline_link_clicks,actions";
const guardado = new Map(); // evita consultar a Meta en cada toque

const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });

async function meta(ruta, params) {
  const u = new URL("https://graph.facebook.com/" + (process.env.META_API_VERSION || "v26.0") + "/" + ruta);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: "Bearer " + process.env.META_ADS_TOKEN }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (r.ok && !j.error) return j;
  const e = j.error || {};
  console.error("Meta Ads:", r.status, e.code, e.message);
  const texto = e.code === 190 ? "La llave de publicidad venció o no es válida. Generá una nueva en Meta y cambiala en Netlify."
    : [10, 200, 294].includes(e.code) || (e.code >= 200 && e.code < 300) ? "La llave no tiene permiso para ver esa cuenta publicitaria (falta ads_read o asignarle la cuenta)."
    : [4, 17, 32, 613, 80000, 80004].includes(e.code) ? "Meta pide esperar un rato antes de volver a consultar."
    : "Meta no devolvió los datos (código " + (e.code || r.status) + ").";
  throw Object.assign(new Error(texto), { visible: true });
}

const iso = (d) => d.toISOString().slice(0, 10);
const mover = (f, dias) => iso(new Date(Date.parse(f) + dias * 864e5));
const mes = (f, n) => { const [a, m] = f.split("-").map(Number); return iso(new Date(Date.UTC(a, m - 1 + n, 1))); };

// Fechas del período y del anterior equivalente, en la hora de la cuenta publicitaria
function rangos(periodo, hoy) {
  const r = (since, until) => ({ since, until });
  if (periodo === "today") return [r(hoy, hoy), r(mover(hoy, -1), mover(hoy, -1))];
  if (periodo === "yesterday") return [r(mover(hoy, -1), mover(hoy, -1)), r(mover(hoy, -2), mover(hoy, -2))];
  if (periodo === "this_month") {
    const finAnterior = mover(mes(hoy, 0), -1), mismoDia = mes(hoy, -1).slice(0, 8) + hoy.slice(8);
    return [r(mes(hoy, 0), hoy), r(mes(hoy, -1), mismoDia < finAnterior ? mismoDia : finAnterior)];
  }
  if (periodo === "last_month") return [r(mes(hoy, -1), mover(mes(hoy, 0), -1)), r(mes(hoy, -2), mover(mes(hoy, -1), -1))];
  const n = periodo === "last_30d" ? 30 : 7;
  return [r(mover(hoy, -n), mover(hoy, -1)), r(mover(hoy, -2 * n), mover(hoy, -n - 1))];
}

async function cuenta() {
  const id = String(process.env.META_AD_ACCOUNT_ID || "").replace(/\D/g, "");
  if (id) return meta("act_" + id, { fields: "id,name,currency,timezone_name" });
  const { data = [] } = await meta("me/adaccounts", { fields: "id,name,currency,timezone_name", limit: "25" });
  if (data.length === 1) return data[0];
  throw Object.assign(new Error(data.length
    ? "La llave ve varias cuentas publicitarias. Cargá en Netlify META_AD_ACCOUNT_ID con la que corresponda: " + data.map((c) => c.name + " (" + c.id + ")").join(", ")
    : "La llave funciona, pero no tiene ninguna cuenta publicitaria asignada."), { visible: true });
}

function numeros(x = {}) {
  const chats = Number(((x.actions || []).find((a) => a.action_type === CHAT) || {}).value) || 0, gasto = Number(x.spend) || 0;
  return { gasto, alcance: Number(x.reach) || 0, impresiones: Number(x.impressions) || 0, clics: Number(x.inline_link_clicks) || 0, chats, costoChat: chats ? gasto / chats : null };
}

exports.rangos = rangos;
exports.handler = async (event) => {
  try {
    const yo = await autenticar(event);
    if (!yo) return json(401, { error: "Clave incorrecta" });
    if (yo.rol === "equipo") return json(403, { error: "Tu usuario solo tiene acceso a WhatsApp" });
    if (event.httpMethod !== "GET") return json(405, { error: "Método no permitido" });
    if (!process.env.META_ADS_TOKEN) return json(200, { falta: true });
    const pedido = (event.queryStringParameters || {}).periodo;
    const periodo = PERIODOS.includes(pedido) ? pedido : "last_7d";
    const previo = guardado.get(periodo);
    if (previo && Date.now() - previo.t < 5 * 60e3) return json(200, previo.datos);

    const c = await cuenta();
    const hoy = new Date().toLocaleDateString("en-CA", { timeZone: c.timezone_name || "America/Asuncion" });
    const [rango, anterior] = rangos(periodo, hoy);
    const pedir = (level, r, extra) => meta(c.id + "/insights", { level, fields: (level === "campaign" ? "campaign_id," : "") + CAMPOS, time_range: JSON.stringify(r), ...extra });
    const [total, antes, porCampana, campanas, porMes, porRed] = await Promise.all([
      pedir("account", rango), pedir("account", anterior), pedir("campaign", rango, { limit: "200" }),
      meta(c.id + "/campaigns", { fields: "id,name,effective_status", limit: "200" }),
      pedir("account", { since: mes(hoy, -5), until: hoy }, { time_increment: "monthly" }),
      pedir("account", rango, { breakdowns: "publisher_platform" }),
    ]);
    const filas = new Map((porCampana.data || []).map((x) => [x.campaign_id, x]));
    const lista = (campanas.data || []).map((k) => ({ id: k.id, nombre: k.name, activa: k.effective_status === "ACTIVE", estado: k.effective_status, ...numeros(filas.get(k.id)) }))
      .filter((k) => k.activa || k.impresiones).sort((a, b) => b.gasto - a.gasto);
    const datos = { cuenta: c.name, moneda: c.currency, periodo, actualizado: new Date().toISOString(), rango, anterior,
      total: numeros((total.data || [])[0]), antes: (antes.data || []).length ? numeros(antes.data[0]) : null, campanas: lista,
      redes: (porRed.data || []).map((x) => ({ red: x.publisher_platform, ...numeros(x) })).sort((a, b) => b.gasto - a.gasto),
      meses: (porMes.data || []).map((x) => ({ mes: x.date_start.slice(0, 7), ...numeros(x) })).reverse() };
    guardado.set(periodo, { t: Date.now(), datos });
    return json(200, datos);
  } catch (e) {
    if (e.visible) return json(502, { error: e.message });
    console.error("Publicidad:", e.message);
    return json(500, { error: "No se pudieron traer los números, probá de nuevo" });
  }
};
