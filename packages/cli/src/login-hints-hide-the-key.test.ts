import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authCommand, loginCommand } from "./auth-command.js";
import { loadGatewayAuth } from "./gateway-auth-store.js";
import { gatewayLoginCommand } from "./gateway-cli-commands.js";
import { setupCommand } from "./setup-command.js";

const SRC = import.meta.dirname;
/** `--key <key>`, `--api-key <key>` or `--key "$KEY"`: the key itself on a command line. */
const KEY_ON_THE_LINE =
  /omega (?:auth )?(?:login|provider add)[^`\n"]*--(?:api-)?key[ =](?:<|"|\\"|\$)/u;

describe("a hint to sign in", () => {
  it("never names a command with the key on it, in any source of the CLI", () => {
    const told: string[] = [];
    for (const entry of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/u.test(entry.name) || /\.test\.tsx?$/u.test(entry.name))
        continue;
      const file = path.join(entry.parentPath, entry.name);
      for (const [index, line] of readFileSync(file, "utf8").split("\n").entries()) {
        if (/^\s*(?:\*|\/\/|\/\*)/u.test(line) || !KEY_ON_THE_LINE.test(line)) continue;
        told.push(`${path.relative(SRC, file)}:${index + 1}: ${line.trim()}`);
      }
    }
    // The help pages still list the flag for the scripts that use it: a synopsis, or a line that says who sees the key.
    const hints = told.filter(
      (line) =>
        !/Usage: |"omega login \[|omega login --provider <id>|others can see it/u.test(line),
    );
    expect(hints).toEqual([]);
  });

  it("points at the hidden prompt or --key-stdin when no key can be asked for", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-login-hints-"));
    try {
      let text = "";
      const write = (value: string) => {
        text += value;
        return true;
      };
      const io = { env: { OMEGA_HOME: home }, isTty: false, stdout: { write }, stderr: { write } };
      expect(await loginCommand(["claude"], io)).toBe(1);
      expect(await authCommand(["login", "--groq", "--api-key"], io)).toBe(1);
      expect(await setupCommand(["--provider", "openai"], io)).toBe(2);
      expect(text).toContain("pipe it in to `omega login claude --key-stdin`");
      expect(text).toContain(
        "Pipe it in with --key-stdin, or run this in a terminal, which asks for it with hidden input.",
      );
      expect(text).toContain("Pipe it in to: omega login openai --api-key --key-stdin");
      expect(text).not.toMatch(/--(?:api-)?key[ =]</u);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("omega login gateway --key-stdin", () => {
  const KEY = "gateway-key-from-a-pipe-1";
  let home: string;
  let server: Server;
  let url: string;
  const seen: string[] = [];

  beforeAll(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-login-gateway-"));
    server = createServer((request, response) => {
      seen.push(`${request.url} ${request.headers.authorization}`);
      if (request.url === "/v1/key") return void response.writeHead(404).end();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          authenticated: true,
          kind: "api_key",
          user: { id: "u", email: "a@example.com", name: "A" },
          org: { id: "o", name: "Org", plan: "team" },
          balanceUsd: 1,
          monthlySpendUsd: 0,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  async function login(args: string[], piped: string) {
    let text = "";
    const write = (value: string) => {
      text += value;
      return true;
    };
    const env = { OMEGA_HOME: home };
    const code = await gatewayLoginCommand(args, {
      env,
      stdout: { write },
      stderr: { write },
      readStdin: async () => piped,
    });
    return { code, text, stored: loadGatewayAuth(env)?.accessToken };
  }

  it("stores the piped key and never prints it; an empty pipe stores nothing", async () => {
    const empty = await login(["gateway", "--key-stdin", "--gateway-url", url], "\n");
    expect(empty).toEqual({
      code: 1,
      text: "No API key on stdin; nothing stored.\n",
      stored: undefined,
    });
    expect(seen).toEqual([]);

    const done = await login(["gateway", "--key-stdin", "--gateway-url", url], `${KEY}\n`);
    expect(done.code, done.text).toBe(0);
    expect(done.stored).toBe(KEY);
    expect(done.text).not.toContain(KEY);
    expect(seen.every((line) => line.endsWith(`Bearer ${KEY}`))).toBe(true);
  });

  it("keeps --api-key <key> as it was, with or without --key-stdin next to it", async () => {
    const done = await login(["--api-key", "flag-key-2", "--key-stdin", "--gateway-url", url], KEY);
    expect(done.code, done.text).toBe(0);
    expect(done.stored).toBe("flag-key-2");
  });
});
