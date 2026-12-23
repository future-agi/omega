/**
 * `omega serve`'s Ready block (ready bar S4, part c), printed once the server can answer: GET /health returns 200, which
 * the server does when its worker is ready and an entry can run. It names the Studio URL, the token file (its path, not
 * the token), the agents it serves, and one line to copy and paste that checks the server: a token-free GET /health.
 *
 * A folder with no entries at all (one where someone ran `omega chat`) has nothing to run, so /health answers 503
 * "unavailable" there; the server still listens and Studio shows the folder's chat runs. Once /health answers that, the
 * block is printed for what the folder has: the Agents line says how to add one, and the block has no health line, since
 * `curl -fsS` fails on a 503 as printed.
 *
 *   Ready: omega serve answers on http://127.0.0.1:8080
 *     Studio  http://127.0.0.1:8080/
 *     Token   /path/.omega/serve/token  (the file's path; the token itself is not printed)
 *     Agents  workflow, agent
 *     Try     curl -fsS http://127.0.0.1:8080/health
 *
 * The health check goes through node:http, not the global fetch, so a test's or embedder's fetch stub does not see it.
 */
import { request } from "node:http";
import type { AgentServerHandle, ServeToken } from "@omega/agent-server";

/** How long serve waits for its first 200 from /health before it gives up on the Ready block (the server keeps serving). */
const READY_WAIT_MS = 120_000;
const READY_POLL_MS = 200;
const READY_AGENTS_SHOWN = 6;
/** The Agents line's words for a folder with no entries. */
const READY_NO_AGENTS = "none in this folder: omega init <dir> adds one";

/** The base URL a client on this machine reaches the server at: loopback for a wildcard bind, else the bound URL. */
function reachableUrl(handle: Pick<AgentServerHandle, "host" | "port" | "url">): string {
  if (handle.host === "0.0.0.0") return `http://127.0.0.1:${handle.port}`;
  if (handle.host === "::") return `http://[::1]:${handle.port}`;
  return handle.url;
}

/** The ids of the entries the server can run, the first six, then how many more. */
function agentsShown(handle: Pick<AgentServerHandle, "project">): string {
  const ids = handle.project.entries.filter((entry) => entry.loadError === undefined && entry.body?.fixture !== undefined).map((entry) => entry.id);
  if (ids.length === 0) return "none";
  const shown = ids.filter((_, index) => index < READY_AGENTS_SHOWN).join(", ");
  return ids.length > READY_AGENTS_SHOWN ? `${shown}, +${ids.length - READY_AGENTS_SHOWN} more` : shown;
}

/**
 * A folder with no entries and no skipped langgraph.json: nothing there asks to run, so its 503 "unavailable" from a
 * ready worker is the server's ready state. A folder whose langgraph.json was skipped is not one (serve prints why it was
 * skipped instead).
 */
function noEntriesFolder(handle: Pick<AgentServerHandle, "project">): boolean {
  return handle.project.entries.length === 0 && (handle.project.skippedConfigs ?? []).length === 0;
}

/** How the Ready block's Token line describes the token: in the signed-in Studio link the start banner printed above, or not printed. */
export interface ServeReadyOptions { readonly tokenInStudioLink?: boolean }

/**
 * The Ready block's lines for a server that answers. The token itself is not in them, only where it is. On a terminal the
 * start banner above may already have printed it inside the signed-in Studio link (serve-command.ts studioLines); then the
 * Token line says so rather than claiming it was not printed.
 */
export function serveReadyLines(handle: Pick<AgentServerHandle, "host" | "port" | "url" | "project" | "studioPage">, token: Pick<ServeToken, "source" | "file">, options: ServeReadyOptions = {}): string[] {
  const base = reachableUrl(handle);
  const where = token.source !== "env" && token.file !== undefined ? token.file : "OMEGA_SERVE_TOKEN";
  const empty = noEntriesFolder(handle);
  const printed = where !== "OMEGA_SERVE_TOKEN" && options.tokenInStudioLink === true ? "it is also in the signed-in Studio link above" : "the token itself is not printed";
  return [
    `Ready: omega serve answers on ${base}`,
    `  Studio  ${handle.studioPage ? `${base}/` : "off"}`,
    `  Token   ${where}  (${where === "OMEGA_SERVE_TOKEN" ? "the variable's name" : "the file's path"}; ${printed})`,
    `  Agents  ${empty ? READY_NO_AGENTS : agentsShown(handle)}`,
    ...(empty ? [] : [`  Try     curl -fsS ${base}/health`])
  ];
}

/** One GET /health: its status code and the body's `status` and `worker` words, or code 0 when it does not answer within a second. */
function healthStatus(base: string): Promise<{ readonly code: number; readonly status?: string; readonly worker?: string }> {
  return new Promise((resolve) => {
    try {
      const req = request(`${base}/health`, { method: "GET", timeout: 1_000 }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { if (body.length < 65_536) body += chunk; });
        res.on("end", () => {
          let words: { status?: string; worker?: string } = {};
          try {
            const parsed: unknown = JSON.parse(body);
            const { status, worker } = parsed !== null && typeof parsed === "object" ? parsed as { status?: unknown; worker?: unknown } : {};
            words = { ...(typeof status === "string" ? { status } : {}), ...(typeof worker === "string" ? { worker } : {}) };
          } catch { /* a body that is not JSON carries no status word */ }
          resolve({ code: res.statusCode ?? 0, ...words });
        });
        res.on("error", () => resolve({ code: 0 }));
      });
      req.on("timeout", () => { req.destroy(); resolve({ code: 0 }); });
      req.on("error", () => resolve({ code: 0 }));
      req.end();
    } catch { resolve({ code: 0 }); }
  });
}

/**
 * Prints the Ready block once /health answers 200 (or, in a folder with no entries, 503 "unavailable" from a ready
 * worker), unless `stop` aborts first or it does not answer so within two minutes. Resolves either way, with no error.
 */
export async function printServeReadyBlock(
  handle: Pick<AgentServerHandle, "host" | "port" | "url" | "project" | "studioPage">, token: Pick<ServeToken, "source" | "file">,
  print: (line: string) => void, stop: AbortSignal, options: ServeReadyOptions = {}
): Promise<void> {
  const base = reachableUrl(handle);
  const deadline = Date.now() + READY_WAIT_MS;
  while (!stop.aborted && Date.now() < deadline) {
    const health = await healthStatus(base);
    if (health.code === 200 || (health.code === 503 && health.status === "unavailable" && health.worker === "ready" && noEntriesFolder(handle))) {
      if (!stop.aborted) for (const line of serveReadyLines(handle, token, options)) print(line);
      return;
    }
    await pause(READY_POLL_MS, stop);
  }
}

/** Waits `ms`, or less when `stop` aborts; the abort listener is removed either way. */
function pause(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stop.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); stop.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    stop.addEventListener("abort", done, { once: true });
  });
}
