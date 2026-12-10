import type { JsonValue } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { addRunTurns, CHAT_EDITS, CHAT_SCOPE, matchingChatEdits } from "./chat-messages-state.js";

const state = (text: string) => ({ input: text, nodes: { echo: { id: `answer-${text}`, agentId: "echo", content: text } } });
const human = (id: string, content: string) => ({ type: "human", id, content });

it("retains a generated message edit when copy replaces each exact run id", () => {
  const prior = addRunTurns([], state("first"), "root");
  const before = addRunTurns(prior, state("second"), "next");
  const edits = matchingChatEdits(before, [human("root:input-0", "changed"), human("next:input-0", "second")]);
  expect(edits).toHaveLength(1);
  const checkpoint = { ...state("second"), steps: [{ metadata: { [CHAT_EDITS]: edits, [CHAT_SCOPE]: "next" } }] };
  const ids = new Map([["root", "copy-root"], ["next", "copy-next"]]);
  const copied = JSON.parse(JSON.stringify(checkpoint, (_key, value: unknown) => typeof value === "string" ? ids.get(value) ?? value : value)) as JsonValue;
  const copyPrior = addRunTurns([], state("first"), "copy-root");
  expect(addRunTurns(copyPrior, copied, "copy-next")).toEqual([
    human("copy-root:input-0", "changed"), prior[1], human("copy-next:input-0", "second"), before[3]
  ]);
  const explicitPrior = [human("copy-root:input-0", "client text")];
  expect(addRunTurns(explicitPrior, copied, "copy-next")[0]).toEqual(explicitPrior[0]);
});

it("uses the checkpoint's input scope after pruning an intermediate fork", () => {
  const before = addRunTurns([], state("first"), "root");
  const edits = matchingChatEdits(before, [human("root:input-0", "changed")]);
  const metadata = { [CHAT_EDITS]: edits, [CHAT_SCOPE]: "root" };
  expect(addRunTurns([], { ...state("first"), steps: [{ metadata }] }, "pruned-parent")[0]).toEqual(human("root:input-0", "changed"));
  const changedRole = { ...state("first"), input: { messages: [{ role: "system", content: "policy" }] }, steps: [{ metadata }] };
  expect(addRunTurns([], changedRole, "pruned-parent")[0]).toEqual({ type: "system", id: "root:input-0", content: "policy" });
});
