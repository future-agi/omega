import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

describe("a provider the person added that does not have the model", () => {
  let server: Server;
  let home: string;
  let saved: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-added-provider-"));
    mkdirSync(path.join(home, "work"));
    saved = process.env;
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(404, { "content-type": "application/json" });
        const error = { message: "gone", type: "invalid_request_error", code: "model_not_found" };
        response.end(JSON.stringify({ error }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const provider = {
      id: "stub",
      kind: "openai-compatible",
      baseUrl,
      apiKeyEnv: "STUB_KEY",
      defaultModel: "kimi",
    };
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [provider] }));
    process.env = {
      PATH: saved.PATH,
      HOME: home,
      OMEGA_HOME: path.join(home, "omega"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_MODEL_RETRY: "off",
      OMEGA_PROVIDERS_FILE: path.join(home, "providers.json"),
      STUB_KEY: "fake-key",
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = saved;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });

  // "kimi" is also a name of Moonshot, which is not asked here.
  it.each([
    ["one message", { oneShot: true, isTty: true }, ["hi"]],
    ["one message with --json", { oneShot: true, isTty: false }, ["--json", "hi"]],
    ["line mode", { isTty: true, stdinIsTty: false }, []],
  ] as const)(
    "is named by its own name: %s",
    async (_form, io, args) => {
      const shown: string[] = [];
      const stream = { write: (text: string) => shown.push(text) > 0 };
      vi.spyOn(process.stderr, "write").mockImplementation(((text: string) =>
        stream.write(String(text))) as never);
      const workspace = path.join(home, "work");
      const flags = ["--workspace", workspace, "--backend", "stub", "--model", "kimi"];
      await chatCommand([...flags, "--no-society-auto", ...args], {
        ...io,
        env: process.env,
        workspace,
        stdout: stream,
        stderr: stream,
        stdin: (async function* () {
          yield "hi";
        })(),
      } as never);
      const text = shown.join("").replace(/\s+/gu, " ");
      expect(text).toContain('stub has no model "kimi", or this account may not use it.');
      expect(text).not.toContain("Moonshot");
    },
    60_000,
  );
});
