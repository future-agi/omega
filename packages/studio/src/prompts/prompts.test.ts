// Studio prompt routes (studio-prompt/1): an append-only version history per prompt id, tag pointers, optimistic pushes and
// the limits and secret check every push passes. Driven over HTTP against a real server and SQLite store.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPromptVersion, promptVersionToJson, type PromptVersion } from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const PROTOCOL = "studio-prompt/1";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface Reply { readonly status: number; readonly text: string; readonly headers: Headers; json(): any }

async function start(options: { serve?: boolean; secrets?: readonly string[] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-prompts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    project: options.secrets === undefined ? project : { ...project, secretValues: options.secrets }, devStore: store,
    ...(options.serve === true ? { identity: { mode: "serve" as const, authHandlers: true } } : {})
  });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    }));
    const text = await response.text();
    return { status: response.status, text, headers: response.headers, json: () => JSON.parse(text) };
  };
  const push = (promptId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    call("POST", `/studio/v1/prompts/${encodeURIComponent(promptId)}/versions`, { name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], ...body }, headers);
  return { call, push, store, server };
}

const alice = { "x-omega-actor": "user:alice" };
const refused = (reply: Reply, status: number, code: string) => {
  expect([reply.status, reply.json().error?.code]).toEqual([status, code]);
};

