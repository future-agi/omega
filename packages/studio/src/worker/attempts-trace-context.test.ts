import { describe, expect, it } from "vitest";
import { StudioRemoteAttempts, type StudioParentIpc, type StudioRemoteAttempt } from "./attempts.js";

const CONTEXT = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", sampled: true };

function fakeIpc() {
  const sent: Array<{ readonly context: object }> = [];
  const ipc = {
    handle: () => undefined,
    notify: () => undefined,
    call: async (_name: string, params: { readonly context: object }) => { sent.push(params); return { status: "succeeded" }; }
  } as unknown as StudioParentIpc;
  return { ipc, sent };
}

describe("a worker attempt reads the caller trace context only as an own field (P-POLL)", () => {
  it("never reads an inherited traceParent and sends none", async () => {
    const { ipc, sent } = fakeIpc();
    let reads = 0;
    const options = Object.create({ get traceParent() { reads += 1; return CONTEXT; } }) as StudioRemoteAttempt["options"];
    await new StudioRemoteAttempts(() => undefined).run(ipc, 1, { entryId: "entry", input: "hi", options });
    expect(reads).toBe(0);
    expect(sent[0]?.context).not.toHaveProperty("traceParent");
  });

  it("forwards an own traceParent unchanged", async () => {
    const { ipc, sent } = fakeIpc();
    const options = { traceParent: CONTEXT } as StudioRemoteAttempt["options"];
    await new StudioRemoteAttempts(() => undefined).run(ipc, 1, { entryId: "entry", input: "hi", options });
    expect(sent[0]?.context).toEqual({ traceParent: CONTEXT });
  });
});
