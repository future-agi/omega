// @vitest-environment jsdom
// A Chat reply that a reload cut off says so beside its status, with the file that began the reload, as Graph does; where
// the page cannot tell why, it says only "Interrupted".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import type { WorkerRestart } from "../drift/dev-state.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Transcript } from "./Transcript.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 18, 7, 30, seconds)).toISOString();
const dev: { restarts: WorkerRestart[]; fullHistory: boolean } = {
  restarts: [],
  fullHistory: true,
};
const read: string[] = [];
vi.mock("../drift/DevEvents.js", async (original) => ({
  ...(await original<object>()),
  useDevState: () => dev,
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<object>()),
  useLoad: (key: string | undefined) => {
    if (key?.startsWith("run-interrupted:") !== true) return { state: "loading" };
    read.push(key);
    return {
      state: "ready",
      value: { id: key.slice("run-interrupted:".length), interruptedAt: at(10) },
    };
  },
}));

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  read.length = 0;
});

async function reply(status: string): Promise<HTMLElement> {
  Element.prototype.scrollIntoView = () => undefined;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const messages = [
    { role: "user", turn: "t1", text: "Make five files" },
    { role: "agent", turn: "t1", runId: "run-1", status, text: "", toolCalls: [], error: null },
  ] as unknown as StudioChatMessage[];
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={new StudioConnection("http://127.0.0.1:4190", undefined)}>
        <Transcript
          messages={messages}
          navigation={messages.map(() => ({ choices: [], index: 0 }))}
          title="Support"
          loading={false}
          showTools={false}
          actions={false}
          onChoose={() => undefined}
          onEdit={() => undefined}
          onRetry={() => undefined}
        />
      </ConnectionProvider>,
    );
  });
  return host.querySelector<HTMLElement>("[data-testid=chat-reply-status]") ?? host;
}

describe("a reply that was cut off", () => {
  it("names the reload and the file that began it", async () => {
    dev.restarts = [
      { reason: "files", files: ["nohup.out"], from: at(0), to: at(11), withinMs: 75_000 },
    ];
    expect((await reply("interrupted")).textContent).toContain(
      "Interruptedyour code reloaded (nohup.out changed)",
    );
  });

  it("says only Interrupted where the page cannot tell", async () => {
    dev.restarts = [];
    dev.fullHistory = false;
    const status = await reply("interrupted");
    expect(status.textContent).toContain("Interrupted");
    expect(status.querySelector("[data-testid=chat-interrupted-why]")).toBeNull();
  });

  it("reads no run for a reply that ended", async () => {
    await reply("cancelled");
    expect(read).toEqual([]);
  });
});
