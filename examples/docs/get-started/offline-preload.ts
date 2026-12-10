// A test preload: every request fails the way Node's fetch fails with no network, so the offline message can be
// walked here. OFFLINE_CODE picks the failure (ENOTFOUND by default); nothing leaves the machine.
const code = process.env.OFFLINE_CODE ?? "ENOTFOUND";

globalThis.fetch = (async (input: string | URL | Request) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (code === "AGGREGATE") {
    // Node's happy-eyeballs connect: every address refused, the code only on each attempt.
    const attempt = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), { code: "ECONNREFUSED", address, port: 443 });
    throw new TypeError("fetch failed", { cause: new AggregateError([attempt("::1"), attempt("127.0.0.1")]) });
  }
  if (code === "UND_ERR_SOCKET") {
    const socket = { localAddress: "10.0.0.2", localPort: 50000, remoteAddress: "192.0.2.10", remotePort: 443, remoteFamily: "IPv4" };
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code, socket }) });
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT") {
    const message = `Connect Timeout Error (attempted address: ${host}:443, timeout: 10000ms)`;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(message), { name: "ConnectTimeoutError", code }) });
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    const syscall = code === "EPIPE" ? "write" : "read";
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(`${syscall} ${code}`), { code, syscall }) });
  }
  const cause =
    code === "ENOTFOUND" || code === "EAI_AGAIN"
      ? Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, errno: -3008, syscall: "getaddrinfo", hostname: host })
      : Object.assign(new Error(`connect ${code} 192.0.2.10:443`), { code, errno: -111, syscall: "connect", address: "192.0.2.10", port: 443 });
  throw new TypeError("fetch failed", { cause });
}) as typeof fetch;
