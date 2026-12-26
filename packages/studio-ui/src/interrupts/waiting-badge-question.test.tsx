// The header's waiting list names a step as its decision card does (its label, else its id in words) and quotes a tool
// step's question (workflowInterrupt), cut to 80 characters.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { WaitingBadge } from "./WaitingBadge.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { t1: { id: "t1", name: "Rent for Bergen" }, t2: { id: "t2", name: "t2" } }, runs: {} } }), useWaiting: () => ({ pending, decisions: pending, known: {}, record: () => undefined }) }));

const asked: StudioInterrupt = {
  id: "run-a:wait:ship", runId: "workflow_run_14a5cb18ffff", threadId: null, entryId: "ship", workflowId: "ship", kind: "wait", nodeId: "ship",
  label: null, key: "ship:interrupt:0", checkpointId: "cp", reason: "Tool step ship is waiting for an answer.",
  input: { question: "Which carrier for B-77?", options: ["ups", "dhl"] }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:00:00.000Z", expiresAt: null, resolution: null
};

let pending: StudioInterrupt[] = [];
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

function rows(items: StudioInterrupt[]) {
  pending = items;
  vi.stubGlobal("document", { addEventListener: () => undefined, removeEventListener: () => undefined });
  host = new ActionHost(() => createElement(WaitingBadge));
  click(host, "waiting-badge");
  const markup = renderToStaticMarkup(createElement("div", {}, host.tree)).replace(/<!-- -->/g, "");
  return {
    where: [...markup.matchAll(/class="waiting-where">([^<]*)</g)].map((match) => match[1]),
    what: [...markup.matchAll(/class="waiting-what">([^<]*)</g)].map((match) => match[1]),
    question: [...markup.matchAll(/data-testid="waiting-question"[^>]*>([^<]*)</g)].map((match) => match[1])
  };
}

describe("the waiting list's row for a tool step's question", () => {
  it("names the step in words and quotes the question", () => {
    const row = rows([asked]);
    expect(row.what).toEqual(["Ship needs an answer"]);
    expect(row.question).toEqual(["“Which carrier for B-77?”"]);
  });

  it("keeps a step's own label", () => {
    expect(rows([{ ...asked, label: "Pick a carrier" }]).what).toEqual(["Pick a carrier needs an answer"]);
  });

  it("names the chat it waits in, and the run where the chat has no name of its own", () => {
    expect(rows([{ ...asked, threadId: "t1" }]).where[0]).toMatch(/^“Rent for Bergen” · waiting /);
    host!.unmount(); host = undefined;
    expect(rows([{ ...asked, threadId: "t2" }]).where[0]).toMatch(/^run [0-9a-z]+ · waiting /);
  });

  it("cuts a long question to 80 characters", () => {
    const [quoted = ""] = rows([{ ...asked, input: `Which carrier ${"x".repeat(200)}` }]).question;
    expect(Array.from(quoted.slice(1, -1))).toHaveLength(80);
    expect(quoted.endsWith("…”")).toBe(true);
  });

  it("quotes nothing for an ordinary wait or a JSON payload", () => {
    expect(rows([{ ...asked, key: "reply" }]).question).toEqual([]);
    host!.unmount(); host = undefined;
    expect(rows([{ ...asked, input: { carrier: "ups" } }]).question).toEqual([]);
  });
});
