import { existsSync } from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { incompleteInstallation, type BridgeChildOwner } from "./postgres-host.js";
import { BRIDGE_PASSED_VARIABLES, startBridgeProcess } from "./process.js";

/** The buffered proxy's cap when maxResponseBytes is omitted (the agent-server custom-route limit). */
export const ASGI_DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
/** The buffered proxy fails a response (or a response start) that sends nothing for this long. */
export const ASGI_RESPONSE_IDLE_MS = 60_000;

/** Starts a project ASGI app on private loopback; HTTP bodies remain opaque bytes. */
export async function startAsgiApplication(options: {
  root: string; app: string; rootPath?: string; environment: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number; output?: (text: string) => void; dataDir: string;
  /** Maximum raw response bytes per fetch; buffered default ASGI_DEFAULT_MAX_RESPONSE_BYTES, streaming unlimited when omitted. */
  maxResponseBytes?: number;
  /** Buffered only: fail a response that sends nothing for this long (default ASGI_RESPONSE_IDLE_MS). */
  responseIdleMs?: number;
  /** Internal opt-in: resolve on headers and pull raw body bytes; omitted/false retains buffering. */
  streamResponses?: boolean;
  /**
   * Internal: the `./<path>.py` file `app`'s module must import from (a langgraph.json http.app). The launcher then refuses
   * any other resolution and answers its routes table at the token-guarded `/__omega_asgi/routes`.
   */
  appFile?: string;
  /** Internal: named values set for the child (a langgraph.json inline `env`, already validated by Studio). */
  variables?: Readonly<Record<string, string>>;
  /**
   * Host configuration (bridgeHostConfiguration of the host's environment): read only by the host-side steps of the start, never given to the
   * app. With a child uid and gid in it, the app takes the same hand-off as a bridge child: data-directory preparation, setpriv, and the host
   * and per-child privilege checks.
   */
  hostConfiguration: Readonly<Record<string, string | undefined>> | undefined;
  /** The uid and gid to run the app as; default: the host configuration's, else the host's own. Never from a request. */
  childOwner?: BridgeChildOwner;
}): Promise<{ fetch(request: Request): Promise<Response>; close(): Promise<void>; lastLine(): string }> {
  // Own fields only: inherited option values must not change the app, root path or timeout.
  const own = Object.assign(Object.create(null), options) as typeof options;
  const match = /^[A-Za-z_][\w.]*:[A-Za-z_]\w*$/.exec(own.app);
  if (match?.[0] !== own.app) throw new Error("Invalid ASGI app reference");
  const appFile = Object.hasOwn(own, "appFile") ? own.appFile : undefined;
  if (appFile !== undefined && (typeof appFile !== "string" || !appFile.startsWith("./") || !appFile.endsWith(".py") || appFile.includes("\0")
    || appFile.slice(2).split("/").some((part) => part === "" || part === "." || part === ".."))) throw new Error("Invalid ASGI app file");
  const root = path.resolve(own.root), venv = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const environment = Object.create(null) as Record<string, string | undefined>;
  for (const name of BRIDGE_PASSED_VARIABLES) if (Object.hasOwn(own.environment, name)) environment[name] = own.environment[name];
  const variables = Object.hasOwn(own, "variables") && own.variables !== undefined ? Object.entries(own.variables) : [];
  for (const [name, value] of variables) environment[name] = value;
  const hostConfiguration = Object.hasOwn(own, "hostConfiguration") ? own.hostConfiguration : undefined;
  const childOwner = Object.hasOwn(own, "childOwner") ? own.childOwner : undefined;
  const launcher = fileURLToPath(new URL("./omega_bridge/_asgi_launch.py", import.meta.url));
  const child = await startBridgeProcess({ ...options, root, environment, hostConfiguration, ...(childOwner === undefined ? {} : { childOwner }), command: {
    argv: [existsSync(venv) ? venv : "python3", "-I", "-B", launcher,
      own.app, ...(own.rootPath ? [own.rootPath] : []), ...(appFile === undefined ? [] : [`--app-file=${appFile}`])], cwd: root, env: variables.map(([name]) => name)
  } });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => { child.stop(); await child.exited; })();
  const proxy = async (input: Request): Promise<Response> => {
    const url = new URL(input.url), headers = Object.create(null) as Record<string, string>;
    input.headers.forEach((value, name) => { if (!/^(host|connection|transfer-encoding|content-length)$/i.test(name)) headers[name] = value; });
    headers["x-omega-asgi-token"] = child.connection.token;
    if (own.streamResponses === true) input.signal.throwIfAborted();
    const body = Buffer.from(await input.arrayBuffer());
    if (own.streamResponses === true) {
      return streamingRequest(input, url, headers, body, child.connection.port, own.maxResponseBytes);
    }
    const limit = own.maxResponseBytes ?? ASGI_DEFAULT_MAX_RESPONSE_BYTES, idleMs = own.responseIdleMs ?? ASGI_RESPONSE_IDLE_MS;
    return new Promise<Response>((resolve, reject) => {
      const signal = input.signal;
      if (signal.aborted) { reject(signal.reason); return; }
      let req: ClientRequest | undefined, timer: ReturnType<typeof setTimeout> | undefined, settled = false;
      // One settlement: a failure (abort, idle, cap, socket) also destroys the upstream request so the app sees a disconnect.
      const finish = (error: unknown, response?: Response): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (response !== undefined) resolve(response);
        else { reject(error); req?.destroy(); }
      };
      const onAbort = (): void => { finish(signal.reason); };
      const idle = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(Object.assign(new Error(`ASGI response sent nothing for ${String(idleMs / 1000)} s; ` +
          "the app stopped sending before it finished"), { code: "ASGI_RESPONSE_IDLE_TIMEOUT" })), idleMs);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      idle();
      // A request node:http refuses synchronously (an invalid header byte) settles here too, clearing timer and listener.
      try {
        req = httpRequest({ hostname: "127.0.0.1", port: child.connection.port, method: input.method,
          path: url.pathname + url.search, headers, agent: false }, (response) => {
          idle();
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            idle();
            size += chunk.byteLength;
            if (size > limit) {
              response.destroy();
              finish(Object.assign(new Error("ASGI response exceeds byte limit"), { code: "ASGI_RESPONSE_BYTE_LIMIT" }));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", (error) => { finish(error); });
          response.on("end", () => {
            try {
              const status = response.statusCode ?? 502, responseHeaders = new Headers();
              for (let i = 0; i < response.rawHeaders.length; i += 2) responseHeaders.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
              const bytes = input.method === "HEAD" || [204, 205, 304].includes(status) ? null : new Uint8Array(Buffer.concat(chunks));
              finish(undefined, new Response(bytes, { status, headers: responseHeaders }));
            } catch (error) { finish(error); }
          });
        });
        req.on("error", (error) => { finish(error); });
        req.end(body);
      } catch (error) { finish(error); }
    });
  };
  const deadline = Date.now() + (own.timeoutMs ?? 10_000);
  while (child.exit() === undefined && Date.now() < deadline) {
    try {
      const health = await fetch(`http://127.0.0.1:${child.connection.port}/__omega_asgi/health`, {
        headers: { "x-omega-asgi-token": child.connection.token }, redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.min(200, deadline - Date.now())))
      });
      await health.body?.cancel();
      if (health.status === 200 && child.exit() === undefined && Date.now() <= deadline) return { fetch: proxy, close, lastLine: child.lastLine };
    } catch { /* Connection failures are expected until uvicorn completes lifespan startup. */ }
    await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(50, deadline - Date.now()))))]);
  }
  await close();
  throw incompleteInstallation(launcher) ?? new Error(`ASGI application did not become ready: ${child.lastLine()}`);
}

