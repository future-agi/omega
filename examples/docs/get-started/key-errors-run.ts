// Shared by the key-errors*.test.ts files: run an example the way a user runs it, and the sentences it prints.
// The cases are split across files so each file stays well inside the docs snippet runner's per-file time limit.
// Each test file names the preloads it uses itself (FAKE, ECHO, OFFLINE), which is how the runner sees them used.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const PLANTED = "sk-ant-PLANTED-7f3a9c1e5b2d4f60";
const DOCS = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys";
export const MISSING = `${DOCS}#no-api-key`;
export const REFUSED = `${DOCS}#the-model-provider-refused-the-key-401-or-403`;
export const HINT = "Run with --debug for the full error.";
const NET_DOCS = "https://docs.futureagi.com/help/troubleshooting/model-provider-errors.html#typeerror-fetch-failed";
const CHECK = "Check your network or proxy, then run again.";
const MEANING: Record<string, string> = {
  ENOTFOUND: "the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked",
  EAI_AGAIN: "the name did not resolve (EAI_AGAIN), so you look offline or DNS is blocked",
  ECONNREFUSED: "the connection was refused (ECONNREFUSED), so nothing listens there or a firewall refuses it",
  ECONNRESET: "the connection was closed (ECONNRESET), so a proxy, firewall or VPN may be cutting it",
  EHOSTUNREACH: "there is no route to it (EHOSTUNREACH), so you look offline or the network blocks it",
  UND_ERR_SOCKET: "the connection was closed (UND_ERR_SOCKET), so a proxy, firewall or VPN may be cutting it",
  UND_ERR_CONNECT_TIMEOUT: "the connection timed out (UND_ERR_CONNECT_TIMEOUT), so the network is down or slow, or a firewall drops it"
};
/** The sentence for a host and code, as the example prints it with no proxy variable set. */
export const reach = (host: string, code: string) => `Could not reach ${host}: ${MEANING[code]}. ${CHECK} See ${NET_DOCS}.`;

export function run(args: readonly string[], env: Record<string, string> = {}, preload: readonly string[] = []) {
  const clean = { ...process.env };
  for (const name of Object.keys(clean)) if (/_API_KEY$|^OMEGA_(?!STORE_KEY$)|^NODE_OPTIONS$/.test(name)) delete clean[name];
  const imports = ["tsx", ...preload].flatMap((entry) => ["--import", entry]);
  const cliArgs = args[0] === HELLO ? [RUN_EXAMPLE, ...args] : [...args];
  const result = spawnSync(process.execPath, [...imports, ...cliArgs], { cwd: ROOT, env: { ...clean, ...env }, encoding: "utf8" });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

export const RUN_EXAMPLE = "examples/docs/get-started/run-example.ts";
export const HELLO = "examples/docs/get-started/hello.ts";
