import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";
import { deployCommand } from "./deploy-command.js";

// `omega deploy github rotate-secret` THROUGH the CLI's stdout boundary (withTypedEchoMaskedOnOutput), with a readable and
// an unreadable connect store, in text and --json. The secret is shown once and a replay never shows it again, so a
// rotation must never be sent when the boundary would mask the new secret as [redacted]. Stub fetch; synthetic values.
const BASE = "http://127.0.0.1:43125/omega", ID = "dep-0123456789abcdef";
const ROUTE = `/workspace/deployments/${ID}/source/github/webhook-secret`;
const SECRET = "synthetic-webhook-fixture-value-a1"; // a candidate run: 16+ characters of the run alphabet with a letter and a digit
const HOOK = "https://cp.example/omega/hooks/github/dep-0123456789abcdef";
const api = cliMain as unknown as { readonly withTypedEchoMaskedOnOutput: <T>(args: readonly string[], run: () => Promise<T>) => Promise<T> };

const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE"] as const;
let saved: Record<string, string | undefined> = {};
let home = "";
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-rotate-boundary-"));
  process.env.OMEGA_HOME = home;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of VARIABLES) { const value = saved[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  process.exitCode = undefined;
  await rm(home, { recursive: true, force: true });
});

type Seen = { method: string; path: string };
function stub(): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)), route = url.pathname.substring(new URL(BASE).pathname.length), method = init?.method ?? "GET";
    seen.push({ method, path: route });
    const body = route === "/workspace/deployments" ? { deployments: [{ id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1 }] }
      : route === ROUTE && method === "POST" ? { url: HOOK, secret: SECRET, request_id: "req-7" } : undefined;
    if (body === undefined) throw new Error(`Unexpected fixture route ${method} ${route}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

async function run(options: { unreadable: boolean; json: boolean; key?: string }) {
  if (options.unreadable) await writeFile(path.join(home, "connect.json"), "{ not json", { mode: 0o600 });
  const file = path.join(home, "token"), token = `tok-${randomUUID()}`, key = options.key ?? randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  const args = ["deploy", "github", "rotate-secret", "--control-plane", BASE, "--token-file", file, "--name", "sample", "--yes", "--idempotency-key", key, ...(options.json ? ["--json"] : [])];
  const seen = stub();
  const original = [process.stdout.write, process.stderr.write] as const;
  const out: string[] = [], err: string[] = [];
  const sink = (into: string[]) => ((chunk: unknown, ...rest: unknown[]) => {
    into.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
    const callback = rest.find((item) => typeof item === "function") as (() => void) | undefined; callback?.(); return true;
  }) as typeof process.stdout.write;
  process.stdout.write = sink(out); process.stderr.write = sink(err);
  let code: number;
  try { code = await api.withTypedEchoMaskedOnOutput(args, () => deployCommand(args.slice(1))); }
  finally { process.stdout.write = original[0]; process.stderr.write = original[1]; }
  return { code, seen, out: out.join(""), err: err.join(""), token, key };
}
const posts = (seen: readonly Seen[]) => seen.filter((request) => request.method === "POST");
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("omega deploy github rotate-secret through the stdout boundary", () => {
  for (const json of [false, true]) {
    const mode = json ? "--json" : "text";

    it(`readable store, ${mode}: sends one POST and prints the secret once; the bearer stays masked`, async () => {
      const result = await run({ unreadable: false, json });
      expect(result.code).toBe(0);
      expect(posts(result.seen)).toHaveLength(1);
      expect(count(result.out, SECRET)).toBe(1);
      // A readable store masks the saved and typed values only, so the key and id print as they do today; the bearer never does.
      for (const text of [result.out, result.err]) expect(text).not.toContain(result.token);
    });

    it(`unreadable store, ${mode}: never sends the POST without showing the secret (nothing rotated, exit 1, no request)`, async () => {
      const result = await run({ unreadable: true, json });
      expect(result.code).toBe(1);
      expect(result.seen).toEqual([]);
      expect(result.out).not.toContain("[redacted]");
      const said = result.out + result.err;
      expect(said).toContain("connect.json");
      for (const text of [result.out, result.err]) {
        expect(text).not.toContain(result.token);
        expect(text).not.toContain(result.key);
        expect(text).not.toContain(ID);
        expect(text).not.toContain(SECRET);
      }
    });
  }
});
