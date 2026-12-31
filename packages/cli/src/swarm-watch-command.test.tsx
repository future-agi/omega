// `omega swarm watch` against a real `omega serve` hub over HTTP: the terminal board equals the hub's own, goes on
// after the hub restarts, and its keys reach the hub.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as server from "@omega/agent-server";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SocietyBoardMember } from "@omega/studio-protocol";
import { SwarmWatchScreen } from "./chat/tui/swarm-watch-screen.js";
import { swarmCommand } from "./swarm-pools-command.js";
import { swarmWatchCommand, type SwarmWatchScreenInput } from "./swarm-watch-command.js";

const OPERATOR = "synthetic-swarm-serve-token-00000000000000000";
const TOKEN = "synthetic-swarm-token-000000000000000000000000";
const FIXTURE = fileURLToPath(
  new URL("../../agent-server/fixtures/serve-fixture", import.meta.url),
);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function hub() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-swarm-watch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const start = (port: number) =>
    server.startAgentServer({
      projectPath: FIXTURE,
      token: OPERATOR,
      port,
      storePath: path.join(dir, "runs.sqlite"),
      env: {},
    });
  let handle = await start(0);
  cleanups.push(() => handle.close());
  const { url } = handle;
  const post = async (
    route: string,
    body: object,
    token = TOKEN,
  ): Promise<Record<string, never>> => {
    const response = await fetch(`${url}/swarm/v1/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok, `${route}: ${response.status}`).toBe(true);
    return (await response.json()) as Record<string, never>;
  };
  const enqueue = (subtaskId: string) =>
    post(
      "swarms/alpha/enqueue",
      { nodeId: "team", subtaskId, kind: "society.subtask", payload: { objective: subtaskId } },
      OPERATOR,
    );
  await post("swarms", { swarmId: "alpha", token: TOKEN }, OPERATOR);
  return {
    url,
    post,
    enqueue,
    lease: (labels: object) =>
      post("lease", { swarmId: "alpha", workerId: "worker-1", labels, waitMs: 0 }),
    members: async (): Promise<readonly SocietyBoardMember[]> => {
      const response = await fetch(`${url}/swarm/v1/swarms/alpha/members`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      return ((await response.json()) as { members: readonly SocietyBoardMember[] }).members;
    },
    restart: async () => {
      const { port } = new URL(url);
      await handle.close();
      handle = await start(Number(port));
    },
  };
}

/** Runs the command at a "terminal" whose screen is the test. */
async function atTerminal(
  url: string,
  env: NodeJS.ProcessEnv,
  use: (input: SwarmWatchScreenInput) => Promise<void>,
) {
  const out: string[] = [];
  const code = await swarmWatchCommand(["--swarm", url, "--swarm-id", "alpha"], {
    env,
    isTty: true,
    retryMs: 20,
    write: (text) => out.push(text),
    open: use,
  });
  return { code, out: out.join("") };
}

const until = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { timeout: 20_000, interval: 50 });

describe("omega swarm watch against a real hub", { timeout: 90_000 }, () => {
  it("shows the hub's board with each member's pool, live and after the hub restarted", async () => {
    const swarm = await hub();
    await swarm.enqueue("first");
    const { code } = await atTerminal(swarm.url, { OMEGA_SWARM_TOKEN: TOKEN }, async (input) => {
      const screen = render(<SwarmWatchScreen {...input} onClose={() => undefined} />);
      await until(() => expect(input.model.members.size).toBe(1));
      await swarm.lease({ pool: "vms" });
      await until(() =>
        expect(input.model.members.get("team/first")).toMatchObject({
          pool: "vms",
          placement: "remote",
        }),
      );
      // A key counts only once its row is drawn, which comes after the data.
      await until(() => expect(screen.lastFrame()).toContain("▸ team team · 1 member"));
      screen.stdin.write("\r"); // open the team's row
      await until(() => expect(screen.lastFrame()).toContain("vms · remote"));
      expect(input.control).toBeUndefined();

      await swarm.restart();
      await swarm.enqueue("second");
      await until(() => expect(input.model.members.size).toBe(2));
      expect(input.connection()).toBe("live");
      const own = (members: Iterable<SocietyBoardMember>) =>
        [...members].map(({ id, status, pool }) => ({ id, status, pool }));
      expect(own(input.model.members.values())).toEqual(own(await swarm.members()));
      screen.unmount();
    });
    expect(code).toBe(0);
  });

  it("sends the board's keys to the hub when the operator's token is set", async () => {
    const swarm = await hub();
    await swarm.enqueue("first");
    await atTerminal(
      swarm.url,
      { OMEGA_SWARM_TOKEN: TOKEN, OMEGA_SERVER_API_KEY: OPERATOR },
      async (input) => {
        await until(() => expect(input.model.members.size).toBe(1));
        const { taskId } = input.model.members.get("team/first")!;
        expect(input.control!.pause(taskId!)).toBe(true);
        await until(() => expect(input.model.members.get("team/first")!.status).toBe("paused"));
        input.control!.resume(taskId!);
        await until(() => expect(input.model.members.get("team/first")!.status).not.toBe("paused"));
        await expect(
          input.control!.steer(taskId!, "look at the tests first"),
        ).resolves.toMatchObject({
          status: expect.stringMatching(/^(?:queued|delivered)$/u),
        });
      },
    );
  });

  it("prints the board once, as text and as JSON, and names a refused credential", async () => {
    const swarm = await hub();
    await swarm.enqueue("first");
    const run = async (args: readonly string[], env: NodeJS.ProcessEnv) => {
      const out: string[] = [];
      const code = await swarmCommand(
        ["watch", "--swarm", `${swarm.url}/swarm/v1/swarms/alpha`, ...args],
        { env, write: (text) => out.push(text) },
      );
      return { code, out: out.join("") };
    };
    const text = await run(["--once"], { OMEGA_SWARM_TOKEN: TOKEN });
    expect(text).toMatchObject({ code: 0, out: expect.stringContaining("Swarm alpha: 1 members") });
    const json = await run(["--once", "--json"], { OMEGA_SWARM_TOKEN: TOKEN });
    expect(JSON.parse(json.out)).toMatchObject({
      swarmId: "alpha",
      members: [{ id: "team/first" }],
    });
    const refused = await run(["--once"], { OMEGA_SWARM_TOKEN: "wrong" });
    expect(refused).toMatchObject({
      code: 2,
      out: expect.stringContaining("refused the credential"),
    });
    expect((await run(["--once"], {})).code).toBe(2);
  });

  it("gives up on a hub that does not answer when it is asked once", async () => {
    const out: string[] = [];
    const code = await swarmWatchCommand(
      ["--swarm", "http://127.0.0.1:1", "--swarm-id", "alpha", "--once"],
      {
        env: { OMEGA_SWARM_TOKEN: TOKEN },
        onceMs: 100,
        retryMs: 10,
        write: (text) => out.push(text),
      },
    );
    expect(code).toBe(1);
    expect(out.join("")).toContain("no swarm hub answered at http://127.0.0.1:1");
  });

  it("never sends the token over plain http to another machine", async () => {
    const send = vi.fn();
    const out: string[] = [];
    const code = await swarmWatchCommand(
      ["--swarm", "http://hub.example.com", "--swarm-id", "alpha"],
      {
        env: { OMEGA_SWARM_TOKEN: TOKEN },
        fetch: send,
        write: (text) => out.push(text),
      },
    );
    expect(code).toBe(2);
    expect(out.join("")).toContain("https://");
    expect(send).not.toHaveBeenCalled();
  });
});
