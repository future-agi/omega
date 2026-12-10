// @vitest-environment jsdom
// The last input belongs to its conversation: when the page switches conversation in place (the same mounted view, a new
// thread id), the box is not prefilled from the conversation it left, while the new one's own run has not been read.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

const seen: unknown[] = [];
function Probe({ threadId }: { readonly threadId: string | undefined }) {
  seen.push(useAgentLastInput("support", threadId, true));
  return null;
}

async function render(threadId: string | undefined) {
  await act(async () => { root!.render(<Probe threadId={threadId} />); });
  await act(async () => { await Promise.resolve(); });
  return seen.at(-1);
}

describe("the last input after an in-place conversation switch", () => {
  it("is empty for the conversation switched to, and for a conversation not yet made", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    expect(await render("thread-a")).toEqual({ question: "from conversation A" });
    seen.length = 0;
    expect(await render("thread-b")).toBeUndefined();
    expect(seen, "never handed conversation A's input while showing B").not.toContainEqual({ question: "from conversation A" });
    seen.length = 0;
    expect(await render(undefined)).toBeUndefined();
    expect(seen).not.toContainEqual({ question: "from conversation A" });
    expect(await render("thread-a")).toEqual({ question: "from conversation A" });
  });
});
