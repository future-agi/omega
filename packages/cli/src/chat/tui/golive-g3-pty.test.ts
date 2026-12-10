import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
// The child loads this SHA's CLI SOURCE, not a possibly stale dist. Transpilation takes place only
// inside the requested VM test run; dependencies keep the runner's built package resolution.
const loader = `
import fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from ${JSON.stringify(pathToFileURL(require.resolve("typescript")).href)};
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && context.parentURL?.includes("/packages/cli/src/") && specifier.endsWith(".js")) {
    const target = new URL(specifier, context.parentURL);
    for (const extension of [".ts", ".tsx"]) {
      const candidate = fileURLToPath(target).slice(0, -3) + extension;
      try { await fs.access(candidate); return { url: pathToFileURL(candidate).href, shortCircuit: true }; } catch {}
    }
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith("file:") && /\\.tsx?$/.test(url)) {
    const source = await fs.readFile(fileURLToPath(url), "utf8");
    return { format: "module", shortCircuit: true, source: ts.transpileModule(source, { fileName: fileURLToPath(url), compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText };
  }
  return next(url, context);
}
`;
const preload = `
import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  const options = Array.isArray(first) ? first[0] : first;
  const host = typeof options === "object" && options !== null ? options.host : typeof args[1] === "string" ? args[1] : undefined;
  if (host !== undefined && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") throw new Error("PTY fixture refuses non-loopback sockets");
  return connect.apply(this, args);
};
const fetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.protocol === "data:") return fetch(input, options); // Yoga loads embedded WASM, not a network resource.
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("PTY fixture refuses non-loopback fetch");
  return fetch(input, options);
};
`;
const entryRunner = `
import { runChatTui } from ${JSON.stringify(new URL("./entry.tsx", import.meta.url).href)};
process.exitCode = await runChatTui(["--demo", "--fullscreen", "--no-onboarding"], { workspace: process.cwd(), env: process.env });
`;
const driver = String.raw`
import errno, fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
node, loader, preload, entry, root, route = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
env = dict(PATH=os.environ.get('PATH','/usr/bin:/bin'), LANG='C.UTF-8', HOME=root, OMEGA_HOME=os.path.join(root,'omega'), OMEGA_BRAIN_DIR=os.path.join(root,'brain'), OMEGA_NO_UPDATE_CHECK='1', OMEGA_MODELS_DEV_REFRESH='0', NO_COLOR='1', TERM='xterm-256color')
proc = subprocess.Popen(['/bin/sh','-c','printf "G3 shell history before chat\\n"; exec "$@"','g3',node,'--loader',loader,'--import',preload,entry], stdin=slave, stdout=slave, stderr=slave, cwd=root, env=env, start_new_session=True)
os.close(slave)
parts=[]; started=time.monotonic(); entered=None; sent=False; killed=False
try:
  while True:
    now=time.monotonic()
    if now-started > 45:
      killed=True; proc.kill()
    readable,_,_=select.select([master],[],[],0.05)
    if readable:
      try: chunk=os.read(master,65536)
      except OSError as error:
        if error.errno==errno.EIO: break
        raise
      if not chunk: break
      parts.append(chunk)
      if entered is None and b'\x1b[?1049h' in b''.join(parts): entered=now
    if entered is not None and now-entered > 3 and not sent:
      if route=='slash': os.write(master,b'/exit\r')
      else:
        os.write(master,b'\x03'); time.sleep(0.15); os.write(master,b'\x03')
      sent=True
    if proc.poll() is not None and not readable: break
  code=proc.wait(timeout=5)
finally:
  if proc.poll() is None: proc.kill(); proc.wait(timeout=5)
  os.close(master)
print(json.dumps({'code':code,'killed':killed,'sent':sent,'bytes':b''.join(parts).decode('utf-8','replace')}))
`;

describe("G3 CT-01 real PTY", () => {
  it.each(["slash", "interrupt"])("CT-01: %s exit preserves shell scrollback with the source CLI in a PTY", async (route) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-g3-pty-"));
    const terminal = new Terminal({ cols: 80, rows: 24, scrollback: 2000, allowProposedApi: true });
    try {
      const loaderPath = path.join(root, "source-loader.mjs");
      await writeFile(loaderPath, loader);
      const preloadPath = path.join(root, "offline-preload.mjs");
      await writeFile(preloadPath, preload);
      const entryPath = path.join(root, "tui-entry.mjs");
      await writeFile(entryPath, entryRunner);
      const { stdout } = await execute("python3", ["-I", "-c", driver, process.execPath, loaderPath, preloadPath, entryPath, root, route], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
      const result = JSON.parse(stdout) as { code: number; killed: boolean; sent: boolean; bytes: string };
      expect(result.killed, result.bytes.slice(-3000)).toBe(false);
      expect(result.sent, result.bytes.slice(-3000)).toBe(true);
      expect(result.code, result.bytes.slice(-3000)).toBe(0);
      const restore = result.bytes.indexOf("\x1b[?1049l");
      expect(restore).toBeGreaterThanOrEqual(0);
      expect(result.bytes.slice(restore)).not.toContain("\x1b[3J");
      await new Promise<void>(resolve => terminal.write(result.bytes, resolve));
      const buffer = Array.from({ length: terminal.buffer.active.length }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true)).join("\n");
      expect(buffer).toContain("G3 shell history before chat");
      // Demo has no durable session: the same exit must not invent a resume claim.
      expect(result.bytes).not.toContain("session saved — resume:");
    } finally { terminal.dispose(); await rm(root, { recursive: true, force: true }); }
  }, 70_000);
});
