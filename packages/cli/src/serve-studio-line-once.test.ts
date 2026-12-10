// `omega serve` prints a start banner when it listens and a Ready block once GET /health answers 200. Both named the
// Studio URL, so a newcomer read two Studio lines for one page. Where the Ready block follows (Studio serves its page
// and an entry can run), the banner leaves its Studio row out and the Ready block names the page once. The project is
// agent-server's serve fixture (greet, env-probe, wait).
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

describe("omega serve names the Studio page once", () => {
  it("a serve run on the serve fixture prints exactly one line starting with the Studio label, in the Ready block", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-studio-once-")); dirs.push(dir);
    const tokenFile = path.join(dir, "token");
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    vi.stubEnv("OMEGA_SERVE_TOKEN", undefined);
    const lines: string[] = [];
    const stop = new AbortController();
    const running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", path.join(dir, "serve.sqlite"), "--token-file", tokenFile, "--create-token-file"],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      for (let attempt = 0; attempt < 600 && !lines.some((line) => line.startsWith("  Try ")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      const at = lines.indexOf(`Ready: omega serve answers on ${base}`);
      expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
      const studio = lines.filter((line) => line.startsWith("  Studio"));
      expect(studio, lines.join("\n")).toEqual([`  Studio  ${base}/`]);
      expect(lines.indexOf(studio[0]!)).toBe(at + 1);
      // The banner keeps its other rows.
      expect(lines.slice(0, at).some((line) => line.startsWith(`  URL     ${base}`))).toBe(true);
      expect(lines.slice(0, at).some((line) => line.startsWith("  Store   "))).toBe(true);
      expect(lines.slice(0, at).some((line) => line.startsWith("  A2A     "))).toBe(true);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
    }
  });
});
