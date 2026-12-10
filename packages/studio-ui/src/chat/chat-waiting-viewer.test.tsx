// A waiting Omega Agents turn under a caller whose list refuses running (a viewer): a decision resumes the run, so the chat's
// waiting line asks him for none. It says, in one plain sentence, that the run waits for someone who can decide, with the run
// ability's one reason (caller-may.ts) and a neutral "See the request" that only opens the Graph view to look. An editor (the list
// allows running) keeps the line that asks for the decision. Real ChatView on a connection whose info names the caller;
// deterministic server rendering, not browser evidence.
import type { StudioCaller, StudioChatView, StudioInfo } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ChatView } from "./ChatView.js";

const held = vi.hoisted(() => ({ view: undefined as StudioChatView | undefined }));
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [] }) };
});
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "deploy"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const sam: StudioCaller = { name: "Sam Viewer", kind: "user", may: ["threads:create"] };
const ada: StudioCaller = { name: "Ada Editor", kind: "user", may: ["run", "threads:create"] };
const EDITOR_LINE = "Waiting for your decision on guarded calls. Approve or reject them to go on: Reject denies them and the agent carries on without them. Review request";

async function waitingLine(caller: StudioCaller): Promise<{ html: string; line: string | undefined }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  held.view = {
    protocol: "studio-chat/1", threadId: "thread_1", entryId: "assistant", leaf: "run_W", transcriptHash: "sha256:0",
    transcript: [
      { role: "user", turn: "t1", text: "Tidy the release notes" },
      { role: "agent", turn: "t1", runId: "run_W", status: "waiting", text: "", error: null, toolCalls: [] }
    ],
    navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }],
    activeRunId: null
  };
  const html = renderToStaticMarkup(
    <ConnectionProvider connection={connection}>
      <ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_W", xray: 0 }} entryId="assistant" navigate={() => undefined} theme="light"
        onThreadChange={() => undefined} title="Assistant" runnable onGraph={() => undefined} appendOnly />
    </ConnectionProvider>
  );
  const line = /data-testid="chat-waiting">(.*?)<\/p>/.exec(html)?.[1]?.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
  return { html, line };
}

describe("chat waiting line for a caller who may not decide", () => {
  it("a viewer is told the run waits for someone who can decide, with the one reason and no instruction to decide", async () => {
    const { html, line } = await waitingLine(sam);
    expect(line).toBe(`This run is waiting for someone who can approve or reject its guarded calls. ${CALLER_REFUSED_REASON.run}. See the request`);
    expect(line).not.toContain("your decision");
    expect(line).not.toContain("Approve or reject them");
    expect(html).not.toContain("Review request");
    // The one way on is a pure navigation to look at the request.
    expect(html).toContain('class="link-button">See the request</button>');
    expect(html.split(CALLER_REFUSED_REASON.run.replace("'", "&#x27;")).length - 1).toBe(1);
    expect(html).not.toContain('data-testid="run-stop"');
  });

  it("an editor keeps the line that asks for the decision", async () => {
    const { html, line } = await waitingLine(ada);
    expect(line).toBe(EDITOR_LINE);
    expect(html).toContain('class="link-button">Review request</button>');
    expect(html).not.toContain(CALLER_REFUSED_REASON.run.replace("'", "&#x27;"));
  });
});
