// A test preload: every model call answers 401 from this process, so a key error can be walked with no
// network. It stands in for a vendor's server; nothing leaves the machine.
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), {
    status: 401,
    headers: { "content-type": "application/json" }
  })) as typeof fetch;
