import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fleetCommand } from "./fleet-command.js";

/** Rows as a Console server sends them: what is asked for is in `approval`, its tool call in `approval.review`. */
const ROWS = [
  {
    approval: {
      id: "appr_1",
      conversationId: "conv_1",
      title: "Approve command: open_app",
      review: { kind: "tool_call", tool: "open_app" },
    },
    conversationId: "conv_1",
    taskId: "task_1",
    status: "waiting_approval",
  },
  {
    approval: { id: "appr_2", conversationId: "conv_2", title: "Keep working?" },
    conversationId: "conv_2",
    taskId: "task_2",
    status: "waiting_approval",
  },
  { id: "ap_42", runId: "run_1", status: "pending", tool: "refund" },
];

describe("omega fleet approvals list", () => {
  let server: http.Server;
  let url = "";

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ approvals: ROWS }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  const list = async (...more: string[]): Promise<string> => {
    let out = "";
    const io = {
      stdout: { write: (chunk: string | Uint8Array) => ((out += chunk.toString()), true) },
      stderr: { write: () => true },
      env: {},
    };
    expect(
      await fleetCommand(
        ["approvals", "list", "--workspace", "--url", url, "--api-key", "k", ...more],
        io,
      ),
    ).toBe(0);
    return out;
  };

  it("names each approval and its tool, or its title when no tool asks", async () => {
    expect((await list()).split("\n")).toEqual([
      "APPROVAL_ID  RUN  STATUS  TOOL",
      "appr_1  conv_1  waiting_approval  open_app",
      "appr_2  conv_2  waiting_approval  Keep working?",
      "ap_42  run_1  pending  refund",
      "",
    ]);
  });

  it("gives the id in JSON too, beside all that the server sent", async () => {
    const rows = JSON.parse(await list("--json")) as { readonly id: string }[];
    expect(rows.map((row) => row.id)).toEqual(["appr_1", "appr_2", "ap_42"]);
    expect(rows).toMatchObject(ROWS);
  });
});
