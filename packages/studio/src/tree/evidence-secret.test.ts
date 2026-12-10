// W13 round 1: a manifest env value in a certificate's evidence never reaches a client in part. The tree watch cut
// evidence over STUDIO_TREE_MAX_EVIDENCE characters and added an ellipsis, so a value that crossed that point went
// out as its first characters in every run stream (the per-body redactor replaces whole values only). Over-long
// evidence is now left out of its event (`evidenceLeftOut` gives its length); the tree step's output keeps it whole.
// Scripted solver and certifier (deterministic) through the real entry kind, runner, dev store and HTTP routes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import {
  defineStudioEntry, StudioClient, studioTreeEventOfFrame,
  type StudioModeFrame, type StudioTreeEntryDefinition, type StudioTreeEvent
} from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { treeEntryKind } from "./kind.js";
import { STUDIO_TREE_MAX_EVIDENCE, StudioTreeWatch } from "./watch.js";

/** The project's env value (no other text holds its first four characters). */
const SECRET = "QT13-tree-evidence-value-0123456789abcdef";
const END = " end";
/** `fill` x's, the value, then " end". */
const evidenceOf = (fill: number) => `${"x".repeat(fill)}${SECRET}${END}`;
/** The value crosses the limit with all but its last character before it, or with only its first four. */
const STRADDLE = STUDIO_TREE_MAX_EVIDENCE - SECRET.length + 1;
const FIRST_FOUR = STUDIO_TREE_MAX_EVIDENCE - 4;
/** Positive controls: evidence exactly at the limit, and short evidence; both are sent whole. */
const EDGE = STUDIO_TREE_MAX_EVIDENCE - SECRET.length - END.length;
const SHORT = 100;
const FILLS = { straddle: STRADDLE, "first-four": FIRST_FOUR, edge: EDGE, short: SHORT } as const;

/** The longest start of the value, four characters or more, that a text holds; 0 when none. */
function longestStart(text: string): number {
  let found = 0;
  for (let k = 4; k <= SECRET.length; k += 1) if (text.includes(SECRET.slice(0, k))) found = k;
  return found;
}

function leakyTree(fill: number): StudioTreeEntryDefinition {
  return defineStudioEntry({
    kind: "tree",
    name: `Evidence ${fill}`,
    run: (_input, { runTree }) => runTree("Check the release notes", {
      solve: async () => ({ output: "notes" }),
      certify: async () => ({ verdict: "pass", evidence: evidenceOf(fill), certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] })
    })
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function project(dir: string): StudioProject {
  return {
    name: "w13-evidence", root: dir, source: "manifest", secretValues: [SECRET],
    entries: Object.entries(FILLS).map(([id, fill]) => {
      const definition = leakyTree(fill);
      const body = treeEntryKind.load(definition, { module: { [id]: definition }, where: `./entries/evidence.ts#${id}` });
      return { id, kind: "tree", label: id, source: { module: "./entries/evidence.ts", export: id }, body };
    })
  };
}

async function serve(): Promise<{ server: StudioServerHandle; client: StudioClient }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w13-evidence-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

/** Every body a client can read about a run, as raw text: the run view and four stream modes from the first event. */
interface RunBodies { readonly run: string; readonly custom: string; readonly events: string; readonly debug: string; readonly stream: string }

async function bodiesOf(server: StudioServerHandle, runId: string): Promise<RunBodies> {
  const get = async (route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${server.token}`, ...headers } });
    expect([route, response.status]).toEqual([route, 200]);
    return response.text();
  };
  const stream = (mode: string | undefined) =>
    get(`/studio/v1/runs/${runId}/stream${mode === undefined ? "" : `?streamMode=${mode}`}`, { "last-event-id": "0" });
  return {
    run: await get(`/studio/v1/runs/${runId}`), custom: await stream("custom"), events: await stream("events"),
    debug: await stream("debug"), stream: await stream(undefined)
  };
}

/** The tree events in a raw `custom` stream body (one `data:` line per frame; other frames are skipped). */
function treeEventsOf(customBody: string): StudioTreeEvent[] {
  return customBody.split("\n").filter((line) => line.startsWith("data: ")).flatMap((line) => {
    let frame: unknown;
    try { frame = JSON.parse(line.slice(6)); } catch { return []; }
    const event = typeof frame === "object" && frame !== null ? studioTreeEventOfFrame(frame as StudioModeFrame) : undefined;
    return event === undefined ? [] : [event];
  });
}

describe("evidence and manifest env values (scripted solver and certifier, deterministic)", () => {
  it("the watch leaves over-long evidence out of its event instead of cutting it; evidence up to the limit is sent whole", async () => {
    for (const [name, fill] of Object.entries(FILLS)) {
      const events: StudioTreeEvent[] = [];
      const watch = new StudioTreeWatch({ prefix: `unit-${name}`, emit: (event) => events.push(event) });
      const result = await leakyTree(fill).run({}, { runTree: (goal, options) => watch.run(goal, options), signal: undefined });
      expect([name, result.verified]).toEqual([name, true]);
      const certified = events.filter((event) => event.verdict !== null);
      expect(certified.map((event) => event.kind)).toEqual(["certify"]);
      const evidence = evidenceOf(fill);
      if (evidence.length > STUDIO_TREE_MAX_EVIDENCE) {
        expect([name, certified[0]!.evidence, certified[0]!.evidenceLeftOut]).toEqual([name, null, evidence.length]);
        expect([name, longestStart(JSON.stringify(events))]).toEqual([name, 0]);
      } else {
        // The watch sends what it got (the server redacts a whole value in every body it sends).
        expect([name, certified[0]!.evidence, certified[0]!.evidenceLeftOut]).toEqual([name, evidence, undefined]);
      }
    }
  });

  it("no body a client reads holds any part of a value that crosses the limit, and the step output keeps it whole and redacted", async () => {
    const { server, client } = await serve();
    for (const [entry, fill] of Object.entries(FILLS)) {
      const run = await client.run({ entry, input: {} });
      expect([entry, run.status]).toEqual([entry, "succeeded"]);
      const bodies = { posted: JSON.stringify(run), ...await bodiesOf(server, run.id) };
      for (const [name, body] of Object.entries(bodies)) expect([entry, name, longestStart(body)]).toEqual([entry, name, 0]);
      // The value really was in the evidence: the tree step's output keeps it whole, so the run view shows it redacted.
      const redacted = `${"x".repeat(20)}${REDACTED_PLACEHOLDER}${END}`;
      expect([entry, bodies.run.includes(redacted)]).toEqual([entry, true]);
      const certified = treeEventsOf(bodies.custom).filter((event) => event.verdict !== null);
      expect([entry, certified.length]).toEqual([entry, 1]);
      const length = evidenceOf(fill).length;
      if (length > STUDIO_TREE_MAX_EVIDENCE) {
        expect([entry, certified[0]!.evidence, certified[0]!.evidenceLeftOut]).toEqual([entry, null, length]);
      } else {
        // Kept evidence reaches the custom stream whole, with the value redacted (the positive control).
        expect([entry, certified[0]!.evidence, certified[0]!.evidenceLeftOut])
          .toEqual([entry, `${"x".repeat(fill)}${REDACTED_PLACEHOLDER}${END}`, undefined]);
      }
    }
  });
});
