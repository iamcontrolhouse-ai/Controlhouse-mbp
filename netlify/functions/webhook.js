exports.handler = async (event) => {
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "mi_token_secreto";

  // 1. Verificación inicial de Meta (GET)
  if (event.httpMethod === "GET") {
    const params = event.queryStringParameters;
    if (
      params["hub.mode"] === "subscribe" &&
      params["hub.verify_token"] === VERIFY_TOKEN
    ) {
      return {
        statusCode: 200,
        body: params["hub.challenge"],
      };
    }
    return { statusCode: 403, body: "Token inválido" };
  }

  // 2. Recepción de eventos de Meta (POST)
  if (event.httpMethod === "POST") {
    console.log("Evento recibido:", event.body);
    return { statusCode: 200, body: "EVENT_RECEIVED" };
  }

  return { statusCode: 405, body: "Método no permitido" };
};
