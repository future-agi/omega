// The Draft and review sample (packages/studio/samples/support-desk/entries/draft-review.ts, lane S2-GRAPH): a real
// bounded loop and a branch after it. Through Studio with no key: it loads ready and runnable on the house model, and
// its graph document declares the loop edge with its exit condition and ceiling, the branch's condition and its
// fallbacks, with no warning from core's validation. Run for real on a scripted model (deterministic: each reply is a
// function of the request; the critic approves the draft version it is told to), through core's own runner: approved
// at pass 2 publishes; never approved hands the third draft to an editor ("hit 3 passes"); a reply that is not JSON
// counts as needs work and the loop still ends. The live answer on a real model is the e2e's (lane S2-GRAPH evidence).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, studioLoopPassesOf, studioPassLabel } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";
import { HOUSE_MODEL } from "../../samples/support-desk/entries/house-model.ts";
import { APPROVED, CRITIC_INSTRUCTIONS, MAX_PASSES, NEEDS_WORK, readVerdict, workflow } from "../../samples/support-desk/entries/draft-review.ts";

const SAMPLES = fileURLToPath(new URL("../../samples/support-desk", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const BRIEF = "Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November";
const text = (request: ModelRequest) => request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
const isCritic = (request: ModelRequest) => text(request).includes(CRITIC_INSTRUCTIONS.split("\n")[0]!) || JSON.stringify(request).includes("house style");
const version = (said: string) => Math.max(0, ...[...said.matchAll(/Draft v(\d+)/g)].map((match) => Number(match[1])));

/** The house model, scripted: the writer writes "Draft vN" after the last draft it is shown; the critic approves `approveAt`. */
function scripted(approveAt: number | null, criticSays?: (draft: number) => string) {
  return functionModel({
    id: HOUSE_MODEL,
    respond: (request) => {
      const said = text(request);
      if (isCritic(request)) {
        const draft = version(said);
        if (criticSays !== undefined) return criticSays(draft);
        return approveAt !== null && draft >= approveAt
          ? JSON.stringify({ verdict: APPROVED, notes: "" })
          : JSON.stringify({ verdict: NEEDS_WORK, notes: `Draft v${draft}: the headline is too long.` });
      }
      return `Draft v${version(said) + 1}: Open weekends\nAcme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November. Visit us.`;
    }
  });
}

async function run(approveAt: number | null, criticSays?: (draft: number) => string) {
  const model = scripted(approveAt, criticSays);
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const result = await app.runWorkflow(workflow, { brief: BRIEF });
  return { result, calls: model.requests.length };
}

const route = (steps: ReadonlyArray<{ nodeId: string; loopPasses?: unknown }>) =>
  steps.map((step) => `${step.nodeId}${studioPassLabel(studioLoopPassesOf(step)) === undefined ? "" : ` (${studioPassLabel(studioLoopPassesOf(step))})`}`);

describe("the Draft and review sample, through Studio with no key", () => {
  it("loads ready and runnable on the house model, and declares the loop, its ceiling, the branch and its fallbacks, with no warning", async () => {
    const { project } = await loadStudioProject(discoverStudioProject(SAMPLES), { importModule: (url) => import(url) });
    const entry = project.entries.find((item) => item.id === "draft-review")!;
    expect([entry.kind, entry.label, entry.loadError?.message ?? null]).toEqual(["workflow", "Draft and review", null]);
    expect(new Set((entry.body?.agents ?? []).map((agent) => agent.model))).toEqual(new Set([HOUSE_MODEL]));
    const dir = await mkdtemp(path.join(tmpdir(), "omega-draft-review-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    expect((await client.entries()).entries.find((item) => item.id === "draft-review")?.runnable).toBe(true);
    const graph = await client.entryGraph("draft-review");
    expect(graph.nodes.map((node) => [node.id, node.kind, node.label])).toEqual([
      ["brief", "input", "Brief"], ["write", "agent", "Write the draft"], ["review", "agent", "Review the draft"],
      ["verdict", "tool", "Read the verdict"], ["approved", "decision", "Approved?"], ["publish", "tool", "Publish"],
      ["editor", "tool", "Hand to an editor"], ["final", "output", "Result"]
    ]);
    const edge = (id: string) => graph.edges.find((item) => item.id === id);
    expect(edge("revise")).toMatchObject({
      source: "verdict", target: "write", label: NEEDS_WORK, loop: { until: { path: "output.content.verdict", equals: APPROVED }, maxPasses: MAX_PASSES }
    });
    expect(edge("verdict-approved")).toMatchObject({ kind: "fallback", label: "once the loop ends" });
    expect(edge("approved-publish")).toMatchObject({ kind: "branch", label: APPROVED, condition: { path: "output.content.verdict", equals: APPROVED } });
    expect(edge("approved-editor")).toMatchObject({ kind: "fallback", label: "still needs work" });
    // Core's own checks find nothing to say about the sample (the map draws no graph checks, but they must be empty).
    expect(graph.issues.filter((issue) => issue.severity !== "info")).toEqual([]);
  });
});

describe("the Draft and review sample, run for real on a scripted model", () => {
  it("needs work on pass 1, approved on pass 2: publishes the second draft; the run says the exit condition was met at pass 2", async () => {
    const { result, calls } = await run(2);
    expect(result.status).toBe("succeeded");
    expect(route(result.steps)).toEqual([
      "brief", "write (pass 1 of 3)", "review (pass 1 of 3)", "verdict (pass 1 of 3)",
      "write (pass 2 of 3)", "review (pass 2 of 3)", "verdict (pass 2 of 3)", "approved", "publish", "final"
    ]);
    expect(calls).toBe(4);
    expect(result.stopReason?.message).toContain("exit condition met at pass 2");
    expect(JSON.stringify(result.output)).toContain('"published":true');
    expect(JSON.stringify(result.output)).toContain("Draft v2");
    // On pass 2 the writer was given its last draft and the critic's notes.
    const write2 = result.steps.filter((step) => step.nodeId === "write")[1]!;
    expect(JSON.stringify(write2.input)).toContain("Draft v1");
    expect(JSON.stringify(write2.input)).toContain("the headline is too long");
  });

  it("approved at once: one pass, the loop edge never taken, published", async () => {
    const { result, calls } = await run(1);
    expect(route(result.steps)).toEqual(["brief", "write (pass 1 of 3)", "review (pass 1 of 3)", "verdict (pass 1 of 3)", "approved", "publish", "final"]);
    expect(calls).toBe(2);
    expect(result.checkpoints.some((checkpoint) => checkpoint.matchedEdgeIds.includes("revise"))).toBe(false);
  });

  it("never approved: three passes, then the third draft goes to an editor with the notes; the run says it hit 3 passes", async () => {
    const { result, calls } = await run(null);
    expect(route(result.steps).filter((name) => name.startsWith("write"))).toEqual(["write (pass 1 of 3)", "write (pass 2 of 3)", "write (pass 3 of 3)"]);
    expect(route(result.steps).slice(-3)).toEqual(["approved", "editor", "final"]);
    expect(calls).toBe(2 * MAX_PASSES);
    expect(result.stopReason?.message).toContain("hit 3 passes");
    expect(JSON.stringify(result.output)).toContain('"published":false');
    expect(JSON.stringify(result.output)).toContain("Draft v3");
    expect(JSON.stringify(result.output)).toContain("the headline is too long");
  });

  it("a critic reply that is not the JSON asked for counts as needs work, says so, and the loop still ends within its ceiling", async () => {
    const { result } = await run(null, () => "Looks great to me!");
    expect(result.status).toBe("succeeded");
    expect(route(result.steps).filter((name) => name.startsWith("verdict"))).toHaveLength(MAX_PASSES);
    expect(JSON.stringify(result.output)).toContain("not the JSON verdict asked for");
  });

  it("reads a verdict: JSON in a code fence, any case of approved, notes kept; anything else is needs work with a reason", () => {
    expect(readVerdict("```json\n{\"verdict\": \"Approved\", \"notes\": \"\"}\n```", "D")).toEqual({ verdict: APPROVED, notes: "", draft: "D" });
    expect(readVerdict("{\"verdict\":\"needs work\",\"notes\":\"Shorter headline.\"}", "D")).toEqual({ verdict: NEEDS_WORK, notes: "Shorter headline.", draft: "D" });
    expect(readVerdict("{\"verdict\":\"rejected\"}", "D").notes).toBe("The review asked for changes without saying which.");
    expect(readVerdict("nope", "D").notes).toContain("not the JSON verdict asked for");
  });
});
