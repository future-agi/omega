// The options of the deliverable registry and store, each shown by its effect.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactFs,
  createArtifactRef,
  createDeliverableRegistry,
  createDeliverableStore,
  createFileDeliverableIndex,
  createInMemoryDeliverableIndex,
  createPassthroughGenerator,
  createProviderFromModel,
  docGenerator,
  isDeliverableError,
  type DeliverableStoreOptions
} from "@omega/core";

const code = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return "ok";
  } catch (error) {
    return isDeliverableError(error) ? error.code : String(error);
  }
};

function base(): DeliverableStoreOptions {
  return {
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "deliverable-options-")) }),
    registry: createDeliverableRegistry(),
    gemini: createProviderFromModel("openai:gpt-4o-mini"),
    now: () => "2026-09-27T00:00:00.000Z"
  };
}

/** register(): a second generator for a kind is refused unless you pass `replace: true`. */
export async function registerOptions() {
  const registry = createDeliverableRegistry();
  registry.register(createPassthroughGenerator("doc"));
  const again = await code(async () => registry.register(docGenerator));
  registry.register(docGenerator, { replace: true });
  return [`register twice: ${again}`, `with replace: ${registry.require("doc") === docGenerator}`];
}

/** fallback: without one, a kind with no engine is `unknown_kind`; with one, it still works. */
export async function fallbackOption() {
  const without = createDeliverableStore(base());
  const fallback = createPassthroughGenerator();
  const withFallback = createDeliverableStore({ ...base(), fallback });
  const request = { kind: "deck", prompt: "Quarterly review" } as const;
  const deck = await withFallback.create(request);
  return [`no fallback: ${await code(() => without.create(request))}`, `fallback: ${deck.kind} ok`];
}

/** index: a file-backed index keeps titles and lineage across a restart; the default forgets. */
export async function indexOption() {
  const options = base();
  const indexFile = join(options.artifactFs.root, "deliverables.jsonl");
  const first = createDeliverableStore({
    ...options, fallback: createPassthroughGenerator(), index: createFileDeliverableIndex(indexFile)
  });
  await first.create({ kind: "doc", prompt: "Runbook for the payments outage" });
  const restarted = createDeliverableStore({
    ...options, fallback: createPassthroughGenerator(), index: createFileDeliverableIndex(indexFile)
  });
  const listed = await restarted.list();
  return [`after restart: ${listed.length} listed, "${listed[0]?.title}"`];
}

/** Request errors: a malformed id, and a format the engine cannot export. */
export async function requestErrors() {
  const store = createDeliverableStore({ ...base(), fallback: createPassthroughGenerator() });
  const doc = await store.create({ kind: "doc", prompt: "Onboarding guide" });
  const badId = await code(() => store.get("not-an-id"));
  const missing = await code(() => store.get(`sha256-${"0".repeat(64)}`));
  const emptyPrompt = await code(() => store.create({ kind: "doc", prompt: "  " }));
  const wrongShape = await code(() => store.create({ kind: "doc", spec: { rows: [] } }));
  return [
    `bad id: ${badId}`,
    `unknown id: ${missing}`,
    `empty prompt: ${emptyPrompt}`,
    `spec the engine cannot render: ${wrongShape}`,
    `made: ${doc.kind}`
  ];
}

/** A create request: `taskId` tags a run and filters `list`; `title` names a spec you built. */
export async function createRequestFields() {
  const store = createDeliverableStore({ ...base(), fallback: createPassthroughGenerator() });
  await store.create({ kind: "doc", prompt: "Standup notes", taskId: "task-7" });
  const spec = { kind: "deck", title: "ignored when title is set", prompt: "Hiring plan" };
  const named = await store.create({ kind: "deck", spec, title: "Hiring plan", taskId: "task-8" });
  const forTask7 = await store.list({ taskId: "task-7" });
  const decks = await store.list({ kind: "deck" });
  return [
    `task-7: ${forTask7.map((row) => row.title)}`,
    `decks: ${decks.map((row) => row.title)}, prompt recorded as "${named.meta.sourcePrompt}"`
  ];
}

/** versions({ limit }) and compare({ maxChanges }) bound what comes back. */
export async function versionAndCompareBounds() {
  const store = createDeliverableStore({ ...base(), fallback: createPassthroughGenerator() });
  const spec = (n: number) => ({
    kind: "doc", title: "Roadmap", prompt: "Roadmap", options: { milestones: [n, n + 1, n + 2] }
  });
  let current = await store.create({ kind: "doc", spec: spec(0) });
  const root = current;
  for (const n of [10, 20]) {
    current = await store.create({ kind: "doc", spec: spec(n), parentId: current.id });
  }
  const page = await store.versions(current.id, { limit: 2 });
  const diff = await store.compare({ baseId: root.id, targetId: current.id, maxChanges: 1 });
  const tooMany = await code(() => store.versions(current.id, { limit: 51 }));
  return [
    `versions: ${page.versions.length} of ${page.total}, truncated=${page.truncated}`,
    `compare: ${diff.changes.length} change shown, ` +
      `truncated=${diff.truncated} (${diff.truncationReasons})`,
    `limit 51: ${tooMany}`
  ];
}

/** index options: every row is owned; a list for another owner sees nothing. */
export async function indexOwners() {
  const index = createInMemoryDeliverableIndex({ defaultOwnerAccountId: "team-a" });
  const fallback = createPassthroughGenerator();
  const store = createDeliverableStore({ ...base(), fallback, index });
  const made = await store.create({ kind: "doc", prompt: "Pricing memo" });
  const mine = await store.list({ ownerAccountId: "team-a" });
  const theirs = await store.list({ ownerAccountId: "team-b" });
  const owner = (await index.get(made.id))?.ownerAccountId;
  return [`owner: ${owner}; team-a sees ${mine.length}, team-b sees ${theirs.length}`];
}

/** A stored spec edited on disk is refused on read: the store re-hashes it first. */
export async function editedOnDisk() {
  const options = base();
  const store = createDeliverableStore({ ...options, fallback: createPassthroughGenerator() });
  const doc = await store.create({ kind: "doc", prompt: "Incident summary" });
  const sha256 = doc.id.slice("sha256-".length);
  const ref = createArtifactRef({ id: doc.id, kind: "json", sha256 });
  const file = options.artifactFs.location(ref);
  chmodSync(file, 0o644);
  writeFileSync(file, JSON.stringify({ kind: "doc", spec: { title: "Edited" } }));
  const error = await store.get(doc.id).catch((caught: { code?: string }) => caught);
  return [`edited on disk: ${(error as { code?: string }).code}`];
}

export async function main() {
  const lines = [
    ...(await registerOptions()),
    ...(await fallbackOption()),
    ...(await indexOption()),
    ...(await requestErrors()),
    ...(await editedOnDisk()),
    ...(await createRequestFields()),
    ...(await versionAndCompareBounds()),
    ...(await indexOwners())
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
