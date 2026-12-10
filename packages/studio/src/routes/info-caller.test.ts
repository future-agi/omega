// `GET /studio/v1/info` names the caller under omega serve from the front's verified actor (x-omega-actor) and verified user
// (x-omega-auth-user), per request; omega dev names none. Real Studio server over HTTP; the front's headers are set by hand.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_CALLER_ABILITIES, withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { callerDisplayName } from "../receipts/caller.js";
import { encodeServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(serve: boolean) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "info-caller-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ devStore: store, ...(serve ? { identity: { mode: "serve" as const, deployment: null, authHandlers: true } } : {}),
    project: { root: dir, name: "caller", source: "manifest", entries: [], secretValues: [] } });
  cleanups.push(() => server.close());
  return async (headers: Record<string, string> = {}): Promise<Record<string, unknown>> => {
    const response = await fetch(server.url + "/studio/v1/info", withStudioToken(server.token, { headers }));
    expect(response.status).toBe(200);
    return await response.json() as Record<string, unknown>;
  };
}
const userHeader = (identity: string, name?: string) => {
  const encoded = encodeServeAuthUser({ identity, permissions: [], ...(name === undefined ? {} : { display: { name } }) });
  if (!("value" in encoded)) throw new Error("test user refused");
  return encoded.value;
};

describe("the caller in the info answer", () => {
  it("names the signed-in user by the display name the front verified", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("ada", "Ada Lovelace") })).caller).toEqual({ name: "Ada Lovelace", kind: "user", id: "ada" });
  });
  it("falls back to the principal id when the file gives no display name", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("ada") })).caller).toEqual({ name: "ada", kind: "user", unnamed: true });
    expect((await info({ "x-omega-actor": "user:ada" })).caller).toEqual({ name: "ada", kind: "user", unnamed: true });
  });
  it("gives a named user's principal id, escaped and capped like the name, and leaves out an id that reads as an email address", async () => {
    const info = await fixture(true);
    // The front admits printable ids only; a long one is cut like a long name.
    const id = `u-${"7".repeat(100)}`;
    const caller = (await info({ "x-omega-actor": `user:${id}`, "x-omega-auth-user": userHeader(id, "Ada") })).caller as { id?: string };
    expect(caller.id).toBe(callerDisplayName(id));
    expect([...caller.id!].length).toBe(64);
    expect(caller.id!.endsWith("…")).toBe(true);
    expect((await info({ "x-omega-actor": "user:ada@example.com", "x-omega-auth-user": userHeader("ada@example.com", "Ada") })).caller).toEqual({ name: "Ada", kind: "user" });
  });
  it("ignores a display name that belongs to another identity than the actor", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("bob", "Bob") })).caller).toEqual({ name: "ada", kind: "user", unnamed: true });
  });
  it("names a key and the platform service by kind", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "token" })).caller).toMatchObject({ kind: "key" });
    expect((await info({ "x-omega-actor": "service" })).caller).toMatchObject({ kind: "service" });
    const sub = `dispatch.v1.${Buffer.from(JSON.stringify("nightly")).toString("base64url")}`;
    expect((await info({ "x-omega-actor": sub })).caller).toEqual({ name: "dispatch:nightly", kind: "key" });
  });
  it("answers null when the request carries no verified caller", async () => {
    const info = await fixture(true);
    expect((await info()).caller).toBeNull();
  });
  it("answers each request from its own actor", async () => {
    const info = await fixture(true);
    const [one, two] = [await info({ "x-omega-actor": "user:one" }), await info({ "x-omega-actor": "user:two" })];
    expect([one.caller, two.caller]).toEqual([{ name: "one", kind: "user", unnamed: true }, { name: "two", kind: "user", unnamed: true }]);
  });
  it("caps the name at 64 characters; the writer escapes control and bidi characters", async () => {
    const info = await fixture(true);
    const long = (await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("ada", "n".repeat(100)) })).caller as { name: string };
    expect([...long.name].length).toBeLessThanOrEqual(64);
    expect(long.name.startsWith("nnnn")).toBe(true);
    // The front refuses such a name before it reaches Studio; the writer still escapes one, as a second line.
    const bidi = callerDisplayName("Ada\u202Egnp.exe\u0007");
    expect(bidi).not.toMatch(/[\p{C}]/u);
    expect(bidi).toBe("Ada\\u202egnp.exe\\u0007");
    expect([...callerDisplayName("\u202E".repeat(30))].length).toBeLessThanOrEqual(64);
  });
  it("names no caller under omega dev, whatever header comes", async () => {
    const info = await fixture(false);
    const answer = await info({ "x-omega-actor": "user:ada" });
    expect(Object.hasOwn(answer, "caller")).toBe(false);
  });
});

describe("the caller's abilities in the info answer", () => {
  it("lists the abilities the front's decision allows, in vocabulary order, and ignores unknown ones", async () => {
    const info = await fixture(true);
    const caller = (await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("ada", "Ada"), "x-omega-caller-may": JSON.stringify(["prices:write", "run", "rm -rf"]) })).caller;
    expect(caller).toEqual({ name: "Ada", kind: "user", id: "ada", may: ["run", "prices:write"] });
  });
  it("says nothing about abilities without the header, and refuses a malformed one", async () => {
    const info = await fixture(true);
    for (const header of [undefined, "not json", "{}", "x".repeat(600)]) {
      expect((await info({ "x-omega-actor": "user:ada", "x-omega-auth-user": userHeader("ada", "Ada"), ...(header === undefined ? {} : { "x-omega-caller-may": header }) })).caller).toEqual({ name: "Ada", kind: "user", id: "ada" });
    }
  });
  it("an empty list is a caller who may do none of them", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "token", "x-omega-caller-may": "[]" })).caller).toEqual({ name: "Deployment token", kind: "key", may: [] });
  });
  it("reads the whole vocabulary when the front allows every ability", async () => {
    const info = await fixture(true);
    expect((await info({ "x-omega-actor": "token", "x-omega-caller-may": JSON.stringify(STUDIO_CALLER_ABILITIES) })).caller).toEqual({ name: "Deployment token", kind: "key", may: [...STUDIO_CALLER_ABILITIES] });
  });
});
