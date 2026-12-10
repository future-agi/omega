// omega dev delivers a run's webhook: a real `omega dev` with a real worker accepts a run naming an https webhook and
// posts its callback to that URL, unsigned. fetch is stubbed so the one webhook host maps to a loopback receiver and
// nothing reaches an outside host.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";

// The sign-in guard's Node-child preload is removed for this file only (the real worker refuses every preload).
let guarded: string | undefined;
beforeAll(() => {
  guarded = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guarded === guard) delete process.env.NODE_OPTIONS;
  else if (guarded?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guarded.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guarded === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guarded;
});

const WEBHOOK = "https://hooks.example.com/omega/dev-done";
const dirs: string[] = [];
const handles: StudioDevHandle[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until<T>(read: () => T, done: (value: T) => boolean, label: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("omega dev run webhooks", () => {
  it("omega dev accepts a run naming an https webhook and posts its callback there without a signature header", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-webhooks-")));
    dirs.push(root);
    writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));

    const received: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => { received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }); res.writeHead(204); res.end(); });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => { receiver.closeAllConnections(); receiver.close(() => resolve()); }));
    const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/callback`;

    const handle = await startStudioDev(parseStudioDevArgs(["--project", root, "--port", "0"], root), { print: () => undefined });
    handles.push(handle);
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === WEBHOOK) return nativeFetch(receiverUrl, init);
      if (new URL(url).origin === new URL(handle.server.url).origin) return nativeFetch(input, init);
      throw new Error("Fixture refuses outside transport");
    });

    const response = await fetch(`${handle.server.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${handle.key.key}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ entry: "k", input: { name: "dev" }, webhook: WEBHOOK })
    });
    const answer = await response.text();
    // Not refused with webhook_unavailable: the run is accepted and has an id.
    expect(answer).not.toContain("webhook_unavailable");
    const run = JSON.parse(answer) as { id: string };
    expect(typeof run.id).toBe("string");
    await until(() => received.length, (count) => count >= 1, "the callback");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(received).toHaveLength(1);
    const post = received[0]!;
    const notice = JSON.parse(post.body) as { protocol: string; run: { id: string; environment: string } };
    expect(notice.protocol).toBe("omega-run-callback/v1");
    expect(notice.run.id).toBe(run.id);
    expect(notice.run.environment).toBe("development");
    expect(post.headers["idempotency-key"]).toMatch(/\S/);
    expect(post.headers).not.toHaveProperty("x-omega-signature");
  }, 60_000);
});
