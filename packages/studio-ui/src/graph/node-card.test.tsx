// A node card's words (STUDIO-10X §6.5 "Node card", calm rules 4, 7, 9, 12 and 15): its name in words, its kind, what
// it is before it ran (agent model and tools, a tool's name, a decision's path), what it did after (an agent's JSON
// content as its first field, a tool's result, a decision's route), the status as icon and word, a failed step's
// first error line, and never a runtime id, a token count or a cost.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_WORKER_EXIT_PREFIX, type StudioGraphNode, type StudioRunView } from "@omega/studio-protocol/client";
import { cardLook } from "./card-look.js";
import { flowNodes, type CanvasOverlay } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { mapOverlay } from "./map-overlay.js";
import { errorLine, previewLine, shorten, valueLine } from "./node-preview.js";
import { aboutLine, humanize, modelWord, nodeName } from "./node-words.js";
import { NodeCardBody } from "./NodeCardBody.js";
import { checkpoint, gedge, gnode, graphDoc, PAIR, ROUTER, routerDone, runView, step } from "./map-test-runs.js";
import { runFromView } from "../run/run-model.js";

const SUPPORT = graphDoc([
  gnode("input", "input"),
  gnode("lookup", "tool", { label: "Look up order", config: { tool: "lookup_order", arguments: { message: "{{input.message}}" } } }),
  gnode("draft", "agent", { label: "Draft reply", config: { agentId: "draft-reply", model: "vertex:gemini-3.5-flash", tools: [] } }),
  gnode("reply", "agent", { label: "Write the reply", config: { agentId: "write-reply", model: "vertex:gemini-3.5-flash", tools: ["write_file", "issue_refund"] } }),
  gnode("final", "output", { label: "Answer" })
], [gedge("input", "lookup"), gedge("lookup", "draft"), gedge("draft", "reply"), gedge("reply", "final")]);

const card = (node: StudioGraphNode, extra: Parameters<typeof cardLook>[0] extends infer T ? Partial<T> : never = {}) =>
  cardLook({ node, graph: SUPPORT, status: undefined, ...extra });
const html = (look: ReturnType<typeof cardLook>) => renderToStaticMarkup(<NodeCardBody card={look} />);
const byId = (id: string) => SUPPORT.nodes.find((node) => node.id === id)!;

