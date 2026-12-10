import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { REALTIME_SERVER_STATUS, realtimeCommand } from "./realtime-command.js";
import { serveCommand } from "./serve-command.js";

/**
 * True status: `omega realtime` states that no server in this open-source CLI serves
 * its API, and that is what `omega serve` does: a GET of /realtime/sessions on a running `omega serve`, with its own
 * token, is not served. The server runs on 127.0.0.1 on a port the test picks.
 */
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const PLANNING = /\byet\b|coming soon|roadmap|later phase|planned/iu;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

describe("true status: omega realtime states which server it needs", () => {
  it("--help opens with the status: no server in this CLI serves the API, in neutral words", async () => {
    let text = "";
    const code = await realtimeCommand(["--help"], { stdout: { write: (chunk: string) => { text += chunk; return true; } } as unknown as NodeJS.WriteStream });
    expect(code).toBe(0);
    expect(text.startsWith(`${REALTIME_SERVER_STATUS}\n\nUsage:`)).toBe(true);
    // The exact line. It writes `omega realtime` in backticks, so no help reader takes it for a usage line.
    expect(text.split("\n")[0]).toBe("`omega realtime` is a client of the /realtime/sessions API of an Omega runtime server. No server in this open-source CLI serves that API: " +
      "`omega serve` serves a Studio project, not this API, and the hosted server is part of the hosted Future AGI product, not available in this release. Pass --server <url> of a running server.");
    expect(REALTIME_SERVER_STATUS).toContain("No server in this open-source CLI serves that API");
    expect(REALTIME_SERVER_STATUS).not.toMatch(PLANNING);
  });

  it("with no --server, it asks for the URL of a server that serves the realtime API and prints no placeholder 127.0.0.1 URL", async () => {
    const noServer = "Pass --server with the URL of a server that serves the realtime API (/realtime/sessions); no server in this open-source CLI serves it.";
    const fetchCalls: string[] = [];
    const io = { stdout: { write: () => true } as unknown as NodeJS.WriteStream, fetch: (async (url: string) => { fetchCalls.push(url); throw new Error("no fetch"); }) as unknown as typeof fetch };
    for (const args of [["list"], ["start"], ["get", "rt_1"], ["close", "rt_1", "--reason", "done"]]) {
      await expect(realtimeCommand(args, io), args.join(" ")).rejects.toThrow(noServer);
    }
    expect(fetchCalls).toEqual([]);
    await expect(realtimeCommand(["get"], io)).rejects.toThrow("Usage: omega realtime get <sessionId> --server <url>");
    for (const args of [[], ["help"], ["--help"]]) {
      let text = "";
      expect(await realtimeCommand(args, { stdout: { write: (chunk: string) => { text += chunk; return true; } } as unknown as NodeJS.WriteStream })).toBe(0);
      expect(text, args.join(" ")).not.toContain("127.0.0.1");
      expect(text, args.join(" ")).toContain("  omega realtime list --server <url> [--json]\n");
    }
  });

  it("a running omega serve does not serve /realtime/sessions, with its own token", async () => {
    const token = mintServeToken();
    const port = await freePort();
    const previous = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = token;
    const store = path.join(process.cwd(), ".omega", `serve-true-status-${port}.sqlite`);
    const stop = new AbortController();
    const running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", store],
      { print: () => undefined, printError: () => undefined, stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status).toBe(200);
      const authorized = { authorization: `Bearer ${token}` };
      expect((await fetch(`${base}/studio/v1/runs`, { method: "POST", headers: { ...authorized, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "Lin" }) })).status).toBe(200);
      const list = await fetch(`${base}/realtime/sessions`, { headers: authorized });
      expect(list.status).toBe(404);
      const start = await fetch(`${base}/realtime/sessions`, { method: "POST", headers: { ...authorized, "content-type": "application/json" }, body: "{}" });
      expect(start.status).toBe(404);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
      if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
    }
  }, 60_000);
});
