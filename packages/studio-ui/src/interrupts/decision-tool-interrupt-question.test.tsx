// A wait raised by workflowInterrupt({ question, ...rest }) inside a tool step: the card shows the question in words, the
// payload's other fields as a quiet list beneath it, and starts its answer box empty with a placeholder. Any other
// payload keeps its indented JSON; an ordinary wait's box keeps its empty JSON object.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { DecisionCard } from "./DecisionCard.js";

const asked: StudioInterrupt = {
  id: "run-a:wait:ship", runId: "run-a", threadId: null, entryId: "ship", workflowId: "ship", kind: "wait", nodeId: "ship", label: null,
  key: "ship:interrupt:0", checkpointId: "cp", reason: "Tool step ship is waiting for an answer.",
  input: { question: "Which carrier for B-77?", options: ["ups", "dhl"] }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:00:00.000Z", expiresAt: null, resolution: null
};
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const card = (item: StudioInterrupt) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <DecisionCard interrupt={item} asker="Ship" view={undefined} title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} />
  </ConnectionProvider>
);
const question = (html: string) => /data-testid="decision-question-text"[^>]*>([^<]*)</.exec(html)?.[1];
const fields = (html: string) => [...(/data-testid="decision-question-fields"[^>]*>(.*?)<\/ul>/.exec(html)?.[1] ?? "").matchAll(/<li>(.*?)<\/li>/g)]
  .map((match) => match[1]!.replace(/<!-- -->/g, ""));
const raw = (html: string) => /<textarea[^>]*data-testid="answer-raw"[^>]*>([^<]*)<\/textarea>/.exec(html);

describe("the question of a wait raised by workflowInterrupt()", () => {
  it("shows an object's question field as words, not JSON, with its other fields listed beneath", () => {
    const html = card(asked);
    expect(question(html)).toBe("Which carrier for B-77?");
    expect(html).not.toContain("&quot;question&quot;");
    expect(fields(html)).toEqual(["options: ups, dhl"]);
  });

  it("reads ask when there is no string question field, and lists objects as compact JSON", () => {
    const html = card({ ...asked, input: { question: 7, ask: "Refund 40 USD?", order: { id: "A-1" } } });
    expect(question(html)).toBe("Refund 40 USD?");
    expect(fields(html)).toEqual(["question: 7", "order: {&quot;id&quot;:&quot;A-1&quot;}"]);
  });

  it("shows a string payload as it is, with no list", () => {
    const html = card({ ...asked, input: "Proceed with the refund?" });
    expect(question(html)).toBe("Proceed with the refund?");
    expect(html).not.toContain('data-testid="decision-question-fields"');
  });

  it("shows any other payload as indented JSON", () => {
    const html = card({ ...asked, input: { carrier: "ups" } });
    expect(html).toMatch(/<pre[^>]*data-testid="decision-question-text"/);
    expect(question(html)).toContain("&quot;carrier&quot;: &quot;ups&quot;");
    expect(card({ ...asked, input: ["ups", "dhl"] })).toMatch(/<pre[^>]*data-testid="decision-question-text"/);
  });

  it("cuts a long question at 600 characters and a long field value short", () => {
    const html = card({ ...asked, input: { question: "q".repeat(3000), note: "n".repeat(500) } });
    expect(Array.from(question(html) ?? "")).toHaveLength(600);
    expect(question(html)?.endsWith("…")).toBe(true);
    const [note] = fields(html);
    expect(note?.startsWith("note: n")).toBe(true);
    expect(note?.endsWith("…")).toBe(true);
    expect(note!.length).toBeLessThan(120);
  });

  it("lists at most six other fields, then how many more", () => {
    const input = Object.fromEntries([["question", "Which?"], ...Array.from({ length: 9 }, (_, index) => [`f${index}`, index])]);
    const listed = fields(card({ ...asked, input }));
    expect(listed).toHaveLength(7);
    expect(listed.at(-1)).toBe("3 more fields");
  });
});

describe("the answer box of a wait raised by workflowInterrupt()", () => {
  it("starts empty, with a placeholder", () => {
    const box = raw(card(asked));
    expect(box?.[1]).toBe("");
    expect(box?.[0]).toContain('placeholder="Type an answer in words or as JSON."');
  });

  it("keeps an ordinary wait's box as it was: an empty JSON object, no placeholder", () => {
    const box = raw(card({ ...asked, key: "customer-reply" }));
    expect(box?.[1]).toBe("{}");
    expect(box?.[0]).not.toContain("placeholder=");
  });
});