describe("a node's words", () => {
  it("names a node by its label, else its id in words (the story's rule)", () => {
    expect(nodeName(byId("lookup"))).toBe("Look up order");
    expect(nodeName(gnode("sync_crm", "tool"))).toBe("Sync crm");
    expect(humanize("lookupOrder")).toBe("Lookup order");
    expect(modelWord("vertex:gemini-3.5-flash")).toBe("gemini-3.5-flash");
  });

  it("before a run, line 2 says what the node is, from the graph document only", () => {
    expect(aboutLine(byId("draft"), SUPPORT)).toBe("gemini-3.5-flash · no tools");
    expect(aboutLine(byId("reply"), SUPPORT)).toBe("gemini-3.5-flash · write_file, issue_refund");
    expect(aboutLine(byId("lookup"), SUPPORT)).toBe("tool lookup_order");
    expect(aboutLine(ROUTER.nodes.find((node) => node.id === "route")!, ROUTER)).toBe("router-function · no tools");
    const decide = graphDoc([gnode("d", "decision"), gnode("a", "output")], [gedge("d", "a", { condition: { path: "output.content.route", equals: "a" } })]);
    expect(aboutLine(decide.nodes[0]!, decide)).toBe("route on content.route");
    // An agent node whose agent the entry does not carry says only its kind: nothing is guessed.
    expect(aboutLine(gnode("x", "agent", { config: { agentId: "elsewhere" } }), SUPPORT)).toBeUndefined();
  });

  it("after a run, line 2 previews what the step did, never its runtime record", () => {
    const matched = new Set(["route-fast", "fast-final"]);
    const agent = step("draft", "agent", 2, { agentId: "draft-reply", runId: "r", content: JSON.stringify({ route: "note", reason: "Held at depot" }) });
    expect(previewLine(agent as never, SUPPORT, matched)?.short).toBe('route: "note"');
    const text = step("reply", "agent", 3, { agentId: "write-reply", content: "I'm sorry your order A-1001 hasn't arrived. It shipped on 12 Oct and is held." });
    const reply = previewLine(text as never, SUPPORT, matched)!;
    expect(reply.short.length).toBeLessThanOrEqual(48);
    expect(reply.short.endsWith("…")).toBe(true);
    expect(reply.full).toContain("A-1001");
    const tool = step("lookup", "tool", 1, null, { toolResult: { id: "c", name: "lookup_order", ok: true, content: { found: true, orderId: "A-1001", item: "Trail running shoes", amount: 89 } } });
    expect(previewLine(tool as never, SUPPORT, matched)?.short).toBe("✓ A-1001 · Trail running shoes");
    const wrote = step("write", "tool", 1, null, { toolResult: { id: "c", name: "write_file", ok: true, content: { wrote: "refund-note.txt", bytes: 120 } } });
    expect(previewLine(wrote as never, SUPPORT, matched)?.short).toBe("✓ refund-note.txt");
    const counts = step("count", "tool", 1, null, { toolResult: { id: "c", name: "count", ok: true, content: { settled: true, n: 2 } } });
    expect(previewLine(counts as never, SUPPORT, matched)?.short).toBe("✓ settled: true");
    const decision = step("fast", "decision", 2, { question: "q" });
    expect(previewLine(decision as never, ROUTER, matched)?.short).toBe("→ Final");
    expect(valueLine({ agentId: "a", learningItems: [], memoriesWritten: 0 })).toBeUndefined();
    const approved = step("refund", "approval", 1, { kind: "approval", nodeId: "refund", approvalId: "refund", approved: true, input: {} });
    expect(previewLine(approved as never, SUPPORT, matched)?.short).toBe("✓ Approved");
    const rejected = step("discount", "approval", 1, { kind: "approval", nodeId: "discount", approved: false, reason: "Discount is too high", input: {} });
    expect(previewLine(rejected as never, SUPPORT, matched)?.short).toBe("✕ Rejected: Discount is too high");
    const answered = step("ask", "wait", 1, { kind: "wait", nodeId: "ask", resumeKey: "k", resumed: true, value: { size: "M" }, input: {} });
    expect(previewLine(answered as never, SUPPORT, matched)?.short).toBe('size: "M"');
  });

  it("a failed step's first error line is its own line, and a long one is cut with its whole text kept", () => {
    const failed = step("sync", "tool", 2, null, { status: "failed", error: "The CRM is unreachable (scripted failure).\n    at sync (crm.ts:4)" });
    expect(errorLine(failed as never)?.short).toBe("The CRM is unreachable (scripted failure).");
    expect(previewLine(failed as never, SUPPORT, new Set())).toBeUndefined();
    const long = shorten("x ".repeat(80).trim(), 96);
    expect(long.short.length).toBeLessThanOrEqual(96);
    expect(long.full.length).toBe(159);
  });
});

