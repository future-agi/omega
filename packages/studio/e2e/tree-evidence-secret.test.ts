// W13 round 1, end to end: the BUILT `omega dev` CLI as a real OS process, its real worker and SQLite dev store, on
// a copy of the Studio fixture project with tree entries added whose certificate evidence holds the manifest env
// value TREE_SECRET (scripted solver and certifier, deterministic; nothing else is faked). Evidence longer than
// STUDIO_TREE_MAX_EVIDENCE used to be cut at that point, so a value crossing it went out in part in every run stream.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { studioTreeEventOfFrame, type StudioModeFrame, type StudioTreeEvent } from "@omega/studio-protocol";
import { STUDIO_TREE_MAX_EVIDENCE } from "../src/tree/watch.js";
import { fixtureCopy, killDevs, removeTempDirs, startDev, type Dev } from "./dev-cli.js";

/** The entries' manifest env value (no other text holds its first four characters). */
const TREE_SECRET = "QT13-e2e-tree-evidence-0123456789abcdef";
const END = " end";
/** The value crosses the limit with all but its last character before it, or with only its first four. */
const STRADDLE = STUDIO_TREE_MAX_EVIDENCE - TREE_SECRET.length + 1;
const FIRST_FOUR = STUDIO_TREE_MAX_EVIDENCE - 4;
/** Positive control: evidence exactly at the limit is sent whole (with the value redacted). */
const EDGE = STUDIO_TREE_MAX_EVIDENCE - TREE_SECRET.length - END.length;
const FILLS = { straddle: STRADDLE, firstFour: FIRST_FOUR, edge: EDGE } as const;

const ENTRY = `// W13 e2e entries: one task whose certificate's evidence is \`fill\` x's, the env value TREE_SECRET, then " end".
// Scripted solver and certifier (deterministic).
import { defineStudioEntry } from "@omega/studio-protocol";
const value = process.env.TREE_SECRET ?? "none";
const evidenceTree = (fill: number) => defineStudioEntry({
  kind: "tree",
  name: "Evidence " + fill,
  run: (_input, { runTree }) => runTree("Check the release notes", {
    solve: async () => ({ output: "notes" }),
    certify: async () => ({ verdict: "pass", evidence: "x".repeat(fill) + value + ${JSON.stringify(END)}, certificateKind: "formal" }),
    decompose: async () => ({ subgoals: [] })
  })
});
${Object.entries(FILLS).map(([name, fill]) => `export const ${name} = evidenceTree(${fill});`).join("\n")}
`;

/** A fixture copy with one tree entry per fill, each with TREE_SECRET in its manifest env. */
async function evidenceProject(): Promise<string> {
  const project = await fixtureCopy("w13-evidence");
  writeFileSync(path.join(project, "entries", "evidence.ts"), ENTRY);
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  for (const name of Object.keys(FILLS)) {
    manifest.entries.push({ id: `evidence-${name}`, kind: "tree", module: "./entries/evidence.ts", export: name, label: `Evidence ${name}`,
      inputSchema: { type: "object" }, env: { TREE_SECRET } });
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return project;
}

/** The longest start of the value, four characters or more, that a text holds; 0 when none. */
function longestStart(text: string): number {
  let found = 0;
  for (let k = 4; k <= TREE_SECRET.length; k += 1) if (text.includes(TREE_SECRET.slice(0, k))) found = k;
  return found;
}

/** Every body a client can read about a run, as raw text: the run view and four stream modes from the first event. */
interface RunBodies { readonly run: string; readonly custom: string; readonly events: string; readonly debug: string; readonly stream: string }

async function bodiesOf(dev: Dev, runId: string): Promise<RunBodies> {
  const get = async (route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${dev.url}${route}`, { headers: { authorization: `Bearer ${dev.token}`, ...headers } });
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

afterEach(() => killDevs());
afterAll(async () => { killDevs(); await removeTempDirs(); });

describe("omega dev tree evidence and manifest env values (built CLI; scripted solver and certifier (deterministic))", () => {
  it("evidence over the limit is left out of its event: no body holds any part of a value crossing it; the step output keeps it whole and redacted", async () => {
    const dev = await startDev(await evidenceProject());
    for (const [name, fill] of Object.entries(FILLS)) {
      const entry = `evidence-${name}`;
      const run = await dev.client.run({ entry, input: {} });
      expect([entry, run.status]).toEqual([entry, "succeeded"]);
      const bodies = { posted: JSON.stringify(run), ...await bodiesOf(dev, run.id) };
      for (const [body, text] of Object.entries(bodies)) expect([entry, body, longestStart(text)]).toEqual([entry, body, 0]);
      // The value really reached the evidence (from the worker's env): the run view shows the whole value redacted.
      expect([entry, bodies.run.includes(`${"x".repeat(20)}${REDACTED_PLACEHOLDER}${END}`)]).toEqual([entry, true]);
      const certified = treeEventsOf(bodies.custom).filter((event) => event.verdict !== null);
      expect([entry, certified.length]).toEqual([entry, 1]);
      const length = fill + TREE_SECRET.length + END.length;
      if (length > STUDIO_TREE_MAX_EVIDENCE) {
        expect([entry, certified[0]!.evidence, certified[0]!.evidenceLeftOut]).toEqual([entry, null, length]);
      } else {
        expect([entry, certified[0]!.evidence, certified[0]!.evidenceLeftOut])
          .toEqual([entry, `${"x".repeat(fill)}${REDACTED_PLACEHOLDER}${END}`, undefined]);
      }
    }
  }, 90_000);
});
