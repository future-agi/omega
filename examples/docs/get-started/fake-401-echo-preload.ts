// A test preload: every model call answers 401 and echoes the key it was sent inside the error body, as some
// vendors echo key fragments. It stands in for a vendor's server; nothing leaves the machine.
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  const sent = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${sent}` } }), {
    status: 401,
    headers: { "content-type": "application/json" }
  });
}) as typeof fetch;
