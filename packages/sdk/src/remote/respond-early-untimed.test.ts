// A rerun or a chat write that waits for its run has no timeout of its own, as a waiting start has none: the client's
// timeoutMs does not cut it off. A background one keeps the client's timeout. Protocol simulation only: a fake fetch,
// no server and no model.
import { describe, expect, it } from "vitest";
import { connect } from "./client.js";

const BASE = "https://agents.example.test";
const TOKEN = "respond-early-untimed-token-0123";
const RUN = { id: "r1", status: "succeeded", threadId: "t1", entryId: "echo", output: "done" };

/** A server that answers after `delayMs` and ends the request with the signal's reason when the client aborts first. */
function slowClient(delayMs: number, timeoutMs: number) {
  const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    return new Response(JSON.stringify(RUN), { status: 200, headers: { "content-type": "application/json" } });
  };
  return connect(BASE, { token: TOKEN, fetch, timeoutMs });
}

type Client = ReturnType<typeof slowClient>;
const WAITING: Array<[string, (client: Client) => Promise<unknown>]> = [
  ["runs.rerun", (client) => client.runs.rerun("r0")],
  ["threads.chat.send", (client) => client.threads.chat.send("t1", "hi")],
  ["threads.chat.edit", (client) => client.threads.chat.edit("t1", "turn1", "hi")],
  ["threads.chat.retry", (client) => client.threads.chat.retry("t1", "r0")]
];

describe("a waiting rerun and chat write are untimed", () => {
  it.each(WAITING)("%s outlasts the client's timeoutMs", async (_label, start) => {
    expect(await start(slowClient(120, 30))).toEqual(RUN);
  });

  it("a background rerun and a background chat write keep the client's timeoutMs", async () => {
    const rerun = slowClient(120, 30).runs.rerun("r0", {}, { background: true });
    await expect(rerun).rejects.toMatchObject({ name: "TimeoutError" });
    const send = slowClient(120, 30).threads.chat.send("t1", "hi", { background: true });
    await expect(send).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
