// @vitest-environment jsdom
// A refusal is said in one voice: each refused ability has one sentence, "Your role can't …" from caller-may.ts, whichever control
// says it (the chat composer, the Run composer, Run settings, pause points, a message's Edit and a reply's Retry); on a viewer's
// thread the reason running is off is a visible line once (the composer's), and Edit and Retry carry it as their title; and every
// such line is drawn in the one refused-note style, at the one size theme/studio.css gives it. Real components on a connection
// whose info names a viewer; deterministic component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioGraphDocument, StudioInfo } from "@omega/studio-protocol/client";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeployAction } from "../app/DeployAction.js";
import { BreakpointDots, BreakpointsScope, useEntryBreakpoints } from "../breakpoints/Breakpoints.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { Composer as RunComposer } from "../input/Composer.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { RunOptionsSheet } from "../run-options/RunOptionsSheet.js";
import { Composer as ChatComposer } from "./Composer.js";
import { Transcript } from "./Transcript.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "deploy"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: null, name: "Support", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 0, available: 0 }, issues: [],
  nodes: ["input", "final"].map((id) => ({ id, localId: id, parentId: null, depth: 0, kind: "tool", label: id, description: null, config: null, fingerprint: id, subgraph: null })),
  edges: [{ id: "e", localId: "e", parentId: null, source: "input", target: "final", kind: null, label: null, condition: null, config: null }]
};
const sam: StudioCaller = { name: "Sam Viewer", kind: "user", may: [] };
const noop = () => undefined;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); window.localStorage.clear(); });

const messages = [
  { role: "user", turn: "turn_1", text: "Refund order A-1001" },
  { role: "agent", turn: "turn_1", runId: "run_1", status: "succeeded", text: "Refunded.", error: null, toolCalls: [] },
  { role: "user", turn: "turn_2", text: "And A-1002?" },
  { role: "agent", turn: "turn_2", runId: "run_2", status: "succeeded", text: "Refunded too.", error: null, toolCalls: [] }
] as never[];
function Thread(): ReactElement {
  return <>
    <Transcript messages={messages} navigation={messages.map(() => ({ choices: [], index: 0 }))} title="Support" loading={false} showTools={false} actions
      onChoose={noop} onEdit={noop} onRetry={noop} />
    <ChatComposer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={noop} />
  </>;
}
function Map(): ReactElement {
  const value = useEntryBreakpoints({ entryId: "support", graph, liveRunId: undefined, selectedNodeId: "final" });
  return <BreakpointsScope value={value}><BreakpointDots nodeId="final" name="Final" /></BreakpointsScope>;
}
async function show(view: ReactElement): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(sam));
  vi.spyOn(connection.api, "send").mockImplementation(() => new Promise<never>(() => undefined));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{view}</ConnectionProvider>));
  return host;
}
/** Each visible text that says a role refused something, with the element that draws it. */
function refusalLines(page: HTMLElement): { readonly text: string; readonly element: HTMLElement }[] {
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const found: { text: string; element: HTMLElement }[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    if (text.includes("Your role can't")) found.push({ text: text.trim(), element: node.parentElement! });
  }
  return found;
}
/** Every "Your role can't run…" sentence the page says, in a line or a title. */
function runWordings(page: HTMLElement): Set<string> {
  const said = new Set(refusalLines(page).map((line) => line.text).filter((text) => text.startsWith("Your role can't run")));
  for (const element of page.querySelectorAll<HTMLElement>("[title]")) if (element.title.startsWith("Your role can't run")) said.add(element.title);
  return said;
}

describe("a viewer's thread says why running is off once", () => {
  it("shows one visible \"Your role can't …\" line for running, and Edit and Retry carry it as their title", async () => {
    const page = await show(<Thread />);
    const lines = refusalLines(page);
    expect(lines.map((line) => line.text)).toEqual([CALLER_REFUSED_REASON.run]);
    const offered = [...page.querySelectorAll<HTMLButtonElement>('[data-testid="chat-edit"], [data-testid="chat-retry"]')];
    expect(offered).toHaveLength(4);
    for (const button of offered) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe(CALLER_REFUSED_REASON.run);
    }
    expect(page.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')!.title).toBe(CALLER_REFUSED_REASON.run);
  });
});

describe("the run refusal has one wording", () => {
  it("is the same sentence in the chat composer, the Run composer, Run settings, pause points and the transcript", async () => {
    const page = await show(<>
      <Thread />
      <RunComposer entryId="support" agent="Support" schema={null} messageAgent lastInput={undefined} phase={{ kind: "idle" }} onSend={noop} onCancel={noop}
        onContinue={noop} busy={false} problem={undefined} />
      <RunOptionsSheet value={DEFAULT_RUN_OPTIONS} onDone={noop} close={noop} stateless={false} canSeed reasoning model={null} />
      <Map />
    </>);
    expect([...runWordings(page)]).toEqual([CALLER_REFUSED_REASON.run]);
  });
});

describe("every refusal line is drawn in the one refused-note style", () => {
  it("each \"Your role can't …\" line carries the shared class and no inline size", async () => {
    const page = await show(<>
      <header className="header"><DeployAction /></header>
      <ChatComposer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={noop} />
      <RunComposer entryId="support" agent="Support" schema={null} messageAgent lastInput={undefined} phase={{ kind: "idle" }} onSend={noop} onCancel={noop}
        onContinue={noop} busy={false} problem={undefined} />
      <RunOptionsSheet value={DEFAULT_RUN_OPTIONS} onDone={noop} close={noop} stateless={false} canSeed reasoning model={null} />
      <Map />
    </>);
    const lines = refusalLines(page);
    expect(lines.length).toBeGreaterThan(3);
    for (const { text, element } of lines) {
      expect(element.classList.contains("refused-note"), text).toBe(true);
      expect(element.style.fontSize, text).toBe("");
    }
  });

  it("no stylesheet gives a refusal line a size of its own: theme/studio.css's .refused-note is the one size", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..");
    const sheets = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".css"));
    const sized: string[] = [];
    for (const file of sheets) {
      const css = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/refused-(note|line)|composer-refused|ask-refused/.test(selector) || !/font-size/.test(body)) continue;
        if (file.replaceAll("\\", "/") === "theme/studio.css" && selector.trim() === ".refused-note") continue;
        sized.push(`${file}: ${selector.trim()}`);
      }
    }
    expect(sized).toEqual([]);
  });
});
