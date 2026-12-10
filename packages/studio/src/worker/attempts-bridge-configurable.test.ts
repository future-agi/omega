import { withBridgeConfigurable } from "@omega/studio-adapter-bridge/ambient-configurable";
import { describe, expect, it } from "vitest";
import { StudioRemoteAttempts, type StudioParentIpc, type StudioRemoteAttempt } from "./attempts.js";

function fakeIpc() {
  const sent: Array<Record<string, unknown>> = [];
  const ipc = {
    handle: () => undefined, notify: () => undefined,
    call: async (_name: string, params: Record<string, unknown>) => { sent.push(params); return { status: "succeeded" }; }
  } as unknown as StudioParentIpc;
  return { ipc, sent };
}
const attempt = { entryId: "entry", input: "hi", options: { metadata: { note: "kept" } } } as unknown as StudioRemoteAttempt;

describe("a worker attempt carries the request's configurable headers to the worker", () => {
  it("sends the ambient values beside the context, never inside the stored metadata", async () => {
    const { ipc, sent } = fakeIpc();
    await withBridgeConfigurable({ "x-user-tier": "synthetic-gold" }, () => new StudioRemoteAttempts(() => undefined).run(ipc, 1, attempt));
    expect(sent[0]).toHaveProperty("bridgeConfigurable", { "x-user-tier": "synthetic-gold" });
    expect(JSON.stringify(sent[0]?.context)).not.toContain("synthetic-gold");
  });
  it("sends nothing without ambient values", async () => {
    const { ipc, sent } = fakeIpc();
    await new StudioRemoteAttempts(() => undefined).run(ipc, 1, attempt);
    expect(sent[0]).not.toHaveProperty("bridgeConfigurable");
  });
});
