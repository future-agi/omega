// `omega serve` prints a Ready block once it can answer (ready bar S4, part c): the Studio URL, the token file (its path,
// not the token), the agents it serves, and one copy-paste health line. It is printed after GET /health answers 200, so the
// line it prints is one the reader can run as it is; in a chat folder with no entries, after /health answers 503
// "unavailable". The project is agent-server's serve fixture (greet, env-probe, wait); the token is minted in a temporary
// folder and its value is checked to be absent from the output.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCommand } from "./serve-command.js";
import { printServeReadyBlock, serveReadyLines } from "./serve-ready.js";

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

describe("omega serve: the Ready block", () => {
  it("prints Ready with the Studio URL, the token file path, the agents and a health line, once /health answers 200", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-ready-")); dirs.push(dir);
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
      expect(lines.slice(at, at + 5)).toEqual([
        `Ready: omega serve answers on ${base}`,
        `  Studio  ${base}/`,
        `  Token   ${tokenFile}  (the file's path; the token itself is not printed)`,
        "  Agents  greet, env-probe, wait",
        `  Try     curl -fsS ${base}/health`
      ]);
      // The health line answers as printed.
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token.length).toBeGreaterThan(0);
      expect(lines.join("\n")).not.toContain(token);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
    }
  });

  // A folder where someone ran `omega chat` holds no entry, so GET /health answers 503 "unavailable". The server listens
  // and Studio shows the folder's chat runs, so serve prints Ready for what the folder has: the Studio URL, the token
  // file and an Agents line that names how to add one, in place of the agent list.
  it("prints Ready in a chat folder with no entries, with an Agents line that says how to add one", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-ready-chat-")); dirs.push(dir);
    const folder = path.join(dir, "chat-folder");
    const records = path.join(folder, ".omega", "chat-sessions.v2", "records");
    mkdirSync(records, { recursive: true });
    writeFileSync(path.join(records, "durable_run_1.json"), JSON.stringify({
      id: "durable_run_1", createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:05.000Z",
      metadata: { chatSessionId: "chat-1", transcript: [{ role: "user", content: "hi" }, { role: "assistant", content: "Echo: hi" }] }
    }));
    const tokenFile = path.join(dir, "token");
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    vi.stubEnv("OMEGA_SERVE_TOKEN", undefined);
    const lines: string[] = [];
    const stop = new AbortController();
    const running = serveCommand(["--project", folder, "--port", String(port), "--store", path.join(dir, "serve.sqlite"), "--token-file", tokenFile, "--create-token-file"],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      for (let attempt = 0; attempt < 600 && !lines.some((line) => line.startsWith("  Agents ")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      const at = lines.indexOf(`Ready: omega serve answers on ${base}`);
      expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
      expect(lines.slice(at, at + 4)).toEqual([
        `Ready: omega serve answers on ${base}`,
        `  Studio  ${base}/`,
        `  Token   ${tokenFile}  (the file's path; the token itself is not printed)`,
        "  Agents  none in this folder: omega init <dir> adds one"
      ]);
      // /health answers 503 with no runnable entry, so the block prints no `curl -fsS` line that would fail as printed.
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(503);
      expect(((await health.json()) as { status?: unknown }).status).toBe("unavailable");
      expect(lines.filter((line) => line.startsWith("  Try "))).toEqual([]);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(lines.join("\n")).not.toContain(token);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
    }
  });

  it("prints no Ready block while nothing answers on the server's address", { timeout: 30_000 }, async () => {
    const port = await freePort();
    const lines: string[] = [];
    const stop = new AbortController();
    const handle = { host: "127.0.0.1", port, url: `http://127.0.0.1:${port}`, studioPage: true, project: { entries: [] } } as unknown as Parameters<typeof printServeReadyBlock>[0];
    const printing = printServeReadyBlock(handle, { source: "file", file: "/tmp/token" }, (line) => lines.push(line), stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    stop.abort();
    await printing;
    expect(lines).toEqual([]);
  });
});

describe("omega serve: the Ready block's Token line after a signed-in Studio link", () => {
  const handle = { host: "127.0.0.1", port: 8080, url: "http://127.0.0.1:8080", studioPage: true, project: { entries: [] } } as unknown as Parameters<typeof serveReadyLines>[0];

  it("says the token is in the signed-in link only when the banner printed one for a token file", () => {
    const token = (lines: string[]) => lines.find((line) => line.startsWith("  Token   "));
    expect(token(serveReadyLines(handle, { source: "file", file: "/tmp/serve.token" }, { tokenInStudioLink: true })))
      .toBe("  Token   /tmp/serve.token  (the file's path; it is also in the signed-in Studio link above)");
    expect(token(serveReadyLines(handle, { source: "file", file: "/tmp/serve.token" })))
      .toBe("  Token   /tmp/serve.token  (the file's path; the token itself is not printed)");
    // A token from OMEGA_SERVE_TOKEN never gets a signed-in link (serve-command.ts studioLines), whatever the caller says.
    expect(token(serveReadyLines(handle, { source: "env" }, { tokenInStudioLink: true })))
      .toBe("  Token   OMEGA_SERVE_TOKEN  (the variable's name; the token itself is not printed)");
  });

  it("on a terminal, the Ready block names the signed-in link the banner printed instead of saying the token was not printed", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-ready-tty-")); dirs.push(dir);
    const tokenFile = path.join(dir, "token");
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    vi.stubEnv("OMEGA_SERVE_TOKEN", undefined);
    const lines: string[] = [];
    const stop = new AbortController();
    const wasTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    let running: Promise<number> | undefined;
    try {
      running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", path.join(dir, "serve.sqlite"), "--token-file", tokenFile, "--create-token-file"],
        { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
      for (let attempt = 0; attempt < 600 && !lines.some((line) => line.startsWith("  Try ")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(lines, lines.join("\n")).toContain(`  Studio  ${base}/#t=${token}  (opens signed in; the token stays in the fragment, which the browser does not send)`);
      const at = lines.indexOf(`Ready: omega serve answers on ${base}`);
      expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
      expect(lines[at + 2]).toBe(`  Token   ${tokenFile}  (the file's path; it is also in the signed-in Studio link above)`);
      expect(lines.slice(at).join("\n")).not.toContain("the token itself is not printed");
    } finally {
      if (wasTty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY; else Object.defineProperty(process.stdout, "isTTY", wasTty);
      stop.abort();
      if (running !== undefined) expect(await running).toBe(0);
    }
  });
});
