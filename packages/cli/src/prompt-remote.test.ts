import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilePromptRegistry, createPromptVersion, promptVersionToJson, type PromptVersion } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { promptCommand } from "./prompt-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";

// Loopback fixtures for `omega prompt push|pull` and `--server` on list|get|diff. The fake server speaks the
// studio-prompt/1 route contract exactly. Every value is synthetic and visibly fake.
const PROTOCOL = "studio-prompt/1";
const SECRET = "api_key=SYNTHETICpromptSecret0000TEST";
/** A run core's secret patterns flag (60 or more base64 characters) that the free-text redactor alone does not. */
const LONG_RUN = "SYNTHETICpromptLongRun0000000000000000000000000000000000000000TEST";
const TOKEN ="fixture-prompt-token-0123456789abc";
const CLOCK = "2026-02-01T00:00:00.000Z";
const dirs: string[] = [], servers: Server[] = [];
interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
const refusal = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: { code, message, ...extra } });

class FakePromptServer {
  readonly prompts = new Map<string, PromptVersion[]>();
  readonly tags = new Map<string, Map<string, string>>();
  readonly seen: Seen[] = [];
  /** The server's write keys: one answer per Idempotency-Key, with the fingerprint (method, path, body) of its first request. */
  private readonly replays = new Map<string, { fingerprint: string; status: number; body: unknown }>();
  /** A refusal sent instead of applying a write, as the server sends invalid_prompt, secret_in_prompt or actor_required. */
  refuse: ((entry: Seen) => { status: number; code: string; message: string; extra?: Record<string, unknown> } | undefined) | undefined;
  protocol = PROTOCOL;
  pageSize = 100;
  /** `before`: the request is dropped without being applied; `after`: it is applied, then the answer is lost. */
  dropWrite: "before" | "after" | undefined;
  /** Runs once, right after the first GET of a prompt's latest version answers (a second writer arrives). */
  afterLatest: (() => void) | undefined;

  constructor(readonly url: string) {}
  load(promptId: string, versions: readonly PromptVersion[]): void { this.prompts.set(promptId, [...versions]); }
  versions(promptId: string): PromptVersion[] { return this.prompts.get(promptId) ?? []; }
  posts(): Seen[] { return this.seen.filter((entry) => entry.method === "POST"); }
  writes(): Seen[] { return this.seen.filter((entry) => entry.method !== "GET"); }

  handle(req: IncomingMessage, res: ServerResponse, entry: Seen): void {
    const url = new URL(entry.path, "http://fixture.invalid");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const body = entry.body === "" ? undefined : JSON.parse(entry.body) as Record<string, unknown>;
    if (parts[0] !== "studio" || parts[1] !== "v1" || parts[2] !== "prompts") return reply(res, 404, refusal("not_found", "no route"));
    const promptId = parts[3];
    const send = (status: number, payload: Record<string, unknown>) => reply(res, status, "error" in payload ? payload : { protocol: this.protocol, ...payload });
    if (promptId === undefined) {
      if (entry.method !== "GET") return reply(res, 405, refusal("method_not_allowed", "no"));
      const items = [...this.prompts.entries()].map(([id, list]) => ({
        promptId: id, name: list[list.length - 1]!.name, latestVersion: list[list.length - 1]!.version, latestVersionId: list[list.length - 1]!.id,
        tags: Object.fromEntries(this.tags.get(id) ?? []), updatedAt: list[list.length - 1]!.createdAt
      }));
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return send(200, { items: items.slice(0, limit), nextCursor: items.length > limit ? "more" : null });
    }
    const list = this.prompts.get(promptId);
    const kind = parts[4], target = parts[5];
    if (kind === "versions" && target === undefined && entry.method === "GET") {
      if (list === undefined) return send(404, refusal("prompt_not_found", "no such prompt"));
      const newest = [...list].reverse();
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const size = Math.min(Number(url.searchParams.get("limit") ?? this.pageSize), this.pageSize);
      const items = newest.slice(start, start + size).map(promptVersionToJson);
      return send(200, { items, nextCursor: start + size < newest.length ? String(start + size) : null });
    }
    if (kind === "versions" && target !== undefined && entry.method === "GET") {
      const found = list === undefined ? undefined : target === "latest" ? list[list.length - 1] : list.find((version) => version.id === target);
      if (list === undefined) send(404, refusal("prompt_not_found", "no such prompt"));
      else if (found === undefined) send(404, refusal("version_not_found", "no such version"));
      else send(200, { version: promptVersionToJson(found) });
      if (target === "latest" && this.afterLatest !== undefined) { const run = this.afterLatest; this.afterLatest = undefined; run(); }
      return;
    }
    if (kind === "tags" && target !== undefined && entry.method === "GET") {
      // As the server's store answers: an unknown prompt first, then a missing pointer as version_not_found.
      if (list === undefined) return send(404, refusal("prompt_not_found", "No prompt has this id."));
      const id = this.tags.get(promptId)?.get(target);
      const found = id === undefined ? undefined : list.find((version) => version.id === id);
      return found === undefined ? send(404, refusal("version_not_found", "No version matches this tag.")) : send(200, { version: promptVersionToJson(found) });
    }
    // A key replays its first answer for 24 hours only to the same method, path and body; the same key with another
    // request is a 422 idempotency_conflict. A write without a key is never replayed.
    const header = entry.headers["idempotency-key"];
    const key = typeof header === "string" ? header : undefined;
    const fingerprint = `${entry.method} ${url.pathname}\n${JSON.stringify(body ?? null)}`;
    const replayed = key === undefined ? undefined : this.replays.get(key);
    if (replayed !== undefined) {
      return replayed.fingerprint === fingerprint ? reply(res, replayed.status, replayed.body)
        : reply(res, 422, refusal("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", { header: "idempotency-key" }));
    }
    const refused = this.refuse?.(entry);
    if (refused !== undefined) return reply(res, refused.status, refusal(refused.code, refused.message, refused.extra));
    if (this.dropWrite === "before") { this.dropWrite = undefined; req.socket.destroy(); return; }
    let status = 200, payload: Record<string, unknown>;
    if (kind === "versions" && target === undefined && entry.method === "POST") {
      const latest = list?.[list.length - 1];
      const previous = body?.previousVersionId ?? undefined;
      if (previous !== latest?.id) {
        return send(409, refusal("version_conflict", "the server has newer versions", { latestVersionId: latest?.id ?? null }));
      }
      const input = { promptId, name: body!.name, role: body!.role, template: body!.template, variables: body!.variables, ...(body!.model === undefined ? {} : { model: body!.model }),
        ...(body!.label === undefined ? {} : { label: body!.label }), ...(body!.tags === undefined ? {} : { tags: body!.tags }),
        ...(body!.metadata === undefined ? {} : { metadata: body!.metadata }) } as Parameters<typeof createPromptVersion>[0];
      const candidate = createPromptVersion(input, latest, { createdAt: CLOCK });
      if (latest !== undefined && candidate.fingerprint === latest.fingerprint) payload = { protocol: this.protocol, version: promptVersionToJson(latest), created: false };
      else { this.prompts.set(promptId, [...(list ?? []), candidate]); status = 201; payload = { protocol: this.protocol, version: promptVersionToJson(candidate), created: true }; }
    } else if (kind === "tags" && target !== undefined && entry.method === "PUT") {
      const versionId = String(body?.versionId);
      if (list?.find((version) => version.id === versionId) === undefined) return send(404, refusal("version_not_found", "no such version"));
      this.tags.set(promptId, new Map([...(this.tags.get(promptId) ?? []), [target, versionId]]));
      payload = { protocol: this.protocol, promptId, tag: target, versionId };
    } else return reply(res, 405, refusal("method_not_allowed", "no"));
    if (key !== undefined) this.replays.set(key, { fingerprint, status, body: payload });
    if (this.dropWrite === "after") { this.dropWrite = undefined; req.socket.destroy(); return; }
    reply(res, status, payload);
  }
}

