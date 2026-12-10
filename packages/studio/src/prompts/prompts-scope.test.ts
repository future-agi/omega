// Prompt scope under omega serve: a prompt is stamped by the write that creates it and stored under (stamp key, promptId),
// so two scopes can each own "greeting" and nothing says a prompt exists in another scope. Another scope's prompt and an
// unstamped one answer exactly as a missing prompt does.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const of = (owner: string) => ({ "x-omega-actor": `user:${owner}`, "x-omega-thread-stamp": JSON.stringify({ owner }), "x-omega-thread-scope": JSON.stringify({ owner }) });
const unscoped = { "x-omega-actor": "user:root" };

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-prompts-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, identity: { mode: "serve", authHandlers: true } });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = async (method: string, route: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }));
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const push = (promptId: string, headers: Record<string, string>, body: Record<string, unknown> = {}) =>
    call("POST", `/studio/v1/prompts/${promptId}/versions`, headers, { name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], ...body });
  return { call, push };
}

describe("prompts are stamped and scoped like presets, with per-scope ids", () => {
  it("lets two scopes each create the same prompt id with independent histories", async () => {
    const f = await start();
    const a1 = await f.push("greeting", of("alice"), { template: "alice one {{who}}" });
    const b1 = await f.push("greeting", of("bob"), { template: "bob one {{who}}" });
    expect([a1.status, b1.status]).toEqual([201, 201]);
    const a2 = await f.push("greeting", of("alice"), { template: "alice two {{who}}", previousVersionId: a1.json().version.id });
    expect(a2.status).toBe(201);
    expect(a2.json().version.version).toBe(2);
    const alice = (await f.call("GET", "/studio/v1/prompts/greeting/versions", of("alice"))).json().items;
    const bob = (await f.call("GET", "/studio/v1/prompts/greeting/versions", of("bob"))).json().items;
    expect(alice.map((item: { template: string }) => item.template)).toEqual(["alice two {{who}}", "alice one {{who}}"]);
    expect(bob.map((item: { template: string }) => item.template)).toEqual(["bob one {{who}}"]);
    for (const owner of ["alice", "bob"]) {
      const listed = (await f.call("GET", "/studio/v1/prompts", of(owner))).json().items;
      expect(listed.map((item: { promptId: string }) => item.promptId)).toEqual(["greeting"]);
    }
  });

  it("keeps version ids and tags per scope: the same content in two scopes yields the same id, resolved only within the caller's scope", async () => {
    const f = await start();
    const a = (await f.push("same", of("alice"))).json().version;
    const b = (await f.push("same", of("bob"))).json().version;
    expect(a.id).toBe(b.id);
    expect((await f.call("PUT", "/studio/v1/prompts/same/tags/prod", of("alice"), { versionId: a.id })).status).toBe(200);
    expect((await f.call("GET", "/studio/v1/prompts/same/tags/prod", of("alice"))).status).toBe(200);
    const bobTag = await f.call("GET", "/studio/v1/prompts/same/tags/prod", of("bob"));
    expect([bobTag.status, bobTag.json().error.code]).toEqual([404, "version_not_found"]);
    expect((await f.call("GET", "/studio/v1/prompts?tag=prod", of("bob"))).json().items).toEqual([]);
  });

  it("answers another scope's prompt, and an unstamped one, as a missing prompt on every read and tag route, byte for byte", async () => {
    const f = await start();
    const a = (await f.push("secret", of("alice"))).json().version;
    const legacy = (await f.push("legacy", unscoped)).json().version;
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/studio/v1/prompts/{id}/versions"], ["GET", "/studio/v1/prompts/{id}/versions/latest"], ["GET", "/studio/v1/prompts/{id}/versions/{v}"],
      ["GET", "/studio/v1/prompts/{id}/tags"], ["GET", "/studio/v1/prompts/{id}/tags/prod"], ["PUT", "/studio/v1/prompts/{id}/tags/prod", { versionId: "{v}" }], ["DELETE", "/studio/v1/prompts/{id}/tags/prod"]
    ];
    for (const [id, version] of [["secret", a.id], ["legacy", legacy.id]] as const) {
      for (const [method, route, body] of routes) {
        const fill = (text: string) => text.replace("{id}", id).replace("{v}", version);
        const real = await f.call(method, fill(route), of("bob"), body === undefined ? undefined : JSON.parse(fill(JSON.stringify(body))));
        const none = await f.call(method, fill(route).replace(id, "no-such-prompt"), of("bob"), body === undefined ? undefined : JSON.parse(fill(JSON.stringify(body))));
        expect([method, route, real.status, real.json().error.code]).toEqual([method, route, 404, "prompt_not_found"]);
        expect(real.text.replaceAll(id, "X")).toBe(none.text.replaceAll("no-such-prompt", "X"));
      }
    }
    expect((await f.call("GET", "/studio/v1/prompts/secret/versions", of("alice"))).status).toBe(200);
  });

  it("creates the caller's own prompt on an id held by another scope, with no 404 or 409, so nothing reveals the other prompt", async () => {
    const f = await start();
    const a = await f.push("taken", of("alice"), { template: "alice {{who}}" });
    const b = await f.push("taken", of("bob"), { template: "bob {{who}}", previousVersionId: null });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.json().version.version).toBe(1);
    // The create answer is the same shape whether or not the id exists in another scope.
    const fresh = await f.push("never-taken", of("bob"), { template: "bob {{who}}", previousVersionId: null });
    expect(Object.keys(fresh.json()).sort()).toEqual(Object.keys(b.json()).sort());
    // A stale previousVersionId from another scope's history is a plain conflict, not a hint.
    const stale = await f.push("taken", of("bob"), { template: "bob three {{who}}", previousVersionId: a.json().version.id });
    expect(stale.status).toBe(409);
    expect(stale.json().error.details.latestVersionId).toBe(b.json().version.id);
  });

  it("refuses a filtered create whose stamp does not satisfy its filter with 403 before anything is written", async () => {
    const f = await start();
    const forged = { "x-omega-actor": "user:mallory", "x-omega-thread-scope": JSON.stringify({ owner: "mallory" }), "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) };
    const refused = await f.push("forged", forged);
    expect(refused.status).toBe(403);
    expect((await f.call("GET", "/studio/v1/prompts", unscoped)).json().items).toEqual([]);
    const noStamp = await f.push("forged", { "x-omega-actor": "user:mallory", "x-omega-thread-scope": JSON.stringify({ owner: "mallory" }) });
    expect(noStamp.status).toBe(403);
  });

  it("shows an unscoped caller with handlers only the unstamped prompts, and a stamp only on the creating write", async () => {
    const f = await start();
    await f.push("mine", of("alice"));
    const base = (await f.push("shared", unscoped)).json().version;
    expect((await f.call("GET", "/studio/v1/prompts", unscoped)).json().items.map((item: { promptId: string }) => item.promptId)).toEqual(["shared"]);
    refusedRead(await f.call("GET", "/studio/v1/prompts/mine/versions", unscoped));
    // A later version by another caller of the same scope does not re-stamp the prompt.
    const next = await f.push("shared", unscoped, { template: "two {{who}}", previousVersionId: base.id });
    expect(next.status).toBe(201);
    expect((await f.call("GET", "/studio/v1/prompts/shared/versions", of("alice"))).status).toBe(404);
  });

  it("lists only the caller's own tag pointers for a prompt id two scopes share", async () => {
    const f = await start();
    const a = (await f.push("same", of("alice"), { template: "alice {{who}}" })).json().version;
    const b = (await f.push("same", of("bob"), { template: "bob {{who}}" })).json().version;
    await f.call("PUT", "/studio/v1/prompts/same/tags/prod", of("alice"), { versionId: a.id });
    await f.call("PUT", "/studio/v1/prompts/same/tags/beta", of("bob"), { versionId: b.id });
    const tags = async (who: string) => (await f.call("GET", "/studio/v1/prompts/same/tags", of(who))).json().tags.map((item: any) => [item.tag, item.versionId]);
    expect(await tags("alice")).toEqual([["prod", a.id]]);
    expect(await tags("bob")).toEqual([["beta", b.id]]);
    const carol = await f.call("GET", "/studio/v1/prompts/same/tags", of("carol"));
    expect([carol.status, carol.json().error.code]).toEqual([404, "prompt_not_found"]);
  });
});

function refusedRead(reply: { status: number; json(): any }) { expect([reply.status, reply.json().error.code]).toEqual([404, "prompt_not_found"]); }
