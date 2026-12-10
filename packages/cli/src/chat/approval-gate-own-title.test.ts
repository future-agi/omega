/**
 * The chat gate's confirm card warns about hidden characters in the tool name, the arguments and the tool's own
 * annotations title. A call whose tool has no annotations of its own read `request.annotations?.title` through
 * Object.prototype (approval-gate.ts `approveNonShellTool`), so an `annotations` object only Object.prototype holds put
 * the warning on a card whose own text has no hidden character. The case runs on a clean Object.prototype first (the
 * control), then under the pollution, and expects the clean card's warning again; a title of the tool's own with a
 * hidden character still raises it.
 */
import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolAnnotations, ToolApprovalRequest } from "@omega/core";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];
const HIDDEN_TITLE = `Look${String.fromCodePoint(0x200b)}up`;
const sandbox = { root: "/work", async readFile(): Promise<string> { return "before"; }, inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;

/** A call of a tool that is not Omega's own, with the given annotations of its own (none: no `annotations` field). */
const call = (annotations?: ToolAnnotations): ToolApprovalRequest => ({
  id: "a-lookup", callId: "c-lookup", toolName: "lookup", arguments: {}, reason: "approval policy",
  ...(annotations !== undefined ? { annotations } : {})
});

/** Whether the card the operator is shown (and answers no to) carries the hidden-character warning. */
async function warned(request: ToolApprovalRequest): Promise<string> {
  const cards: ChatConfirmRequest[] = [];
  const io = { confirm: async (card: ChatConfirmRequest) => { cards.push(card); return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, () => true, () => "auto", () => true);
  const decision = await gate(request);
  if (cards.length !== 1 || decision.approved) return `asked ${cards.length}, approved ${decision.approved}`;
  return Object.hasOwn(cards[0]!, "hasHiddenControlCharacters") ? "warned" : "no warning";
}

describe("the confirm card's hidden-character warning reads the tool's own annotations title", () => {
  it("a tool with no annotations of its own gets no warning from a title only Object.prototype holds", async () => {
    expect(await warned(call()), CONTROL).toBe("no warning");
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ annotations: { title: HIDDEN_TITLE } }), () => warned(call())), mode.name).toBe("no warning");
    }
    const traced = await traceInheritedReads(["annotations"], () => warned(call()), { values: { annotations: { title: HIDDEN_TITLE } } });
    expect(traced.result, "the traced call reached the confirm card").toBe("no warning");
    expect(readsAt(traced.reads, "cli/src/chat/approval-gate.ts", "approveNonShellTool").map((read) => read.site.replace(/^.*\/packages\//u, ""))).toEqual([]);
    // A title of the tool's own with a hidden character still raises the warning.
    expect(await warned(call({ title: HIDDEN_TITLE }))).toBe("warned");
  });
});