/** Streaming owns only this request's sockets, never the shared application process. */
function streamingRequest(input: Request, url: URL, headers: Record<string, string>, body: Buffer,
  port: number, maxBytes: number | undefined): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = input.signal;
    if (signal.aborted) { reject(signal.reason); return; }
    let req: ClientRequest | undefined, upstream: IncomingMessage | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let terminal = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const dispose = () => {
      terminal = true;
      cleanup();
      upstream?.destroy();
      req?.destroy();
    };
    const fail = (error: unknown) => {
      if (terminal) return;
      // Rejection serves pre-header failures; controller.error serves failures after resolve.
      reject(error);
      controller?.error(error);
      dispose();
    };
    const onAbort = () => fail(signal.reason);
    try {
      req = httpRequest({ hostname: "127.0.0.1", port, method: input.method,
        path: url.pathname + url.search, headers, agent: false }, (response) => {
        if (terminal) { response.destroy(); return; }
        upstream = response;
        response.once("error", fail);
        response.once("aborted", () => fail(new Error("ASGI response terminated prematurely")));
        response.once("close", () => {
          if (!response.complete) fail(new Error("ASGI response terminated prematurely"));
        });
        try {
          const status = response.statusCode ?? 502, responseHeaders = new Headers();
          for (let i = 0; i < response.rawHeaders.length; i += 2) responseHeaders.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
          if (input.method === "HEAD" || [204, 205, 304].includes(status)) {
            const result = new Response(null, { status, headers: responseHeaders });
            dispose();
            resolve(result);
            return;
          }
          const iterator = response[Symbol.asyncIterator]();
          let size = 0;
          const stream = new ReadableStream<Uint8Array>({
            start(value) { controller = value; },
            async pull(value) {
              try {
                const part = await iterator.next();
                if (terminal) return;
                if (part.done) {
                  terminal = true;
                  cleanup();
                  value.close();
                  return;
                }
                const chunk = part.value as Buffer;
                size += chunk.byteLength;
                if (maxBytes !== undefined && size > maxBytes) {
                  fail(Object.assign(new Error("ASGI response exceeds byte limit"), { code: "ASGI_RESPONSE_BYTE_LIMIT" }));
                  return;
                }
                value.enqueue(chunk);
              } catch (error) { fail(error); }
            },
            cancel() { dispose(); }
          }, { highWaterMark: 0 });
          resolve(new Response(stream, { status, headers: responseHeaders }));
        } catch (error) { fail(error); }
      });
      req.once("error", fail);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      req.end(body);
    } catch (error) { fail(error); }
  });
}
