import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

let dir: string;
let server: Server;
let env: NodeJS.ProcessEnv;
let asked: string[];

/** A model server on this machine: every model answers "from this machine". */
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-local-only-start-"));
  asked = [];
  const item = {
    type: "message",
    id: "m1",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "from this machine", annotations: [] }],
  };
  const answer = { id: "r1", object: "response", status: "completed", output: [item] };
  const events = [
    {
      type: "response.output_text.delta",
      item_id: "m1",
      output_index: 0,
      delta: "from this machine",
    },
    { type: "response.completed", response: answer },
  ];
  server = createServer((request, response) => {
    if (request.method === "POST") asked.push(request.url ?? "");
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_LOCAL_ONLY: "1",
    OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  };
});
afterEach(async () => {
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(): Promise<void> {
  const store = new OmegaConnectStore({ dir: env.OMEGA_HOME!, env });
  await store.acknowledgeTos("2026-01-01T00:00:00.000Z", "openai");
  await store.setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("not-a-real-token", "openai-oauth"),
    source: "login",
    meta: { chatgptAccountId: "acct_test" },
  });
}

async function start(...args: readonly string[]) {
  const messages: TuiMessage[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    args: ["--backend", "openai", "--no-society-auto", "--trust-directory", "trusted", ...args],
    workspaceRoot: dir,
    io: { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), env },
  });
  await controller.start({
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  });
  return { controller, messages, statuses };
}

describe("the full screen in local-only mode with OPENAI_BASE_URL on this machine", () => {
  it("starts with a key beside a saved ChatGPT sign-in, as -p does", async () => {
    await signIn();
    env.OPENAI_API_KEY = "not-a-real-key";
    const { controller, statuses } = await start("--model", "gpt-5.2");
    await vi.waitFor(() => expect(statuses.some((s) => s.sessionReady === true)).toBe(true));
    controller.submit("hi");
    await vi.waitFor(() => expect(asked).toContain("/v1/responses"));
    expect(await controller.switchModel?.("openai", "gpt-5.4")).toMatchObject({ ok: true });
    await controller.shutdown?.();
  });

  it("does not start with the sign-in alone: that goes to the vendor", async () => {
    await signIn();
    const { controller, messages, statuses } = await start("--model", "gpt-5.2");
    expect(statuses.some((s) => s.sessionReady === true)).toBe(false);
    expect(JSON.stringify([messages, statuses])).toMatch(/local-only|OMEGA_LOCAL_ONLY/);
    expect(asked).toEqual([]);
    await controller.shutdown?.();
  });

  it("picks this machine's model for --model auto, not a provider elsewhere", async () => {
    env.OPENAI_API_KEY = "not-a-real-key";
    env.ANTHROPIC_API_KEY = "not-a-real-key";
    const { controller, messages, statuses } = await start("--model", "auto");
    await vi.waitFor(() => expect(statuses.some((s) => s.sessionReady === true)).toBe(true));
    controller.submit("refactor the retry loop for race conditions");
    await vi.waitFor(() => expect(asked).toContain("/v1/responses"));
    const picks = messages.map((m) => m.text).filter((text) => text.startsWith("auto model: "));
    expect(picks.some((text) => text.includes("(openai)"))).toBe(true);
    expect(picks.join("\n")).not.toMatch(/anthropic|kept/);
    await controller.shutdown?.();
  });
});
