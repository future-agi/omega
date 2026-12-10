// @vitest-environment jsdom
// A no-schema agent's JSON box starts from the last input it ran with in this conversation only: a fresh conversation
// is never prefilled from another one's run, nor told it is "the last input".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";
import { useAgentLastInput } from "./useAgentLastInput.js";

const runs = {
  "run-a": { id: "run-a", threadId: "thread-a", entryId: "support", updatedAt: "2026-11-20T10:00:00Z" }
};
const inputs = new Map([["run-a", { question: "from conversation A" }]]);
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { runs } }) }));
const connection = {
  call: (use: (api: { getRun: (id: string) => Promise<unknown> }) => Promise<unknown>) =>
    use({ getRun: async (id) => ({ steps: [{ kind: "input", input: inputs.get(id) }] }) })
};
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection }), useOptionalConnection: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function Probe({ threadId }: { readonly threadId: string | undefined }) {
  const last = useAgentLastInput("support", threadId, true);
  return <Composer entryId={`prefill-${threadId ?? "new"}`} agent="Support" schema={null} lastInput={last} phase={{ kind: "idle" }} busy={false}
    problem={undefined} onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} />;
}

async function show(threadId: string | undefined) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Probe threadId={threadId} />); });
  await act(async () => { await Promise.resolve(); });
  const box = host.querySelector<HTMLTextAreaElement>("[data-testid=run-input]");
  const note = host.querySelector("[data-testid=input-note]")?.textContent ?? "";
  const result = { prefilled: box?.value.includes("from conversation A") === true, lastNote: note.includes("last input") };
  act(() => root?.unmount()); host.remove(); root = undefined; host = undefined;
  return result;
}

describe("a no-schema agent's JSON box", () => {
  it("is prefilled only from a run in the same conversation", async () => {
    const fresh = await show("thread-b");
    expect(fresh.prefilled, "fresh conversation prefilled").toBe(false);
    expect(fresh.lastNote, "fresh conversation says last input").toBe(false);
    const unsaved = await show(undefined);
    expect(unsaved.prefilled, "conversation not yet made prefilled").toBe(false);
    expect(unsaved.lastNote, "conversation not yet made says last input").toBe(false);
    const own = await show("thread-a");
    expect(own.prefilled, "own conversation prefilled").toBe(true);
    expect(own.lastNote, "own conversation says last input").toBe(true);
  });
});