describe("prompt versions: push, read, list", () => {
  it("creates the prompt with its first version, assigns id, version, fingerprint, author and time, and reads it back", async () => {
    const f = await start({ serve: true });
    const pushed = await f.push("greeting", { variables: [{ name: "who" }] }, alice);
    expect(pushed.status).toBe(201);
    const body = pushed.json();
    expect(body).toMatchObject({ protocol: PROTOCOL, created: true });
    expect(body.version).toMatchObject({ promptId: "greeting", version: 1, name: "Greeting", role: "system", template: "Hello {{who}}", authorId: "user:alice" });
    expect(body.version.id).toMatch(/^promptv_/);
    expect(body.version.fingerprint).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(body.version.createdAt))).toBe(false);
    expect(body.version.previousVersionId).toBeUndefined();
    const latest = await f.call("GET", "/studio/v1/prompts/greeting/versions/latest");
    expect(latest.json()).toEqual({ protocol: PROTOCOL, version: body.version });
    const byId = await f.call("GET", `/studio/v1/prompts/greeting/versions/${body.version.id}`);
    expect(byId.json()).toEqual({ protocol: PROTOCOL, version: body.version });
  });

  it("is byte faithful: a version built locally with createPromptVersion pushes to the same fingerprint and shape", async () => {
    const f = await start();
    const local = createPromptVersion({ promptId: "faithful", name: "Faithful", role: "user", template: "Say {{x}} to {{y}}", variables: [{ name: "x" }, { name: "y", type: "json", required: false, defaultValue: [1] }], tags: ["b", "a"], metadata: { team: "core" }, model: "openai:gpt-4o-mini", label: "r1" });
    const pushed = (await f.push("faithful", { name: "Faithful", role: "user", template: "Say {{x}} to {{y}}", model: "openai:gpt-4o-mini", label: "r1", tags: ["b", "a"], metadata: { team: "core" }, variables: [{ name: "x" }, { name: "y", type: "json", required: false, defaultValue: [1] }] })).json().version;
    expect(pushed.fingerprint).toBe(local.fingerprint);
    expect(pushed.id).toBe(local.id);
    const { createdAt: _a, authorId: _b, ...served } = pushed;
    const { createdAt: _c, authorId: _d, ...built } = promptVersionToJson(local) as Record<string, unknown>;
    expect(served).toEqual(built);
  });

  it("chains versions with previousVersionId, answers 409 version_conflict with latestVersionId, and writes nothing on a conflict", async () => {
    const f = await start();
    const v1 = (await f.push("p", {})).json().version;
    const v2 = await f.push("p", { template: "Hi {{who}}", previousVersionId: v1.id });
    expect(v2.status).toBe(201);
    expect(v2.json().version).toMatchObject({ version: 2, previousVersionId: v1.id });
    const stale = await f.push("p", { template: "Yo {{who}}", previousVersionId: v1.id });
    refused(stale, 409, "version_conflict");
    expect(stale.json().error.details).toMatchObject({ latestVersionId: v2.json().version.id });
    const missing = await f.push("p", { template: "Yo {{who}}" });
    refused(missing, 409, "version_conflict");
    const listed = (await f.call("GET", "/studio/v1/prompts/p/versions")).json();
    expect(listed.items.map((item: PromptVersion) => item.version)).toEqual([2, 1]);
  });

  it("requires a null or absent previousVersionId for the first version, and refuses a previousVersionId on a new prompt", async () => {
    const f = await start();
    expect((await f.push("fresh", { previousVersionId: null })).status).toBe(201);
    refused(await f.push("other", { previousVersionId: "promptv_nope" }), 409, "version_conflict");
  });

  it("answers 200 created:false with the existing version and writes nothing when the fingerprint matches the latest", async () => {
    const f = await start();
    const first = (await f.push("same", {})).json().version;
    const again = await f.push("same", { previousVersionId: first.id });
    expect(again.status).toBe(200);
    expect(again.json()).toEqual({ protocol: PROTOCOL, created: false, version: first });
    expect((await f.call("GET", "/studio/v1/prompts/same/versions")).json().items).toHaveLength(1);
    const receipts = (await f.call("GET", "/studio/v1/receipts")).text;
    expect(receipts.split('"operationId":"createPromptVersion"').length - 1).toBe(1);
  });

  it("lists versions newest first with a cursor, and lists prompts with their latest version, tag pointers and the tag filter", async () => {
    const f = await start();
    const a1 = (await f.push("a", { name: "Alpha" })).json().version;
    const a2 = (await f.push("a", { name: "Alpha", template: "v2 {{who}}", previousVersionId: a1.id })).json().version;
    const b1 = (await f.push("b", { name: "Beta" })).json().version;
    expect((await f.call("PUT", "/studio/v1/prompts/a/tags/prod", { versionId: a1.id })).status).toBe(200);
    const page1 = (await f.call("GET", "/studio/v1/prompts/a/versions?limit=1")).json();
    expect(page1.items.map((item: PromptVersion) => item.id)).toEqual([a2.id]);
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = (await f.call("GET", `/studio/v1/prompts/a/versions?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json();
    expect(page2.items.map((item: PromptVersion) => item.id)).toEqual([a1.id]);
    expect(page2.nextCursor).toBeNull();
    const prompts = (await f.call("GET", "/studio/v1/prompts")).json();
    expect(prompts.protocol).toBe(PROTOCOL);
    const byId = Object.fromEntries(prompts.items.map((item: { promptId: string }) => [item.promptId, item]));
    expect(byId.a).toMatchObject({ promptId: "a", name: "Alpha", latestVersion: 2, latestVersionId: a2.id, tags: { prod: a1.id } });
    expect(byId.b).toMatchObject({ latestVersion: 1, latestVersionId: b1.id, tags: {} });
    expect((await f.call("GET", "/studio/v1/prompts?tag=prod")).json().items.map((item: { promptId: string }) => item.promptId)).toEqual(["a"]);
  });

  it("answers 404 prompt_not_found and version_not_found on the read routes", async () => {
    const f = await start();
    const v = (await f.push("known", {})).json().version;
    refused(await f.call("GET", "/studio/v1/prompts/unknown/versions"), 404, "prompt_not_found");
    refused(await f.call("GET", "/studio/v1/prompts/unknown/versions/latest"), 404, "prompt_not_found");
    refused(await f.call("GET", "/studio/v1/prompts/unknown/tags/prod"), 404, "prompt_not_found");
    refused(await f.call("GET", "/studio/v1/prompts/known/versions/promptv_missing"), 404, "version_not_found");
    refused(await f.call("GET", "/studio/v1/prompts/known/tags/prod"), 404, "version_not_found");
    expect(v.id).toMatch(/^promptv_/);
  });

  it("has no route that deletes a version or a prompt", async () => {
    const f = await start();
    const v = (await f.push("keep", {})).json().version;
    for (const route of ["/studio/v1/prompts/keep", `/studio/v1/prompts/keep/versions/${v.id}`, "/studio/v1/prompts/keep/versions"]) {
      expect([404, 405]).toContain((await f.call("DELETE", route)).status);
    }
    expect((await f.call("GET", `/studio/v1/prompts/keep/versions/${v.id}`)).status).toBe(200);
  });
});

describe("prompt tags", () => {
  it("sets, reads, moves and deletes a tag pointer, and answers 404 version_not_found for an unknown version", async () => {
    const f = await start();
    const v1 = (await f.push("t", {})).json().version;
    const v2 = (await f.push("t", { template: "two {{who}}", previousVersionId: v1.id })).json().version;
    const set = await f.call("PUT", "/studio/v1/prompts/t/tags/prod", { versionId: v1.id });
    expect(set.status).toBe(200);
    expect((await f.call("GET", "/studio/v1/prompts/t/tags/prod")).json()).toEqual({ protocol: PROTOCOL, version: v1 });
    expect((await f.call("PUT", "/studio/v1/prompts/t/tags/prod", { versionId: v2.id })).status).toBe(200);
    expect((await f.call("GET", "/studio/v1/prompts/t/tags/prod")).json().version.id).toBe(v2.id);
    refused(await f.call("PUT", "/studio/v1/prompts/t/tags/prod", { versionId: "promptv_missing" }), 404, "version_not_found");
    refused(await f.call("PUT", "/studio/v1/prompts/nope/tags/prod", { versionId: v1.id }), 404, "prompt_not_found");
    expect((await f.call("DELETE", "/studio/v1/prompts/t/tags/prod")).status).toBe(200);
    refused(await f.call("GET", "/studio/v1/prompts/t/tags/prod"), 404, "version_not_found");
    // A version's own tags[] are immutable and separate from the pointers.
    const tagged = (await f.push("t", { template: "three {{who}}", tags: ["draft"], previousVersionId: v2.id })).json().version;
    expect(tagged.tags).toEqual(["draft"]);
    expect((await f.call("GET", "/studio/v1/prompts/t/tags/draft")).status).toBe(404);
  });

  it("refuses a tag outside ^[a-z0-9][a-z0-9._-]{0,63}$ with 422 naming the field", async () => {
    const f = await start();
    const v = (await f.push("t2", {})).json().version;
    for (const tag of ["Prod", "-x", "a b", "x".repeat(65)]) {
      const reply = await f.call("PUT", `/studio/v1/prompts/t2/tags/${encodeURIComponent(tag)}`, { versionId: v.id });
      expect(reply.status).toBe(422);
      expect(reply.json().error.message).toContain("tag");
    }
  });
});

describe("prompt limits, secrets and actors", () => {
  it("refuses a field outside its limit with 422 naming the field, and a body over the cap with 413", async () => {
    const f = await start();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["template", { template: "x".repeat(64 * 1024 + 1) }],
      ["variables", { template: "plain", variables: Array.from({ length: 101 }, (_, index) => ({ name: `v${index}` })) }],
      ["name", { name: "n".repeat(201) }]
    ];
    for (const [field, body] of cases) {
      const reply = await f.push("limits", body);
      expect([field, reply.status]).toEqual([field, 422]);
      expect(reply.json().error.message).toContain(field);
    }
    expect((await f.push("limits", { template: "ab ".repeat(21845) })).status).toBe(201);
    const longId = await f.push("p".repeat(201), {});
    expect(longId.status).toBe(422);
    expect(longId.json().error.message).toContain("promptId");
    const huge = await f.call("POST", "/studio/v1/prompts/big/versions", { name: "Big", role: "system", template: "y".repeat(300_000), variables: [] });
    refused(huge, 413, "body_too_large");
  }, 60_000);

  it("refuses a secret in the template, name, label, variable text or metadata with 422 secret_in_prompt, never echoing the value", async () => {
    const known = "synthetic-known-secret-value-1234567";
    const f = await start({ secrets: [known] });
    const pattern = "password = hunter2hunter2";
    const cases: Array<[string, Record<string, unknown>]> = [
      ["template", { template: `Use ${known} {{who}}` }],
      ["template", { template: `${pattern} {{who}}` }],
      ["name", { name: `Name ${known}` }],
      ["label", { label: `release ${known}` }],
      ["variables", { variables: [{ name: "who", description: `d ${known}` }] }],
      ["variables", { variables: [{ name: "who", defaultValue: `Bearer abcdefghijklmnop` }] }],
      ["metadata", { metadata: { note: known } }],
      ["metadata", { metadata: { nested: { note: pattern } } }]
    ];
    for (const [field, body] of cases) {
      const reply = await f.push("secrets", body);
      refused(reply, 422, "secret_in_prompt");
      expect(reply.json().error.message).toContain(field);
      expect(reply.text).not.toContain(known);
      expect(reply.text).not.toContain("hunter2");
      expect(reply.text).not.toContain("abcdefghijklmnop");
    }
    refused(await f.push("secrets", { metadata: { [known]: 1 } }), 422, "secret_in_prompt");
    refused(await f.push("secrets", { variables: [{ name: "who", defaultValue: { [pattern]: true } }] }), 422, "secret_in_prompt");
    refused(await f.call("GET", "/studio/v1/prompts/secrets/versions"), 404, "prompt_not_found");
  });

  it("refuses an unidentified write on omega serve with 403 actor_required and lets a read through", async () => {
    const f = await start({ serve: true });
    refused(await f.push("who", {}), 403, "actor_required");
    refused(await f.call("PUT", "/studio/v1/prompts/who/tags/prod", { versionId: "x" }, {}), 403, "actor_required");
    refused(await f.call("DELETE", "/studio/v1/prompts/who/tags/prod"), 403, "actor_required");
    expect((await f.call("GET", "/studio/v1/prompts")).status).toBe(200);
    expect((await f.push("who", {}, alice)).status).toBe(201);
  });

  it("replays a keyed push and a keyed tag move, receipts both, and runs only one of two concurrent pushes on the same previous version", async () => {
    const f = await start();
    const v1 = (await f.push("k", {})).json().version;
    const keyed = { "idempotency-key": "push-1" };
    const first = await f.push("k", { template: "two {{who}}", previousVersionId: v1.id }, keyed);
    const replay = await f.push("k", { template: "two {{who}}", previousVersionId: v1.id }, keyed);
    expect([first.status, replay.status]).toEqual([201, 201]);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.json()).toEqual(first.json());
    expect((await f.call("GET", "/studio/v1/prompts/k/versions")).json().items).toHaveLength(2);
    const moved = await f.call("PUT", "/studio/v1/prompts/k/tags/prod", { versionId: v1.id }, { "idempotency-key": "tag-1" });
    expect(moved.headers.get("studio-receipt-id")).toBeTruthy();
    expect((await f.call("PUT", "/studio/v1/prompts/k/tags/prod", { versionId: v1.id }, { "idempotency-key": "tag-1" })).headers.get("idempotent-replayed")).toBe("true");
    const receipts = (await f.call("GET", "/studio/v1/receipts")).text;
    expect(receipts).toContain('"operationId":"createPromptVersion"');
    expect(receipts).toContain('"operationId":"setPromptTag"');
    const latest = (await f.call("GET", "/studio/v1/prompts/k/versions/latest")).json().version;
    const racers = await Promise.all([
      f.push("k", { template: "left {{who}}", previousVersionId: latest.id }),
      f.push("k", { template: "right {{who}}", previousVersionId: latest.id })
    ]);
    expect(racers.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect((await f.call("GET", "/studio/v1/prompts/k/versions")).json().items).toHaveLength(3);
  });
});

describe("a prompt's tag pointers", () => {
  it("lists the tags sorted by name, each with its version and update time", async () => {
    const f = await start();
    const first = (await f.push("greeting", {})).json().version;
    const second = (await f.push("greeting", { template: "Hi {{who}}", previousVersionId: first.id })).json().version;
    await f.call("PUT", "/studio/v1/prompts/greeting/tags/stage", { versionId: first.id }, alice);
    await f.call("PUT", "/studio/v1/prompts/greeting/tags/prod", { versionId: second.id }, alice);
    const reply = await f.call("GET", "/studio/v1/prompts/greeting/tags");
    expect(reply.status).toBe(200);
    const body = reply.json();
    expect(body).toMatchObject({ protocol: PROTOCOL, promptId: "greeting" });
    expect(body.tags.map((item: any) => [item.tag, item.versionId])).toEqual([["prod", second.id], ["stage", first.id]]);
    for (const item of body.tags) expect(Number.isNaN(Date.parse(item.updatedAt))).toBe(false);
    expect(Object.keys(body.tags[0]).sort()).toEqual(["tag", "updatedAt", "versionId"]);
  });

  it("follows a moved tag and drops a deleted one", async () => {
    const f = await start();
    const first = (await f.push("greeting", {})).json().version;
    const second = (await f.push("greeting", { template: "Hi {{who}}", previousVersionId: first.id })).json().version;
    await f.call("PUT", "/studio/v1/prompts/greeting/tags/prod", { versionId: first.id }, alice);
    await f.call("PUT", "/studio/v1/prompts/greeting/tags/prod", { versionId: second.id }, alice);
    await f.call("PUT", "/studio/v1/prompts/greeting/tags/old", { versionId: first.id }, alice);
    await f.call("DELETE", "/studio/v1/prompts/greeting/tags/old", undefined, alice);
    expect((await f.call("GET", "/studio/v1/prompts/greeting/tags")).json().tags.map((item: any) => [item.tag, item.versionId])).toEqual([["prod", second.id]]);
  });

  it("answers an empty list for a prompt with no tags", async () => {
    const f = await start();
    await f.push("greeting", {});
    const reply = await f.call("GET", "/studio/v1/prompts/greeting/tags");
    expect([reply.status, reply.json()]).toEqual([200, { protocol: PROTOCOL, promptId: "greeting", tags: [] }]);
  });

  it("answers an unknown prompt with prompt_not_found, as the other prompt routes do", async () => {
    const f = await start();
    const reply = await f.call("GET", "/studio/v1/prompts/nothing/tags");
    refused(reply, 404, "prompt_not_found");
    const other = await f.call("GET", "/studio/v1/prompts/nothing/versions");
    expect(reply.json().error.message).toBe(other.json().error.message);
    refused(await f.call("GET", "/studio/v1/prompts/%20/tags"), 422, "invalid_prompt");
  });
});