async function fixture() {
  const root = fileURLToPath(new URL("../../../.omega/prompt-remote/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, TOKEN, { mode: 0o600 });
  const storePath = join(dir, "prompts.json");
  const holder: { server?: FakePromptServer } = {};
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "", path: req.url ?? "", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") };
      holder.server!.seen.push(entry); holder.server!.handle(req, res, entry);
    });
  });
  servers.push(http);
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const server = holder.server = new FakePromptServer(url);
  const run = async (...args: string[]) => {
    let text = "", err = "";
    const code = await promptCommand(args, { stdout: { write: (chunk) => { text += chunk; } }, stderr: { write: (chunk) => { err += chunk; } }, stdin: (async function* () {})() });
    return { code, text, err };
  };
  const remote = (...args: string[]) => run(...args, "--server", url, "--token-file", tokenFile);
  const registry = new FilePromptRegistry(storePath);
  /** Local versions for one prompt, created through the store's own API. */
  const local = async (promptId: string, templates: readonly string[], extra: Record<string, unknown> = {}) => {
    for (const [index, template] of templates.entries()) {
      await registry.createVersion({ promptId, name: `Triage ${promptId}`, template, ...extra } as Parameters<typeof registry.createVersion>[0]);
    }
    return registry.listVersions({ promptId });
  };
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, TOKEN, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  return { dir, url, tokenFile, storePath, server, run, remote, registry, local, profile };
}
/** A server-side copy of local versions: the same ids and fingerprints, with the server's clock. */
function onServer(versions: readonly PromptVersion[]): PromptVersion[] {
  return versions.map((version) => ({ ...version, createdAt: CLOCK }));
}
const usage = (r: { code: number; err: string; text: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.err).toMatch(/^error: \S/); expect(r.text).toBe("");
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega prompt push", () => {
  it("sends two new versions oldest first, each with the previousVersionId of the server's latest at that moment", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["Classify {{ticket}}", "Classify {{ticket}} politely"]);
    const r = await f.remote("push", "--store", f.storePath, "--json");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const sent = f.server.posts().map((entry) => JSON.parse(entry.body) as Record<string, unknown>);
    expect(sent).toHaveLength(2);
    expect(sent.map((body) => body.template)).toEqual(["Classify {{ticket}}", "Classify {{ticket}} politely"]);
    const stored = f.server.versions("support");
    expect(stored).toHaveLength(2);
    expect(sent[0]!.previousVersionId).toBeNull();
    expect(sent[1]!.previousVersionId).toBe(stored[0]!.id);
    expect(f.server.posts().map((entry) => entry.path)).toEqual(["/studio/v1/prompts/support/versions", "/studio/v1/prompts/support/versions"]);
    expect(f.server.posts().map((entry) => entry.headers.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(f.server.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/prompts/support/versions/latest" });
    expect(versions).toHaveLength(2);
    const summary = JSON.parse(r.text) as { prompts: Array<{ promptId: string; versions: Array<{ created: boolean }> }> };
    expect(summary.prompts[0]).toMatchObject({ promptId: "support" });
    expect(summary.prompts[0]!.versions.map((item) => item.created)).toEqual([true, true]);
  });

  it("sends only the versions newer than the server's latest, and one prompt when --prompt-id names it", async () => {
    const f = await fixture();
    const support = await f.local("support", ["One {{a}}", "Two {{a}}", "Three {{a}}"]);
    await f.local("billing", ["Bill {{a}}"]);
    f.server.load("support", onServer(support.slice(0, 2)));
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    expect(f.server.posts()).toHaveLength(1);
    expect(JSON.parse(f.server.posts()[0]!.body)).toMatchObject({ template: "Three {{a}}", previousVersionId: support[1]!.id });
    expect(f.server.versions("billing")).toEqual([]);
    expect(f.server.seen.every((entry) => !entry.path.includes("billing"))).toBe(true);
  });

  it("reports unchanged content as already on the server and sends nothing", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["Classify {{ticket}}"]);
    f.server.load("support", onServer(versions));
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    expect(r.text).toContain("already on the server");
    expect(f.server.writes()).toEqual([]);
  });

  it("refuses a local version whose content repeats its predecessor's, naming the prompt and both versions, and pushes nothing", async () => {
    const f = await fixture();
    // v1 A, v2 A, v3 B: the server answers v2 with its v1 (created:false) and would store v3 as its v2 under another id.
    const versions = await f.local("support", ["Classify {{ticket}}", "Classify {{ticket}}", "Classify {{ticket}} politely"]);
    expect(versions[1]!.fingerprint).toBe(versions[0]!.fingerprint);
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("support");
    expect(r.err).toContain(versions[0]!.id);
    expect(r.err).toContain(versions[1]!.id);
    expect(f.server.writes()).toEqual([]);
    expect(f.server.versions("support")).toEqual([]);
  });

  it("refuses a local history with a gap in its numbering before any write, naming the prompt and the version", async () => {
    const f = await fixture();
    const one = createPromptVersion({ promptId: "support", name: "Triage support", template: "One {{a}}" }, undefined, { createdAt: CLOCK });
    const three = createPromptVersion({ promptId: "support", name: "Triage support", template: "Three {{a}}" }, undefined, { version: 3, createdAt: CLOCK });
    await writeFile(f.storePath, `${JSON.stringify({ version: 1, versions: [promptVersionToJson(one), promptVersionToJson(three)] }, null, 2)}\n`);
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("support");
    expect(r.err).toContain(three.id);
    expect(f.server.writes()).toEqual([]);
    expect(f.server.versions("support")).toEqual([]);
  });

  it("stops when the server stores a version under another id than the local one, naming both ids, and pushes nothing further", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}", "Two {{a}}"]);
    // The same content at another number: its fingerprint matches, its id does not.
    const elsewhere = createPromptVersion({ promptId: "support", name: "Triage support", template: "One {{a}}" }, undefined, { version: 2, createdAt: CLOCK });
    expect(elsewhere.fingerprint).toBe(versions[0]!.fingerprint);
    const original = f.server.handle.bind(f.server);
    f.server.handle = (req, res, entry) => entry.method === "POST"
      ? reply(res, 201, { protocol: PROTOCOL, version: promptVersionToJson(elsewhere), created: true }) : original(req, res, entry);
    const r = await f.remote("push", "--prompt-id", "support", "--tag", "release", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain(versions[0]!.id);
    expect(r.err).toContain(elsewhere.id);
    expect(r.err).not.toMatch(/^next:/m);
    expect(f.server.posts()).toHaveLength(1);
    expect(f.server.seen.filter((entry) => entry.method === "PUT")).toEqual([]);
  });

  it("stops on a 409 with the server's latest version id and the pull line, and sends no later version", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}", "Two {{a}}"]);
    f.server.afterLatest = () => {
      f.server.load("support", [createPromptVersion({ promptId: "support", name: "Other writer", template: "Elsewhere {{a}}" }, undefined, { createdAt: CLOCK })]);
    };
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(f.server.posts()).toHaveLength(1);
    const latest = f.server.versions("support")[0]!.id;
    expect(r.err).toContain(latest);
    expect(r.err).toContain("The server has newer versions; run omega prompt pull first.");
    expect(f.server.versions("support")).toHaveLength(1);
  });

  it("refuses with the pull line, before any write, when the server's latest is not in the local history", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    f.server.load("support", [createPromptVersion({ promptId: "support", name: "Other writer", template: "Elsewhere {{a}}" }, undefined, { createdAt: CLOCK })]);
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("The server has newer versions; run omega prompt pull first.");
    expect(r.err).toContain(f.server.versions("support")[0]!.id);
    expect(f.server.writes()).toEqual([]);
  });

  it.each([
    ["template", { template: `Use ${SECRET} to call {{tool}}` }, /template/],
    ["metadata", { template: "Fine {{tool}}", metadata: { note: SECRET } }, /metadata/]
  ])("refuses a secret-shaped %s with exit 2 before any request, naming the prompt, version and field but never the value", async (_name, extra, field) => {
    const f = await fixture();
    const versions = await f.local("support", ["Clean {{tool}}"]);
    await f.registry.createVersion({ promptId: "support", name: "Leaky", ...extra } as Parameters<typeof f.registry.createVersion>[0]);
    const all = await f.registry.listVersions({ promptId: "support" });
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err).toContain("support");
    expect(r.err).toContain(all[1]!.id);
    expect(r.err).toMatch(field);
    expect(r.err).not.toContain(SECRET);
    expect(r.text).not.toContain(SECRET);
    expect(versions).toHaveLength(1);
  });

  it("refuses a secret-shaped prompt id with exit 2 before any request, naming the field but never the value", async () => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: SECRET, name: "Odd id", template: "Fine {{a}}" });
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err).toContain("promptId");
    expect(r.err).not.toContain(SECRET);
  });

  it("never sends a secret-shaped value in a dry run either", async () => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: "support", name: "Leaky", template: `Use ${SECRET} to call {{tool}}` });
    const r = await f.remote("push", "--store", f.storePath, "--dry-run");
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err + r.text).not.toContain(SECRET);
  });

  it("derives a stable Idempotency-Key from the local version id, so a rerun after a request that never arrived sends the same key", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}"]);
    f.server.dropWrite = "before";
    const first = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(first.code).toBe(1);
    const second = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(second.code).toBe(0);
    const keys = f.server.posts().map((entry) => entry.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(String(keys[0])).toContain(versions[0]!.id);
    expect(f.server.versions("support")).toHaveLength(1);
  });

  it("prints a next: repeat line after a lost answer, and the repeat finds the version already on the server", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    f.server.dropWrite = "after";
    const first = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(first.code).toBe(1);
    expect(first.err).toMatch(/^next: omega prompt push .*--prompt-id support/m);
    expect(first.err).not.toContain(TOKEN);
    expect(f.server.versions("support")).toHaveLength(1);
    const second = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(second.code).toBe(0);
    expect(second.text).toContain("already on the server");
    expect(f.server.posts()).toHaveLength(1);
    expect(f.server.versions("support")).toHaveLength(1);
  });

  it("moves --tag to the last pushed version with a per-run Idempotency-Key, so a rerun after the tag moved elsewhere moves it back", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}", "Two {{a}}"]);
    const r = await f.remote("push", "--prompt-id", "support", "--tag", "release", "--store", f.storePath);
    expect(r.code).toBe(0);
    const last = f.server.versions("support")[1]!;
    expect(last.id).toBe(versions[1]!.id);
    const put = f.server.seen.filter((entry) => entry.method === "PUT");
    expect(put).toHaveLength(1);
    expect(put[0]).toMatchObject({ path: "/studio/v1/prompts/support/tags/release" });
    expect(JSON.parse(put[0]!.body)).toEqual({ versionId: last.id });
    expect(put[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(f.server.tags.get("support")?.get("release")).toBe(last.id);
    expect(f.server.seen.indexOf(put[0]!)).toBeGreaterThan(f.server.seen.indexOf(f.server.posts()[1]!));
    // Another writer moves the tag. The same push again must move it back, not get the first answer replayed for 24 hours.
    f.server.tags.set("support", new Map([["release", versions[0]!.id]]));
    const again = await f.remote("push", "--prompt-id", "support", "--tag", "release", "--store", f.storePath);
    expect(again.code).toBe(0);
    const puts = f.server.seen.filter((entry) => entry.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.headers["idempotency-key"]).not.toBe(puts[0]!.headers["idempotency-key"]);
    expect(f.server.tags.get("support")?.get("release")).toBe(last.id);
  });

  it("refuses a malformed --tag with exit 2 before any request", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    usage(await f.remote("push", "--tag", "Release Candidate", "--store", f.storePath), /--tag/);
    expect(f.server.seen).toEqual([]);
  });

  it("writes nothing with --dry-run and prints the plan", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}", "Two {{a}}"]);
    const r = await f.remote("push", "--prompt-id", "support", "--tag", "release", "--store", f.storePath, "--dry-run");
    expect(r.code).toBe(0);
    expect(f.server.writes()).toEqual([]);
    expect(f.server.versions("support")).toEqual([]);
    expect(r.text).toMatch(/would push/);
    expect(r.text.match(/would push/g)).toHaveLength(2);
    expect(r.text).toContain("release");
  });

  it("refuses to write through a profile and sends no request", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    await f.profile();
    usage(await f.run("push", "--store", f.storePath), /profile/);
    expect(f.server.seen).toEqual([]);
  });

  it("writes through the OMEGA_RUNS_SERVER environment pair", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.run("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    expect(f.server.versions("support")).toHaveLength(1);
  });

  it("refuses a local prompt that does not exist", async () => {
    const f = await fixture();
    const r = await f.remote("push", "--prompt-id", "missing", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("missing");
    expect(f.server.seen).toEqual([]);
  });

  it("refuses a version over the server's limits before any request", async () => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: "support", name: "Big", template: `${"x".repeat(65_537)} {{a}}` });
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(r.err).toContain("support");
    expect(f.server.seen).toEqual([]);
  });

  it("maps a 422 secret_in_prompt to one line naming the prompt, version and field, never a value, and pushes nothing further", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}", "Two {{a}}"]);
    const original = f.server.handle.bind(f.server);
    f.server.handle = (req, res, entry) => entry.method === "POST"
      ? reply(res, 422, refusal("secret_in_prompt", `metadata.note looks like ${SECRET}`)) : original(req, res, entry);
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(f.server.posts()).toHaveLength(1);
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain("support");
    expect(r.err).toContain(versions[0]!.id);
    expect(r.err).toContain("metadata");
    expect(r.err).toContain("secret_in_prompt");
    expect(r.err).not.toContain(SECRET);
    expect(r.err).not.toContain("looks like");
  });

  it("withholds the prompt id everywhere when the server's 422 secret_in_prompt names promptId", async () => {
    for (const mode of [[], ["--json"]]) {
      const f = await fixture();
      // "alpha" goes first and is pushed; the server then flags the id of "harborlight" as a secret.
      await f.local("alpha", ["One {{a}}"]);
      await f.local("harborlight", ["Two {{a}}"]);
      f.server.refuse = (entry) => entry.method === "POST" && entry.path.includes("/harborlight/")
        ? { status: 422, code: "secret_in_prompt", message: "The promptId contains a secret; remove it and push again. Nothing was written.", extra: { field: "promptId" } } : undefined;
      const r = await f.remote("push", "--store", f.storePath, ...mode);
      expect(r.code).toBe(1);
      expect(f.server.versions("alpha")).toHaveLength(1);
      expect(r.err).toContain("the prompt id");
      expect(r.err).toContain("secret_in_prompt");
      expect(r.text + r.err).not.toContain("harborlight");
    }
  });

  it("does not take a matching fingerprint at another version number for the server's latest", async () => {
    const f = await fixture();
    // Local: v1 A, v2 B, v3 A. Server: v1 B, v2 A. The server's latest has the content of local v3, but its history is another one.
    await f.local("support", ["Alpha {{a}}", "Beta {{a}}", "Alpha {{a}}"]);
    const one = createPromptVersion({ promptId: "support", name: "Triage support", template: "Beta {{a}}" }, undefined, { createdAt: CLOCK });
    const two = createPromptVersion({ promptId: "support", name: "Triage support", template: "Alpha {{a}}" }, one, { createdAt: CLOCK });
    f.server.load("support", [one, two]);
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("The server has newer versions; run omega prompt pull first.");
    expect(r.text).not.toContain("already on the server");
    expect(f.server.writes()).toEqual([]);
  });

  it("refuses a created:false answer that names another version than the one sent", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    const unrelated = createPromptVersion({ promptId: "support", name: "Other", template: "Unrelated {{a}}" }, undefined, { createdAt: CLOCK });
    const original = f.server.handle.bind(f.server);
    f.server.handle = (req, res, entry) => entry.method === "POST"
      ? reply(res, 200, { protocol: PROTOCOL, version: promptVersionToJson(unrelated), created: false }) : original(req, res, entry);
    const r = await f.remote("push", "--prompt-id", "support", "--tag", "release", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("already on the server");
    expect(f.server.seen.filter((entry) => entry.method === "PUT")).toEqual([]);
  });

  it("refuses a secret-shaped tag with exit 2 before any request", async () => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: "support", name: "Tagged", template: "Fine {{a}}", tags: [SECRET] });
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err).toContain("tags");
    expect(r.err).not.toContain(SECRET);
  });

  it("refuses a value core's secret patterns flag, as the server does, with exit 2 before any request", async () => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: "support", name: "Encoded", template: `Use ${LONG_RUN} to call {{tool}}` });
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err).toContain("template");
    expect(r.err + r.text).not.toContain(LONG_RUN);
  });

  it.each([
    ["label", { label: "x ".repeat(101) }],
    ["model", { model: "x ".repeat(101) }],
    ["tags", { tags: Array.from({ length: 21 }, (_, index) => `t${index}`) }],
    ["metadata", { metadata: { note: "x ".repeat(8200) } }],
    ["variables", { variables: [{ name: "a", description: "x ".repeat(1001) }] }]
  ])("refuses a %s over the server's bounds with exit 2 before any request, naming the field", async (field, extra) => {
    const f = await fixture();
    await f.registry.createVersion({ promptId: "support", name: "Bounded", template: "Fine {{a}}", ...extra } as Parameters<typeof f.registry.createVersion>[0]);
    const r = await f.remote("push", "--store", f.storePath);
    expect(r.code).toBe(2);
    expect(f.server.seen).toEqual([]);
    expect(r.err).toContain(field);
  });

  it("says nothing further was pushed after a refusal once a version was pushed, and prints what was pushed", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}", "Two {{a}}"]);
    f.server.refuse = (entry) => entry.method === "POST" && f.server.posts().length === 2
      ? { status: 422, code: "invalid_prompt", message: "$.template: must be a non-empty string", extra: { path: "$.template" } } : undefined;
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain("nothing further was pushed");
    expect(r.err).not.toContain("nothing was changed");
    expect(r.text).toContain(versions[0]!.id);
    expect(f.server.versions("support")).toHaveLength(1);
  });

  it("with --json, lists the versions pushed before a refusal in a pushed array", async () => {
    const f = await fixture();
    const versions = await f.local("support", ["One {{a}}", "Two {{a}}"]);
    f.server.refuse = (entry) => entry.method === "POST" && f.server.posts().length === 2
      ? { status: 422, code: "invalid_prompt", message: "$.template: must be a non-empty string", extra: { path: "$.template" } } : undefined;
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath, "--json");
    expect(r.code).toBe(1);
    const body = JSON.parse(r.text) as { pushed: Array<{ promptId: string; id: string }> };
    expect(body.pushed.map((item) => [item.promptId, item.id])).toEqual([["support", versions[0]!.id]]);
    expect(r.err).toContain("nothing further was pushed");
  });
});

