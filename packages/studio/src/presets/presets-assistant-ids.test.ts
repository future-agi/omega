// Presets as LangGraph assistants (rsi gap #7), over the real HTTP routes in one process on the Studio fixture
// project's `support` agent: a caller-chosen preset id (the thread id rule) with ifExists raise / do_nothing, a
// name that defaults to the entry id, the IMPLICIT assistant (a run naming a preset id that no preset has but that
// equals the entry id runs the entry as written), preset-level metadata merged into the run's metadata (the run's
// keys win) and tags. The only fake is the model: `support` uses a scripted function model that asserts the
// system prompt it is sent (source instructions or a `Persona: <Name>. …` preset) and answers as that persona.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, studioAuthorization, studioPresetRunOf, type StudioPreset } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_assistant_ids_token_00000000";
const ADA = "Persona: Ada. Answer briefly.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(location?: string) {
  const dir = location === undefined ? await mkdtemp(path.join(tmpdir(), "studio-presets-ids-")) : path.dirname(location);
  if (location === undefined) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = location ?? path.join(dir, "studio.sqlite");
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: file });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const create = async (body: unknown, entryId = "support") => {
    const response = await fetch(`${server.url}/studio/v1/entries/${encodeURIComponent(entryId)}/presets`, {
      method: "POST", headers: { authorization: studioAuthorization(TOKEN), "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, location: response.headers.get("location"), body: await response.json() as Record<string, unknown> };
  };
  return { server, store, location: file, create, api: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("Presets as assistants: chosen ids, ifExists, the implicit assistant, metadata and tags", { timeout: 30_000 }, () => {
  it("a caller-chosen id is the preset's id (201 with its location); a duplicate is 409; ifExists do_nothing returns the existing one with 200", async () => {
    const { create, api } = await serve();
    const made = await create({ id: "support-ada", name: "Ada", config: { instructions: ADA } });
    expect([made.status, made.body.id, made.body.name, made.location]).toEqual([201, "support-ada", "Ada", "/studio/v1/presets/support-ada"]);
    expect((await api.preset("support-ada")).versions.map((version) => version.config)).toEqual([{ instructions: ADA }]);
    const again = await create({ id: "support-ada", name: "Other", config: {} });
    expect([again.status, (again.body.error as { code?: string }).code, (again.body.error as { details?: unknown }).details])
      .toEqual([409, "preset_exists", { field: "id" }]);
    const raised = await create({ id: "support-ada", ifExists: "raise", name: "Other", config: {} });
    expect(raised.status).toBe(409);
    const kept = await create({ id: "support-ada", ifExists: "do_nothing", name: "Other", config: { instructions: "Persona: Bo. Answer warmly." } });
    expect(kept.status).toBe(200);
    expect(kept.body).toEqual(await api.preset("support-ada"));
    expect([kept.body.name, kept.body.latestVersion]).toEqual(["Ada", 1]);
    // The preset is the one the run uses, by its chosen id.
    expect((await api.run({ entry: "support", input: "hi", preset: { id: "support-ada" } })).output).toBe("Ada: Reply 1 to: hi");
    // A server-made id still works without `id`.
    const server = await create({ name: "Server", config: {} });
    expect([server.status, String(server.body.id).startsWith("preset")]).toEqual([201, true]);
  });

  it("ifExists do_nothing returns the held preset before validating the new config; a new id still validates", async () => {
    const { create, api } = await serve();
    expect((await create({ id: "retry-ada", name: "Ada", config: { instructions: ADA } })).status).toBe(201);
    // The retry's config would be refused for a new preset (a node the entry does not have), yet the held preset answers 200 unchanged.
    const bad = { nodes: { missing_node: { instructions: "x" } } };
    const kept = await create({ id: "retry-ada", ifExists: "do_nothing", name: "Other", config: bad });
    expect(kept.status).toBe(200);
    expect(kept.body).toEqual(await api.preset("retry-ada"));
    // Without do_nothing, and for a new id, the config is still validated.
    expect((await create({ id: "retry-ada", config: bad })).status).toBeGreaterThanOrEqual(400);
    const fresh = await create({ id: "retry-new", ifExists: "do_nothing", config: bad });
    expect(fresh.status).toBeGreaterThanOrEqual(400);
    expect(fresh.status).not.toBe(409);
  });

  it("an id another entry's preset holds is 409 even with do_nothing", async () => {
    const { create } = await serve();
    expect((await create({ id: "shared-id", config: {} })).status).toBe(201);
    const other = await create({ id: "shared-id", ifExists: "do_nothing", config: {} }, "router");
    expect(other.status).toBe(409);
  });

  it("invalid ids and ifExists values are 400 with details.field", async () => {
    const { create } = await serve();
    for (const id of ["", "-lead", ".lead", "a/b", "a b", "x".repeat(129), 7, null]) {
      const bad = await create({ id, name: "Bad", config: {} });
      expect([bad.status, (bad.body.error as { details?: { field?: string } }).details?.field], JSON.stringify(id)).toEqual([400, "id"]);
    }
    const noId = await create({ ifExists: "do_nothing", name: "Bad", config: {} });
    expect([noId.status, (noId.body.error as { details?: { field?: string } }).details?.field]).toEqual([400, "ifExists"]);
    const odd = await create({ id: "ok-id", ifExists: "update", name: "Bad", config: {} });
    expect([odd.status, (odd.body.error as { details?: { field?: string } }).details?.field]).toEqual([400, "ifExists"]);
  });

  it("name defaults to the entry id when omitted", async () => {
    const { create, api } = await serve();
    const made = await create({ config: {} });
    expect([made.status, made.body.name]).toEqual([201, "support"]);
    const empty = await refusal(api.createPreset("support", { name: "  ", config: {} }));
    expect([empty.status, empty.details?.field]).toEqual([400, "name"]);
  });

  it("a run naming the entry id as its preset runs the entry's implicit assistant (as written), even over a default preset", async () => {
    const { api, store } = await serve();
    await api.createPreset("support", { name: "Ada", config: { instructions: ADA }, default: true });
    expect((await api.run({ entry: "support", input: "hi" })).output).toBe("Ada: Reply 1 to: hi");
    const implicit = await api.run({ entry: "support", input: "hi", preset: { id: "support" } });
    expect(implicit.output).toBe("Reply 1 to: hi");
    expect(implicit.preset).toBeUndefined();
    expect(studioPresetRunOf((await store.runs.get(implicit.id))!.input.metadata)).toBeUndefined();
    const thread = await api.createThread({ entryId: "support" });
    expect((await api.runOnThread(thread.id, { input: "there", preset: { id: "support" } })).output).toBe("Reply 1 to: there");
    // Any other unknown id is still 404, and so is the entry id with a pinned version.
    expect((await refusal(api.run({ entry: "support", input: "x", preset: { id: "no-such-preset" } }))).status).toBe(404);
    expect((await refusal(api.run({ entry: "support", input: "x", preset: { id: "support", version: 2 } }))).status).toBe(404);
    // Another entry's id is not this entry's implicit assistant.
    expect((await refusal(api.run({ entry: "support", input: "x", preset: { id: "router" } }))).status).toBe(404);
  });

  it("a chosen preset id can never equal an entry id: 409 on the same entry and on another, and the implicit assistant is untouched", async () => {
    const { api, create } = await serve();
    const own = await create({ id: "support", name: "Ada", config: { instructions: ADA } });
    expect([own.status, (own.body.error as { code?: string }).code]).toEqual([409, "preset_exists"]);
    // Another entry's id is refused too (it would break that entry's implicit assistant for every caller).
    const cross = await create({ id: "support", name: "Ada", config: {} }, "router");
    expect([cross.status, (cross.body.error as { code?: string }).code]).toEqual([409, "preset_exists"]);
    const same = await create({ id: "router", ifExists: "do_nothing", name: "Ada", config: {} });
    expect(same.status).toBe(409);
    expect((await api.run({ entry: "support", input: "hi", preset: { id: "support" } })).output).toBe("Reply 1 to: hi");
  });

  it("a preset already stored under an entry id (made before this rule) never shadows the implicit assistant", async () => {
    const { api, store } = await serve();
    store.presets.createIfAbsent({ id: "support", entryId: "router", name: "Old", description: null, config: {}, note: null, makeDefault: false, at: new Date().toISOString() });
    expect((await api.run({ entry: "support", input: "hi", preset: { id: "support" } })).output).toBe("Reply 1 to: hi");
  });

  it("preset metadata and tags round-trip, survive a restart and the metadata is merged into the run's (the run's keys win)", async () => {
    const first = await serve();
    const made = await first.create({ id: "tagged", name: "Ada", config: { instructions: ADA }, metadata: { team: "care", channel: "preset" }, tags: ["prod", "care"] });
    expect(made.status).toBe(201);
    expect([made.body.metadata, made.body.tags]).toEqual([{ team: "care", channel: "preset" }, ["prod", "care"]]);
    const run = await first.api.run({ entry: "support", input: "hi", preset: { id: "tagged" }, metadata: { channel: "run", extra: 1 } });
    expect(run.output).toBe("Ada: Reply 1 to: hi");
    const recorded = (await first.store.runs.get(run.id))!.input.metadata!;
    expect(recorded).toMatchObject({ team: "care", channel: "run", extra: 1 });
    expect(studioPresetRunOf(recorded)).toMatchObject({ id: "tagged", version: 1 });
    await first.server.close();
    first.store.close();
    const second = await serve(first.location);
    const after: StudioPreset = await second.api.preset("tagged");
    expect([after.metadata, after.tags]).toEqual([{ team: "care", channel: "preset" }, ["prod", "care"]]);
    // A new version keeps the preset's metadata and tags.
    const next = await second.api.createPresetVersion("tagged", { config: { instructions: "Persona: Cy. Answer briefly." } });
    expect([next.metadata, next.tags]).toEqual([{ team: "care", channel: "preset" }, ["prod", "care"]]);
  });

  it("a preset without metadata or tags reports neither (unchanged shape)", async () => {
    const { create } = await serve();
    const made = await create({ name: "Plain", config: {} });
    expect(Object.hasOwn(made.body, "metadata")).toBe(false);
    expect(Object.hasOwn(made.body, "tags")).toBe(false);
  });

  it("bad metadata and tags are 400 with details.field; server-written run keys are refused in preset metadata", async () => {
    const { create } = await serve();
    const field = (body: Record<string, unknown>) => (body.error as { details?: { field?: string } }).details?.field;
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ metadata: [] }, "metadata"],
      [{ metadata: "x" }, "metadata"],
      [{ metadata: { studioPreset: { id: "x" } } }, "metadata.studioPreset"],
      [{ metadata: { studioExperiment: 1 } }, "metadata.studioExperiment"],
      [{ metadata: { studioModel: 1 } }, "metadata.studioModel"],
      [{ metadata: { context: { tier: "pro" } } }, "metadata.context"],
      [{ metadata: { configurable: {} } }, "metadata.configurable"],
      [{ metadata: { workflowApprovals: [] } }, "metadata.workflowApprovals"],
      [{ metadata: { big: "x".repeat(70_000) } }, "metadata"],
      [{ tags: "prod" }, "tags"],
      [{ tags: [""] }, "tags"],
      [{ tags: [1] }, "tags"],
      [{ tags: ["a", "a"] }, "tags"],
      [{ tags: Array.from({ length: 33 }, (_, index) => `t${index}`) }, "tags"]
    ];
    for (const [extra, expected] of cases) {
      const bad = await create({ name: "Bad", config: {}, ...extra });
      expect([bad.status, field(bad.body)], JSON.stringify(extra).slice(0, 80)).toEqual([400, expected]);
    }
    const ok = await create({ name: "Ok", config: {}, tags: Array.from({ length: 32 }, (_, index) => `t${index}`), metadata: {} });
    expect(ok.status).toBe(201);
  });
});
