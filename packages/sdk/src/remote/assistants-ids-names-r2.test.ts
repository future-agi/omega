// The plain preset bodies the server takes are sent as they are: a create with the server's own id and
// ifExists (not mistaken for LangGraph's keyword form), and a next version that renames, describes, clears the
// description (null), moves or sets context without a config. A fake fetch records each request.
import { describe, expect, it } from "vitest";
import { connect } from "./index.js";
import type { RemoteAssistant, RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const CREATE = `${BASE}/studio/v1/entries/support/presets`;
const VERSIONS = `${BASE}/studio/v1/presets/pro-support/versions`;
const ASSISTANT = {
  id: "pro-support", entryId: "support", name: "Pro", description: null, activeVersion: 1, latestVersion: 1, default: false,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  versions: [{ version: 1, config: {}, createdAt: "2026-11-01T00:00:00.000Z", note: null, name: "Pro", description: null, entryId: "support" }]
} as RemoteAssistant;

function setup() {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(ASSISTANT), { status: 201, headers: { "content-type": "application/json" } });
  };
  return { calls, assistants: connect(BASE, { token: "tok_ids_names_r2_0123456789", fetch }).assistants };
}

describe("plain preset bodies with the new fields", () => {
  it("create sends a plain body with id and ifExists as it is", async () => {
    const { calls, assistants } = setup();
    const body = { id: "pro-support", ifExists: "do_nothing" as const, name: "Pro", config: { instructions: "Be brief." }, note: "first", default: true };
    await assistants.create("support", body);
    await assistants.create("support", { id: "pro-support", ifExists: "raise", name: "Pro", config: {} });
    expect(calls).toEqual([{ url: CREATE, body }, { url: CREATE, body: { id: "pro-support", ifExists: "raise", name: "Pro", config: {} } }]);
  });

  it("createVersion sends a version without config: a rename, a cleared description, a move, a context", async () => {
    const { calls, assistants } = setup();
    await assistants.createVersion("pro-support", { name: "Renamed" });
    await assistants.createVersion("pro-support", { description: null, note: "clear it" });
    await assistants.createVersion("pro-support", { entryId: "desk" });
    await assistants.createVersion("pro-support", { context: { tier: "pro" }, metadata: { team: "a" } });
    expect(calls.map((call) => [call.url, call.body])).toEqual([
      [VERSIONS, { name: "Renamed" }], [VERSIONS, { description: null, note: "clear it" }], [VERSIONS, { entryId: "desk" }],
      [VERSIONS, { context: { tier: "pro" }, metadata: { team: "a" } }]
    ]);
  });

  it("update sends a plain version that renames with a whole config and a note as it is", async () => {
    const { calls, assistants } = setup();
    await assistants.update("pro-support", { name: "Renamed", config: { instructions: "x" }, note: "n" });
    await assistants.update("pro-support", { entryId: "desk", description: null });
    await assistants.update("pro-support", { name: "Renamed", description: null });
    await assistants.update("pro-support", { metadata: { team: "a" }, description: null });
    expect(calls.map((call) => call.body)).toEqual([
      { name: "Renamed", config: { instructions: "x" }, note: "n" }, { entryId: "desk", description: null },
      { name: "Renamed", description: null }, { metadata: { team: "a" }, description: null }
    ]);
  });
});