describe("omega prompt pull", () => {
  const seedServer = (f: Awaited<ReturnType<typeof fixture>>) => {
    const one = createPromptVersion({ promptId: "support", name: "Triage", template: "One {{a}}", tags: ["release"], metadata: { team: "core" }, authorId: "ada" }, undefined, { createdAt: "2026-01-01T00:00:00.000Z" });
    const two = createPromptVersion({ promptId: "support", name: "Triage", template: "Two {{a}}", model: "echo", label: "second" }, one, { createdAt: "2026-01-02T03:04:05.678Z" });
    f.server.load("support", [one, two]);
    f.server.tags.set("support", new Map([["release", one.id]]));
    return [one, two] as const;
  };

  it("writes every version into the local store with ids, fingerprints and createdAt kept", async () => {
    const f = await fixture();
    const [one, two] = seedServer(f);
    f.server.pageSize = 1;
    const r = await f.remote("pull", "support", "--store", f.storePath, "--json");
    expect(r.code).toBe(0);
    const stored = await new FilePromptRegistry(f.storePath).listVersions({ promptId: "support" });
    expect(stored.map(promptVersionToJson)).toEqual([promptVersionToJson(one), promptVersionToJson(two)]);
    const file = JSON.parse(await readFile(f.storePath, "utf8")) as { version: number; versions: unknown[] };
    expect(file.version).toBe(1);
    expect(file.versions).toEqual([promptVersionToJson(one), promptVersionToJson(two)]);
    expect(f.server.writes()).toEqual([]);
    expect(f.server.seen.length).toBeGreaterThan(1);
  });

  it("pulls only the tagged version with --tag and only the named one with --version", async () => {
    const f = await fixture();
    const [one, two] = seedServer(f);
    expect((await f.remote("pull", "support", "--tag", "release", "--store", f.storePath)).code).toBe(0);
    expect((await new FilePromptRegistry(f.storePath).listVersions()).map((v) => v.id)).toEqual([one.id]);
    expect((await f.remote("pull", "support", "--version", two.id, "--store", f.storePath)).code).toBe(0);
    expect((await new FilePromptRegistry(f.storePath).listVersions()).map((v) => v.id)).toEqual([one.id, two.id]);
    expect(f.server.seen.map((entry) => entry.path)).toEqual(expect.arrayContaining([
      "/studio/v1/prompts/support/tags/release", `/studio/v1/prompts/support/versions/${two.id}`
    ]));
  });

  it("is create-only: a second pull leaves the store unchanged and reports the versions as already local", async () => {
    const f = await fixture();
    seedServer(f);
    await f.remote("pull", "support", "--store", f.storePath);
    const before = await readFile(f.storePath, "utf8");
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    expect(r.text).toContain("already local");
    expect(await readFile(f.storePath, "utf8")).toBe(before);
  });

  it("keeps local versions that the server does not have", async () => {
    const f = await fixture();
    seedServer(f);
    await f.local("billing", ["Bill {{a}}"]);
    await f.remote("pull", "support", "--store", f.storePath);
    const ids = (await new FilePromptRegistry(f.storePath).listVersions()).map((version) => version.promptId);
    expect(ids.sort()).toEqual(["billing", "support", "support"]);
  });

  it("refuses a version whose number is held locally by different content, names it, and writes nothing", async () => {
    const f = await fixture();
    seedServer(f);
    await f.local("support", ["Different one {{a}}"]);
    const before = await readFile(f.storePath, "utf8");
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/version 1/);
    expect(r.err).toContain("support");
    expect(await readFile(f.storePath, "utf8")).toBe(before);
  });

  it("refuses a version whose id matches a local entry with a different fingerprint, names it, and writes nothing", async () => {
    const f = await fixture();
    const [one, two] = seedServer(f);
    // A local store entry that holds the server's id with another fingerprint (a corrupted or edited store).
    await writeFile(f.storePath, `${JSON.stringify({ version: 1, versions: [{ ...promptVersionToJson(one), fingerprint: "0".repeat(one.fingerprint.length) }] }, null, 2)}\n`);
    f.server.load("support", [one, two]);
    const before = await readFile(f.storePath, "utf8");
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain(one.id);
    expect(await readFile(f.storePath, "utf8")).toBe(before);
  });

  it("refuses an answer whose fingerprint or id does not match its content, and writes nothing", async () => {
    const f = await fixture();
    const [one, two] = seedServer(f);
    f.server.load("support", [one, { ...two, template: "Edited after the fact {{a}}" }]);
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    await expect(readFile(f.storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a version that belongs to another prompt id", async () => {
    const f = await fixture();
    const other = createPromptVersion({ promptId: "billing", name: "Bill", template: "Bill {{a}}" }, undefined, { createdAt: CLOCK });
    f.server.load("support", [other]);
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    await expect(readFile(f.storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes a version once when the server repeats it, and refuses two different versions with one number", async () => {
    const f = await fixture();
    const [one, two] = seedServer(f);
    f.server.load("support", [one, one, two]);
    const repeated = await f.remote("pull", "support", "--store", f.storePath);
    expect(repeated.code).toBe(0);
    expect((await new FilePromptRegistry(f.storePath).listVersions()).map((version) => version.id)).toEqual([one.id, two.id]);
    const other = await fixture();
    const [first, second] = seedServer(other);
    const rival = createPromptVersion({ promptId: "support", name: "Triage", template: "Rival one {{a}}" }, undefined, { createdAt: CLOCK });
    other.server.load("support", [first, rival, second]);
    const clash = await other.remote("pull", "support", "--store", other.storePath);
    expect(clash.code).toBe(1);
    await expect(readFile(other.storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stores the normalized variables, not extra keys the server added to them", async () => {
    const f = await fixture();
    const [one] = seedServer(f);
    const padded = { ...promptVersionToJson(one), variables: one.variables.map((variable) => ({ ...variable, serverNote: "extra" })) };
    const original = f.server.handle.bind(f.server);
    f.server.handle = (req, res, entry) => entry.method === "GET" && entry.path.includes("/versions")
      ? reply(res, 200, { protocol: PROTOCOL, items: [padded], nextCursor: null }) : original(req, res, entry);
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    const file = JSON.parse(await readFile(f.storePath, "utf8")) as { versions: Array<Record<string, unknown>> };
    expect(JSON.stringify(file)).not.toContain("serverNote");
    expect(file.versions[0]).toEqual(promptVersionToJson(one));
  });

  it("answers a missing prompt, tag or version in words, with exit 1", async () => {
    const f = await fixture();
    seedServer(f);
    const prompt = await f.remote("pull", "nothing", "--store", f.storePath);
    expect(prompt.code).toBe(1);
    expect(prompt.err).toContain("No prompt nothing on the server.");
    // The server answers a missing tag as version_not_found ("No version matches this tag.").
    const tag = await f.remote("pull", "support", "--tag", "nope", "--store", f.storePath);
    expect(tag.code).toBe(1);
    expect(tag.err).toContain("No tag nope on prompt support.");
    const version = await f.remote("pull", "support", "--version", "promptv_missing", "--store", f.storePath);
    expect(version.code).toBe(1);
    expect(version.err).toContain("No version promptv_missing of prompt support on the server.");
  });

  it("stores a pulled version's name trimmed, as core's createPromptVersion normalizes it", async () => {
    const f = await fixture();
    const [one] = seedServer(f);
    const padded = { ...promptVersionToJson(one), name: `  ${one.name}  ` };
    const original = f.server.handle.bind(f.server);
    f.server.handle = (req, res, entry) => entry.method === "GET" && entry.path.includes("/versions")
      ? reply(res, 200, { protocol: PROTOCOL, items: [padded], nextCursor: null }) : original(req, res, entry);
    const r = await f.remote("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    const file = JSON.parse(await readFile(f.storePath, "utf8")) as { versions: Array<Record<string, unknown>> };
    expect(file.versions[0]!.name).toBe("Triage");
    expect(file.versions[0]).toEqual(promptVersionToJson(one));
  });

  it("may use the active profile's connection to read", async () => {
    const f = await fixture();
    seedServer(f);
    await f.profile();
    const r = await f.run("pull", "support", "--store", f.storePath);
    expect(r.code).toBe(0);
    expect(f.server.seen.length).toBeGreaterThan(0);
  });
});

describe("omega prompt list, get and diff with --server", () => {
  const seedServer = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const one = createPromptVersion({ promptId: "support", name: "Triage", template: "One {{a}}" }, undefined, { createdAt: "2026-01-01T00:00:00.000Z" });
    const two = createPromptVersion({ promptId: "support", name: "Triage", template: "Two {{a}}", model: "echo" }, one, { createdAt: "2026-01-02T00:00:00.000Z" });
    f.server.load("support", [one, two]);
    f.server.tags.set("support", new Map([["release", one.id]]));
    return [one, two] as const;
  };

  it("lists the server's prompts", async () => {
    const f = await fixture();
    const [, two] = await seedServer(f);
    const r = await f.remote("list");
    expect(r.code).toBe(0);
    expect(f.server.seen[0]).toMatchObject({ method: "GET" });
    expect(f.server.seen[0]!.path).toMatch(/^\/studio\/v1\/prompts(\?|$)/);
    expect(r.text).toContain("support");
    expect(r.text).toContain(two.id);
    const json = JSON.parse((await f.remote("list", "--json")).text) as { items: Array<{ promptId: string }>; nextCursor: unknown };
    expect(json.items.map((item) => item.promptId)).toEqual(["support"]);
    expect(json.nextCursor).toBeNull();
  });

  it("lists one prompt's versions newest first with --prompt-id, and one tag", async () => {
    const f = await fixture();
    const [one, two] = await seedServer(f);
    const r = await f.remote("list", "--prompt-id", "support", "--json");
    const body = JSON.parse(r.text) as { items: Array<{ id: string }> };
    expect(body.items.map((item) => item.id)).toEqual([two.id, one.id]);
    const tagged = JSON.parse((await f.remote("list", "--prompt-id", "support", "--tag", "release", "--json")).text) as { items: Array<{ id: string }> };
    expect(tagged.items.map((item) => item.id)).toEqual([one.id]);
  });

  it("gets a version, or latest, through the promptId route", async () => {
    const f = await fixture();
    const [one, two] = await seedServer(f);
    const latest = await f.remote("get", "latest", "--prompt-id", "support", "--json");
    expect(JSON.parse(latest.text)).toMatchObject({ version: { id: two.id, template: "Two {{a}}" } });
    const named = await f.remote("get", one.id, "--prompt-id", "support");
    expect(named.code).toBe(0);
    expect(named.text).toContain("One {{a}}");
    expect(f.server.seen.map((entry) => entry.path)).toEqual([
      "/studio/v1/prompts/support/versions/latest", `/studio/v1/prompts/support/versions/${one.id}`
    ]);
  });

  it("diffs two server versions", async () => {
    const f = await fixture();
    const [one, two] = await seedServer(f);
    const r = await f.remote("diff", "--prompt-id", "support", "--from", one.id, "--to", two.id, "--json");
    expect(r.code).toBe(0);
    const body = JSON.parse(r.text) as { diff: { changed: boolean; from: string; to: string; changes: unknown[] } };
    expect(body.diff).toMatchObject({ changed: true, from: one.id, to: two.id });
    expect(body.diff.changes.length).toBeGreaterThan(0);
  });

  it("needs --prompt-id for a remote get or diff, because version ids repeat across scopes", async () => {
    const f = await fixture();
    const [one, two] = await seedServer(f);
    usage(await f.remote("get", one.id), /--prompt-id/);
    usage(await f.remote("diff", "--from", one.id, "--to", two.id), /--prompt-id/);
    expect(f.server.seen).toEqual([]);
  });

  it("keeps the local commands local without a server connection", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    const r = await f.run("list", "--store", f.storePath, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.text)).toMatchObject({ store: f.storePath, count: 1 });
    expect(f.server.seen).toEqual([]);
  });

  it("keeps plain list local when only the environment pair or a profile names a server", async () => {
    const f = await fixture();
    await seedServer(f);
    // Without --store the local command reads the working directory's store; only the absence of requests is checked.
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    await f.run("list", "--json").catch(() => undefined);
    vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    await f.profile();
    await f.run("list", "--json").catch(() => undefined);
    expect(f.server.seen).toEqual([]);
  });

  it("refuses a prompt id over the server's 200 characters with exit 2 before any request", async () => {
    const f = await fixture();
    usage(await f.remote("list", "--prompt-id", "p".repeat(201)), /prompt id/);
    usage(await f.remote("pull", "p".repeat(201), "--store", f.storePath), /prompt id/);
    expect(f.server.seen).toEqual([]);
  });

  it("refuses --store together with --server", async () => {
    const f = await fixture();
    usage(await f.remote("list", "--store", f.storePath), /--store/);
    expect(f.server.seen).toEqual([]);
  });

  it("refuses an answer from another protocol with one line and exit 1", async () => {
    const f = await fixture();
    await seedServer(f);
    f.server.protocol = "studio-prompt/2";
    for (const args of [["list"], ["get", "latest", "--prompt-id", "support"]]) {
      const r = await f.remote(...args);
      expect(r.code).toBe(1);
      expect(r.text).toBe("");
      expect(r.err.trim().split("\n")).toHaveLength(1);
      expect(r.err).toContain(PROTOCOL);
    }
  });

  it("refuses an answer from another protocol on push, naming the outcome as unknown after a write", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    f.server.protocol = "studio-prompt/2";
    const r = await f.remote("push", "--prompt-id", "support", "--store", f.storePath);
    expect(r.code).toBe(1);
    expect(r.err).toContain(PROTOCOL);
  });

  it("never prints the bearer, even when the server echoes it in a prompt", async () => {
    const f = await fixture();
    const echoed = createPromptVersion({ promptId: "support", name: `Name ${TOKEN}`, template: `Echo ${TOKEN} {{a}}` }, undefined, { createdAt: CLOCK });
    f.server.load("support", [echoed]);
    for (const args of [["list"], ["list", "--json"], ["list", "--prompt-id", "support"], ["get", "latest", "--prompt-id", "support"], ["get", "latest", "--prompt-id", "support", "--json"]]) {
      const r = await f.remote(...args);
      expect(r.text).not.toContain(TOKEN);
      expect(r.err).not.toContain(TOKEN);
    }
    const pulled = await f.remote("pull", "support", "--store", f.storePath);
    expect(pulled.text + pulled.err).not.toContain(TOKEN);
  });

  it("never prints the bearer in an error", async () => {
    const f = await fixture();
    f.server.handle = (_req, res) => reply(res, 500, refusal("server_error", `failed for ${TOKEN}`));
    const r = await f.remote("list");
    expect(r.code).toBe(1);
    expect(r.text + r.err).not.toContain(TOKEN);
  });
});

describe("omega prompt push and pull usage errors", () => {
  it.each([
    ["push with a stray positional", ["push", "support"]],
    ["push with an unknown option", ["push", "--nope", "x"]],
    ["push with a repeated option", ["push", "--tag", "a", "--tag", "b"]],
    ["push with --prompt-id and no value", ["push", "--prompt-id"]],
    ["push with --timeout 0", ["push", "--timeout", "0"]],
    ["push with --timeout over 3600", ["push", "--timeout", "3601"]],
    ["pull without a prompt id", ["pull"]],
    ["pull with two prompt ids", ["pull", "a", "b"]],
    ["pull with --tag and --version", ["pull", "support", "--tag", "release", "--version", "promptv_x"]],
    ["pull with a malformed --tag", ["pull", "support", "--tag", "No Good"]],
    ["pull with --dry-run", ["pull", "support", "--dry-run"]],
    ["pull with --prompt-id", ["pull", "support", "--prompt-id", "other"]]
  ])("%s exits 2 with one error line and no request", async (_name, args) => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    usage(await f.remote(...args, "--store", f.storePath));
    expect(f.server.seen).toEqual([]);
  });

  it("push and pull without a connection exit 2 and say which pair to supply", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    usage(await f.run("push", "--store", f.storePath), /--server and --token-file/);
    usage(await f.run("pull", "support", "--store", f.storePath), /--server and --token-file/);
    expect(f.server.seen).toEqual([]);
  });

  it("refuses an unreadable or malformed token file before any request", async () => {
    const f = await fixture();
    await f.local("support", ["One {{a}}"]);
    await writeFile(f.tokenFile, "short", { mode: 0o600 });
    usage(await f.remote("push", "--store", f.storePath), /[Tt]oken/);
    expect(f.server.seen).toEqual([]);
  });

  it("has an option-source row for the prompt family's --timeout", async () => {
    const { OPTION_SOURCES } = await import("./help-option-sources-data.js");
    expect(OPTION_SOURCES.some((row) => row.options.includes("--timeout") && (row.families ?? []).includes("prompt"))).toBe(true);
  });
});
