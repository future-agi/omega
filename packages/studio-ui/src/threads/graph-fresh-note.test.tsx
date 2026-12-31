// A message typed in Graph's message box also starts fresh (a run on the conversation, not its next chat message) when
// a pause point is set, a run option differs from its default, or the agent declares an input schema: Graph says so
// before Run whenever the conversation has earlier messages, in any input mode.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer } from "../input/Composer.js";
import { startsFreshRun } from "./run-target.js";

const thread = { kind: "thread", threadId: "thread_1" } as const;
const noted = (html: string) => html.includes('data-testid="run-fresh-note"');
const composer = (extra: Record<string, unknown>) => renderToStaticMarkup(
  <Composer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: "idle" }} busy={false} problem={undefined}
    onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} earlierMessages={true} messageAgent={true} {...extra} />
);

describe("a Graph message that falls back to a fresh run", () => {
  it("is told apart by the same rule that sends it", () => {
    expect(startsFreshRun("Where is my order?", thread, { chat: true })).toBe(false);
    expect(startsFreshRun("Where is my order?", thread, { chat: true, breakpoints: { before: ["lookup"], after: [] } })).toBe(true);
    expect(startsFreshRun("Where is my order?", thread, { chat: true, policy: { maxSteps: 3 } as never })).toBe(true);
    expect(startsFreshRun({ message: "Where is my order?" }, thread, { chat: true })).toBe(true);
    // Not a chat agent, or no conversation: there are no earlier messages to miss.
    expect(startsFreshRun({ order: "A-1001" }, thread, {})).toBe(false);
    expect(startsFreshRun({ order: "A-1001" }, { kind: "stateless" }, { chat: true })).toBe(false);
  });
  it("is said in the message box before Run when the run would start fresh", () => {
    expect(noted(composer({})), "plain message").toBe(false);
    expect(noted(composer({ startsFresh: () => true })), "message with a pause point").toBe(true);
    expect(noted(composer({ startsFresh: () => true, earlierMessages: false })), "no earlier messages").toBe(false);
  });
  it("is said for an agent with a declared input schema, whose message box sends an object", () => {
    const schema = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };
    expect(noted(composer({ schema })), "schema message").toBe(true);
  });
  it("is not said for an agent whose schema is a plain text: its form sends the chat's next message", () => {
    const starts = (input: unknown) => startsFreshRun(input, thread, { chat: true });
    const text = { schema: { type: "string", minLength: 1 }, lastInput: "Where is my order?" };
    expect(noted(composer({ ...text, startsFresh: starts })), "text").toBe(false);
    expect(noted(composer({ ...text, startsFresh: (input: unknown) => startsFreshRun(input, thread, { chat: true, policy: { maxSteps: 3 } as never }) })), "with a run option").toBe(true);
    expect(noted(composer({ schema: { type: "object", properties: { order: { type: "string" }, days: { type: "number" } } }, startsFresh: starts })), "fields").toBe(true);
  });
});
