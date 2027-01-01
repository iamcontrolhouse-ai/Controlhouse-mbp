// Presupuestos. La web los manda con su llave (x-llave-web); el panel los busca, los aprueba o los marca perdidos.
// La llave de la web no está acá: en la base solo se guarda su huella (wa_ajustes, clave "llave_web").
const crypto = require("crypto");
const { db, autenticar, hash, numeroDe, buscarPresupuesto, aprobarPresupuesto } = require("./whatsapp.js");

const json = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });
const limpio = (v, n) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
const monto = (v) => { const n = Math.round(Number(v ?? 0)); return Number.isFinite(n) && n >= 0 && n <= 1e11 ? n : NaN; };

async function esLaWeb(llave) {
  const [a] = await db("wa_ajustes?select=valor&clave=eq.llave_web");
  if (!a || !/^[0-9a-f]{64}$/.test(a.valor || "")) return false;
  return crypto.timingSafeEqual(Buffer.from(hash(llave)), Buffer.from(a.valor));
}

async function recibir(d) {
  const ref = limpio(d.ref, 80), cliente = limpio(d.cliente, 80);
  if (!/^[\w-]{1,80}$/.test(ref)) return json(400, { error: "Falta la referencia" });
  if (!cliente) return json(400, { error: "Falta el cliente" });
  if (!Array.isArray(d.items) || d.items.length > 80) return json(400, { error: "Lista de productos inválida" });
  const items = d.items.map((i) => ({ nombre: limpio(i && i.nombre, 120), cantidad: Math.min(Math.max(parseInt(i && i.cantidad, 10) || 1, 1), 999), precio: monto(i && i.precio), costo: monto(i && i.costo) }));
  const mano_obra = monto(d.mano_obra), descuento = monto(d.descuento);
  if (items.some((i) => !i.nombre || isNaN(i.precio) || isNaN(i.costo)) || isNaN(mano_obra) || isNaN(descuento)) return json(400, { error: "Hay un producto o un monto inválido" });
  // El total se calcula acá, no se confía en el que llega
  const suma = (k) => items.reduce((a, i) => a + i[k] * i.cantidad, 0);
  const total = suma("precio") + mano_obra - descuento;
  if (!(total > 0)) return json(400, { error: "El total tiene que ser mayor a cero" });
  const enlace = /^https:\/\/(www\.)?controlhouse\.com\.py\/[^\s"'<>]{1,300}$/.test(d.enlace || "") ? d.enlace : null;
  const fila = { cliente, telefono: String(d.telefono || "").replace(/\D/g, "").slice(0, 20), zona: limpio(d.zona, 120), items, mano_obra, descuento, total, costo: suma("costo"), costo_completo: items.length > 0 && items.every((i) => i.costo > 0), enlace, nota: limpio(d.nota, 500), actualizado: new Date().toISOString() };

  // Mandar dos veces el mismo no crea otro: lo actualiza mientras siga pendiente
  for (let i = 0; i < 2; i++) {
    const [previo] = await db("presupuestos?select=numero,total,estado&ref=eq." + ref);
    if (previo) {
      if (previo.estado !== "pendiente") return json(409, { error: "Ese presupuesto ya está " + previo.estado, numero: previo.numero });
      const [p] = await db("presupuestos?estado=eq.pendiente&ref=eq." + ref, { method: "PATCH", body: JSON.stringify(fila) });
      if (p) return json(200, { numero: p.numero, total: Number(p.total) });
      continue;
    }
    try {
      const [p] = await db("presupuestos", { method: "POST", body: JSON.stringify({ ref, ...fila }) });
      return json(201, { numero: p.numero, total: Number(p.total) });
    } catch (e) { if (e.status !== 409) throw e; }
  }
  return json(503, { error: "Probá de nuevo" });
}

exports.handler = async (event) => {
  try {
    const llave = event.headers["x-llave-web"];
    let d = {};
    if (event.httpMethod === "POST") {
      if ((event.body || "").length > 100000) return json(413, { error: "Demasiado grande" });
      try { d = JSON.parse(event.body) || {}; } catch { return json(400, { error: "JSON inválido" }); }
    }
    if (llave) {
      if (event.httpMethod !== "POST") return json(405, { error: "Método no permitido" });
      return (await esLaWeb(llave)) ? await recibir(d) : json(401, { error: "Llave incorrecta" });
    }

    const yo = await autenticar(event);
    if (!yo) return json(401, { error: "Clave incorrecta" });
    if (yo.rol === "equipo") return json(403, { error: "Tu usuario solo tiene acceso a WhatsApp" });

    if (event.httpMethod === "GET") {
      const q = event.queryStringParameters || {};
      if (q.numero) {
        const p = numeroDe(q.numero) && (await buscarPresupuesto(q.numero));
        return p ? json(200, p) : json(404, { error: "No hay ningún presupuesto con ese número" });
      }
      return json(200, await db("presupuestos?select=*&order=id.desc&limit=100"));
    }
    if (event.httpMethod !== "POST") return json(405, { error: "Método no permitido" });
    if (yo.rol !== "admin") return json(403, { error: "Solo un administrador aprueba presupuestos" });
    const p = numeroDe(d.numero) && (await buscarPresupuesto(d.numero));
    if (!p) return json(404, { error: "No hay ningún presupuesto con ese número" });
    if (d.accion === "aprobar") {
      if (p.estado === "perdido") return json(409, { error: "Está marcado como perdido. Volvelo a pendiente primero" });
      await aprobarPresupuesto(yo, p);
      return json(200, { ok: true });
    }
    if (d.accion === "perdido" || d.accion === "pendiente") {
      const de = d.accion === "perdido" ? "pendiente" : "perdido";
      const r = await db("presupuestos?id=eq." + p.id + "&estado=eq." + de, { method: "PATCH", body: JSON.stringify({ estado: d.accion, resuelto_por: d.accion === "perdido" ? yo.nombre : null, resuelto_at: d.accion === "perdido" ? new Date().toISOString() : null }) });
      return r.length ? json(200, { ok: true }) : json(409, { error: "Ese presupuesto ya está " + p.estado });
    }
    return json(400, { error: "Acción desconocida" });
  } catch (e) {
    console.error("Presupuestos:", e.message);
    return json(500, { error: "No se pudo completar. Probá de nuevo." });
  }
};