describe("a node card", () => {
  it("before a run is two lines: name and kind, then what it is; no status line", () => {
    const markup = html(card(byId("reply")));
    expect(markup).toContain("Write the reply");
    expect(markup).toContain(">Agent<");
    expect(markup).toContain("gemini-3.5-flash · write_file, issue_refund");
    expect(markup).not.toContain('data-testid="node-status-line"');
  });

  it("once it ran it says the status as icon and word, its preview, its own time and a person's wait", () => {
    const run = routerDone();
    const overlay = mapOverlay({
      run, graph: ROUTER, selection: { step: undefined, nodeId: undefined },
      totals: { steps: [{ nodeId: "route", occurrence: 1, agentMs: 1100, humanWaitMs: 4100 }] }
    });
    const route = ROUTER.nodes.find((node) => node.id === "route")!;
    const look = cardLook({ node: route, graph: ROUTER, status: overlay.statuses!.route, facts: overlay.cards!.get("route")! });
    const markup = html(look);
    expect(look.status).toBe("done");
    expect(markup).toContain(">Done<");
    expect(markup).toContain("<svg");
    expect(markup).toContain('route: &quot;fast&quot;');
    expect(markup).toContain(">1.1 s<");
    expect(markup).toContain(">✋ 4.1 s<");
    // Calm rules 4, 9 and 12: no tokens, no cost, no ids, no runtime record on a card.
    expect(markup).not.toMatch(/token|\$|run_|r1|agentId|learningItems/);
  });

  it("without the server's totals a card shows no time at all (never one worked out from timestamps)", () => {
    const overlay = mapOverlay({ run: routerDone(), graph: ROUTER, selection: { step: undefined, nodeId: undefined } });
    expect(overlay.cards!.get("route")!.time).toBeUndefined();
    const route = ROUTER.nodes.find((node) => node.id === "route")!;
    expect(html(cardLook({ node: route, graph: ROUTER, status: "done", facts: overlay.cards!.get("route")! }))).not.toContain('data-testid="node-time"');
  });

  it("failed: the first error line under the card; waiting: Waiting for you; paused before: says so on the node", () => {
    const sync = gnode("sync", "tool", { config: { tool: "sync_crm" } });
    const failed = html(cardLook({ node: sync, graph: SUPPORT, status: "failed", facts: { error: { full: "The CRM is unreachable.", short: "The CRM is unreachable." } } }));
    expect(failed).toContain(">Failed<");
    expect(failed).toContain('data-testid="node-error-line"');
    expect(failed).toContain("The CRM is unreachable.");
    expect(html(card(byId("reply"), { status: "waiting" }))).toContain(">Waiting for you<");
    const paused = card(byId("final"), { status: "paused", pause: "before" });
    expect(paused.look?.word).toBe("Paused before");
    expect(html(paused)).toContain("⏸ before");
  });

  it("a step omega dev's stop cut off reads Interrupted with no error line (no pid); a refused key reads one calm sentence", () => {
    const exit = `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}4811) stopped with omega dev; the run is interrupted and Continue finishes it from its last saved point.`;
    const lookup = step("lookup", "tool", 1, { order: "A-1003" });
    const checkpoints = [checkpoint(0, ["input"], ["input-lookup"], ["lookup"]), checkpoint(1, ["input", "lookup"], ["lookup-draft"], ["draft"])];
    const shown = (status: StudioRunView["status"], error: string) => {
      const run = runFromView(runView(status, [step("input", "input", 0, { message: "Where is my order A-1003?" }), lookup,
        step("draft", "agent", 2, null, { status: "failed", error })], checkpoints));
      const overlay = mapOverlay({ run, graph: SUPPORT, selection: { step: undefined, nodeId: undefined } });
      return cardLook({ node: byId("draft"), graph: SUPPORT, status: overlay.statuses!.draft, facts: overlay.cards!.get("draft")! });
    };
    const interrupted = shown("interrupted", exit);
    expect(interrupted.look?.word).toBe("Interrupted");
    expect(interrupted.error).toBeUndefined();
    expect(html(interrupted)).not.toMatch(/node-error-line|pid|Workflow run was aborted|Failed/);
    const refused = shown("failed", 'vertex token exchange failed: 400 {"error":"invalid_grant","error_description":"Invalid grant: account not found"}');
    expect(refused.look?.word).toBe("Failed");
    expect(refused.error?.short).toBe("Google refused the credentials Studio found on this machine (Invalid grant: account not found).");
    expect(html(refused)).not.toMatch(/invalid_grant|error_description|\{/);
  });

  it("an approval that waits reads Waiting for you with what it asks on line 2, never the record it waits with", () => {
    const waiting = (nodeId: string, reason: string) => {
      const record = { kind: "approval", nodeId, label: nodeId, reason, approvalId: nodeId, input: { order: "A-9" } };
      return step(nodeId, "approval", 1, { waiting: record }, { status: "waiting", endedAt: null, waiting: record });
    };
    const run = runFromView(runView("waiting", [
      step("input", "input", 0, { order: "A-9" }), waiting("refund", "Refund over $100 needs a person."), waiting("discount", "Discount over 20% needs a person.")
    ], [checkpoint(0, ["input"], ["input-refund", "input-discount"], ["refund", "discount"]),
      checkpoint(1, ["input"], ["input-refund", "input-discount"], ["refund", "discount"], "waiting")]));
    const overlay = mapOverlay({ run, graph: PAIR, selection: { step: undefined, nodeId: undefined } });
    for (const [id, reason] of [["refund", "Refund over $100 needs a person."], ["discount", "Discount over 20% needs a person."]] as const) {
      const node = PAIR.nodes.find((item) => item.id === id)!;
      const look = cardLook({ node, graph: PAIR, status: overlay.statuses![id], facts: overlay.cards!.get(id)! });
      expect(look.look?.word, id).toBe("Waiting for you");
      expect(look.line2?.short, id).toBe(reason);
      expect(html(look), id).not.toMatch(/\{|nodeId|approvalId|resumeKey|waiting:/);
    }
  });

  it("a reused step reads Reused (↺) with no time of its own; an edited one carries one ◆ Edited mark", () => {
    const reused = card(byId("lookup"), { status: "done", inherited: true, facts: { time: "0.4 s" } });
    expect(reused.look?.word).toBe("Reused");
    expect(reused.glyph).toBe("↺");
    expect(reused.time).toBeUndefined();
    const edited = html(card(byId("draft"), { status: "done", edited: true }));
    expect(edited.match(/◆/g)).toHaveLength(1);
  });

  it("dimmed back to an earlier step it reads Not run in words, with what it is and no preview, time or error", () => {
    const dimmed = card(byId("reply"), { status: "not-run", dimmed: true, facts: { preview: { full: "later", short: "later" }, time: "1.0 s" } });
    expect(dimmed.look?.word).toBe("Not run");
    expect(dimmed.line2?.short).toBe("gemini-3.5-flash · write_file, issue_refund");
    expect(dimmed.time).toBeUndefined();
    const markup = html(dimmed);
    expect(markup).toContain(">Not run<");
    expect(markup).not.toContain("<svg");
  });

  it("in a run, a step that has not run says Not run in words (calm rule 7); the declared graph says no status at all", () => {
    expect(card(byId("final"), { status: "not-run" }).look?.word).toBe("Not run");
    expect(card(byId("final")).look).toBeUndefined();
  });

  it("a screen reader hears the card's own status word; a card dimmed back to an earlier step had not run by the step shown", () => {
    const labels = (overlay: CanvasOverlay) => Object.fromEntries(flowNodes(ROUTER, layoutGraph(ROUTER), overlay, () => undefined).map((node) => [node.id, node.ariaLabel]));
    const earlier = labels(mapOverlay({ run: routerDone(), graph: ROUTER, selection: { step: 1, nodeId: undefined } }));
    expect(earlier.route).toBe("Route, agent node, done");
    expect(earlier.fast).toBe("Fast lane, decision node, not run by the step shown");
    expect(earlier.slow).toBe("Slow lane, decision node, not run");
    const newest = mapOverlay({ run: routerDone(), graph: ROUTER, selection: { step: undefined, nodeId: undefined } });
    const marked = labels({ ...newest, inherited: new Set(["route"]), pausedBefore: new Set(["final"]), statuses: { ...newest.statuses!, final: "paused" } });
    expect(marked.route).toBe("Route, agent node, reused");
    expect(marked.final).toBe("Final, output node, paused before");
    expect(labels({ statuses: undefined, taken: new Set(), selectedNodeId: undefined }).route).toBe("Route, agent node");
  });
});

describe("a failed step's error on its card (lane S2-GRAPH fix round 3)", () => {
  const sync = gnode("sync", "tool", { config: { tool: "sync_crm" } });
  const long = "The refund policy service answered 503 Service Unavailable after three retries, so order A-1001 could not be checked against policy 2026-10 for region EU-West";
  const failed = (error: { full: string; short: string }) => cardLook({ node: sync, graph: SUPPORT, status: "failed", facts: { error } });
  const shown = errorLine(step("sync", "tool", 2, null, { status: "failed", error: long }) as never)!;

  it("shows at most two lines, with Show all when there is more, the whole text one hover away", () => {
    expect(shown.short.length).toBeLessThan(long.length);
    const markup = renderToStaticMarkup(<NodeCardBody card={failed(shown)} error={{ open: false, toggle: () => undefined }} />);
    expect(markup).toContain('class="map-error"');
    expect(markup).toContain(`title="${long}"`);
    expect(markup).toMatch(/<button type="button" class="map-error-more" data-testid="node-error-more" aria-expanded="false"[^>]*>Show all<\/button>/);
  });

  it("opened, shows the whole error and Show less; the card grows (the map moves the rows below it)", () => {
    const markup = renderToStaticMarkup(<NodeCardBody card={failed(shown)} error={{ open: true, toggle: () => undefined }} />);
    expect(markup).toContain('class="map-error open"');
    expect(markup).toContain(`>${long}</span>`);
    expect(markup).toMatch(/aria-expanded="true"[^>]*>Show less<\/button>/);
  });

  it("Show all shows the whole error, every line of it, and keeps its title; the labels say what each does (lane S2-GRAPH-B)", () => {
    const multi = `${long}\n  at checkPolicy (policy.ts:41)\nEND-OF-ERROR`;
    const whole = errorLine(step("sync", "tool", 2, null, { status: "failed", error: multi }) as never)!;
    expect(whole.short, "at rest the card says the first line").toBe(shown.short);
    expect(whole.full, "the whole error is what Show all opens").toBe(multi);
    const closed = renderToStaticMarkup(<NodeCardBody card={failed(whole)} error={{ open: false, toggle: () => undefined }} />);
    expect(closed).toContain('aria-label="Show the whole error"');
    const opened = renderToStaticMarkup(<NodeCardBody card={failed(whole)} error={{ open: true, toggle: () => undefined }} />);
    expect(opened).toContain(`title="${multi}"`);
    expect(opened).toContain(`>${multi}</span>`);
    expect(opened).toContain('aria-label="Show less of the error"');
    // A one-line error that only CSS cut keeps its whole text as its title when opened too.
    const one = { full: long, short: long };
    expect(renderToStaticMarkup(<NodeCardBody card={failed(one)} error={{ open: true, toggle: () => undefined }} />)).toContain(`title="${long}"`);
  });

  it("opened, the error is never clamped: map.css draws it whole, its own line breaks kept", () => {
    const css = readFileSync(new URL("./map.css", import.meta.url), "utf8");
    const rule = /\.map-error\.open\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule, "the opened rule").not.toBe("");
    expect(rule).not.toMatch(/line-clamp:\s*\d/);
    expect(rule).toMatch(/display:\s*block/);
    expect(rule).toMatch(/overflow:\s*visible/);
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
  });

  it("a short error has no control, and a card the map cannot open (a test's markup, a dimmed card) has none either", () => {
    const short = { full: "The CRM is unreachable.", short: "The CRM is unreachable." };
    expect(renderToStaticMarkup(<NodeCardBody card={failed(short)} error={{ open: false, toggle: () => undefined }} />)).not.toContain("node-error-more");
    expect(renderToStaticMarkup(<NodeCardBody card={failed(shown)} />)).not.toContain("node-error-more");
  });

  it("the map hands a failed card its control, and only a failed card", () => {
    const view = runView("failed", [step("input", "input", 0, { message: "x" }), step("route", "agent", 1, null, { status: "failed", error: long })],
      [checkpoint(0, ["input"], ["input-route"], ["route"])]);
    const overlay = mapOverlay({ run: runFromView(view), graph: ROUTER, selection: { step: undefined, nodeId: undefined } });
    const errors = { open: new Set<string>(["route"]), toggle: () => undefined };
    const nodes = flowNodes(ROUTER, layoutGraph(ROUTER), overlay, () => undefined, "aggregated", errors);
    const data = Object.fromEntries(nodes.map((node) => [node.id, node.data]));
    expect(data.route!.errorOpen).toBe(true);
    expect(typeof data.route!.onError).toBe("function");
    expect(data.input!.onError).toBeUndefined();
    expect(overlay.runId).toBe("run_1");
  });
});
