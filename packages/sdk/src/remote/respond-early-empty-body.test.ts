// A waiting start that asked for an early head and got its 200 head, then a body that ends cleanly with no data (the
// chunked terminator and nothing else), is an answer this client cannot read: RemoteAgentError invalid_response with
// status 200, not a raw TypeError. A raw HTTP server sends the head and ends the body, which a fake fetch cannot do.
// No model or external API is used.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "./client.js";
import { RemoteAgentError } from "./errors.js";

const TOKEN = "empty-body-token-0123456789";
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); });

async function start(handle: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void) {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { token: TOKEN });
}

/** Sends the 200 head with the run's ids, then ends the chunked body with no data. */
const emptyAfterHead = (_request: unknown, response: import("node:http").ServerResponse) => {
  response.writeHead(200, { "content-type": "application/json", "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" });
  response.flushHeaders();
  setTimeout(() => response.end(), 20);
};

async function failure(work: () => Promise<unknown>): Promise<RemoteAgentError> {
  let thrown: unknown;
  try { await work(); } catch (error) { thrown = error; }
  expect(thrown, "the call raised nothing").toBeDefined();
  return thrown as RemoteAgentError;
}

describe("an empty body after an early head", () => {
  const starts: Array<[string, (client: ReturnType<typeof connect>) => Promise<unknown>]> = [
    ["runs.wait", (client) => client.runs.wait({ input: "hi" })],
    ["runs.wait on a thread", (client) => client.runs.wait({ input: "hi" }, { threadId: "t1" })],
    ["runs.rerun", (client) => client.runs.rerun("r0")],
    ["threads.chat.send", (client) => client.threads.chat.send("t1", "hi")]
  ];
  for (const [label, run] of starts) {
    it(`${label} raises RemoteAgentError invalid_response with status 200`, async () => {
      const client = await start(emptyAfterHead);
      const error = await failure(() => run(client));
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect([error.status, error.code]).toEqual([200, "invalid_response"]);
    });
  }

  it("onRunCreated still sees the run from the head before the empty body is reported", async () => {
    const client = await start(emptyAfterHead);
    const seen: string[] = [];
    const error = await failure(() => client.runs.wait({ input: "hi" }, { onRunCreated: ({ run_id }) => { seen.push(run_id); } }));
    expect(seen).toEqual(["r1"]);
    expect(error.code).toBe("invalid_response");
  });
});
