// `omega team stop-reply <teamId> <messageId> [--reason <text>]`: stop one agent's reply in a team room through the
// managed client, against a fake workspace server on 127.0.0.1. The account session comes from OMEGA_ACCOUNT_TOKEN and
// OMEGA_SERVER_URL, the same wiring `omega account run` uses. Asserted: the route, body, bearer and Idempotency-Key the
// server receives, the stopped and reason lines, and that a refusal prints the server's sentence and exits 1.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";

/** A fixed fake account token. Never a real credential. */
const FAKE_TOKEN = "team-stop-reply-fake-token-for-tests-only";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly idempotency: string | undefined;
  readonly body: unknown;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

let home: string;
let server: Server | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-team-stop-reply-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  await rm(home, { recursive: true, force: true });
});

async function fakeWorkspace(reply: Reply): Promise<{ readonly url: string; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        authorization: request.headers.authorization,
        idempotency: request.headers["idempotency-key"] as string | undefined,
        body: raw.length > 0 ? JSON.parse(raw) : undefined
      });
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  vi.stubEnv("OMEGA_SERVER_URL", url);
  vi.stubEnv("OMEGA_ACCOUNT_TOKEN", FAKE_TOKEN);
  return { url, seen };
}

/** Run `omega <args>` through main() and collect what it writes and the exit code it sets. */
async function omega(...args: string[]): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((stdout += chunk.toString()), true));
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += chunk.toString()), true));
  process.exitCode = undefined;
  try {
    await main(args);
  } catch (error) {
    stderr += `${(error as Error).message}\n`;
    process.exitCode ??= 1;
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return { code, stdout, stderr };
}

const RECORD = {
  schema: "omega.run-control/v1",
  scope: "thread",
  target: "conv_seat_planner",
  action: "stop_reply",
  actor: { kind: "user", display: "Nikhil" },
  at: "2026-11-30T12:00:00.000Z",
  result: { status: "applied", affected: ["task_turn_1"] }
};

function stoppedReply(reason?: string): Reply {
  const stopped = { by: "Nikhil", ...(reason !== undefined ? { reason } : {}), at: "2026-11-30T12:00:00.000Z" };
  return {
    status: 200,
    body: {
      record: { ...RECORD, ...(reason !== undefined ? { reason } : {}) },
      reply: { id: "msg_9", author: { kind: "agent", name: "Planner" }, pending: false, text: "This run stopped before it answered.", stopped }
    }
  };
}

describe("omega team stop-reply", () => {
  it("stops the reply through the room route and prints the stopped line and the reason", async () => {
    const fake = await fakeWorkspace(stoppedReply("wrong file"));

    const run = await omega("team", "stop-reply", "team_1", "msg_9", "--reason", "wrong file");

    expect(run).toEqual({ code: 0, stdout: "Stopped Planner's reply.\nReason: wrong file\n", stderr: "" });
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]).toMatchObject({
      method: "POST",
      url: "/workspace/agent-teams/team_1/messages/msg_9/stop",
      authorization: `Bearer ${FAKE_TOKEN}`,
      body: { reason: "wrong file" }
    });
    expect(fake.seen[0]!.idempotency).toMatch(/\S/);
  });

  it("prints only the stopped line when no reason was given", async () => {
    const fake = await fakeWorkspace(stoppedReply());

    const run = await omega("team", "stop-reply", "team_1", "msg_9");

    expect(run).toEqual({ code: 0, stdout: "Stopped Planner's reply.\n", stderr: "" });
    expect(fake.seen[0]!.body).toEqual({});
  });

  it("teamCommand reads --reason -h as a reason, and answers --help without a request", async () => {
    const fake = await fakeWorkspace(stoppedReply("-h"));
    const { teamCommand } = await import("./team-command.js");
    const run = async (...args: string[]) => {
      let stdout = "";
      let stderr = "";
      const sink = (append: (text: string) => void) => ({ write: (chunk: string) => (append(chunk), true) }) as unknown as NodeJS.WritableStream;
      const code = await teamCommand(args, {
        stdout: sink((text) => { stdout += text; }),
        stderr: sink((text) => { stderr += text; }),
        env: { OMEGA_ACCOUNT_TOKEN: FAKE_TOKEN, OMEGA_SERVER_URL: fake.url }
      });
      return { code, stdout, stderr };
    };

    expect(await run("stop-reply", "team_1", "msg_9", "--reason", "-h")).toEqual({ code: 0, stdout: "Stopped Planner's reply.\nReason: -h\n", stderr: "" });
    expect(fake.seen[0]!.body).toEqual({ reason: "-h" });

    const help = await run("stop-reply", "team_1", "msg_9", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("omega team stop-reply <teamId> <messageId> [--reason <text>]");
    expect(fake.seen).toHaveLength(1);
  });

  it("exits 2 on a usage error before any request", async () => {
    const fake = await fakeWorkspace(stoppedReply());

    const missing = await omega("team", "stop-reply", "team_1");
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("A team id and a message id are required");
    const unknown = await omega("team", "stop-reply", "team_1", "msg_9", "--force");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("Unknown option for omega team stop-reply: --force");
    expect(fake.seen).toHaveLength(0);
  });

  it("prints the server's refusal sentence and exits 1 on a 403", async () => {
    const sentence = "You can't stop this reply. Ask the person who posted, the team's run-as account or a team admin.";
    await fakeWorkspace({
      status: 403,
      body: { error: { code: "RUNCTL_FORBIDDEN", message: "forbidden", details: { refusal: { kind: "policy", code: "RUNCTL_FORBIDDEN", message: sentence } } } }
    });

    const run = await omega("team", "stop-reply", "team_1", "msg_9", "--reason", "wrong file");

    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(`${sentence}\n`);
  });

  it("prints the server's sentence and exits 1 on a 409", async () => {
    const sentence = "This reply already finished, so there is nothing to stop.";
    await fakeWorkspace({ status: 409, body: { error: { code: "already_settled", message: sentence } } });

    const run = await omega("team", "stop-reply", "team_1", "msg_9");

    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(`${sentence}\n`);
  });
});
