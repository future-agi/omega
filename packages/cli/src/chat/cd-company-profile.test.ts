/**
 * `/cd` starts the chat again in another folder. A permission profile that managed settings chose is chosen by them again
 * there: its network rule holds as at the start, and the same line on stderr says so. One that the person named goes along.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";

const roots: string[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const HOST = "registry.example.com";
const FULL = ["--sandbox-network", "full"];
const provider: ModelProvider = {
  id: "fixture-cd-company-profile",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model turn was expected");
  },
};

interface Folders {
  readonly from: string;
  readonly to: string;
  readonly env: NodeJS.ProcessEnv;
  /** Writes the managed settings: the profile they choose for a chat that names none. */
  readonly choose: (name: string | undefined) => Promise<void>;
}

async function folders(chosen: string): Promise<Folders> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-cd-company-"));
  roots.push(root);
  const [home, from, to] = [
    path.join(root, "home"),
    path.join(root, "from"),
    path.join(root, "to"),
  ];
  for (const folder of [home, from, to]) await mkdir(folder);
  const env = { PATH: process.env["PATH"], HOME: root, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  const profiles = {
    off: { mode: "default", sandboxNetwork: "off" },
    list: { mode: "default", sandboxNetwork: "allowlist", egressAllowlist: [HOST] },
  };
  await writeFile(path.join(home, "permission-profiles.json"), JSON.stringify({ profiles }));
  for (const workspaceRoot of [from, to])
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "setup", env });
  const managed = path.join(root, "managed-settings.json");
  const choose = async (defaultPermissionProfile: string | undefined): Promise<void> => {
    await writeFile(managed, JSON.stringify({ defaultPermissionProfile }));
    setManagedSettingsSystemPathForTests(managed);
  };
  await choose(chosen);
  return { from, to, env, choose };
}

/** One chat that is given `lines`: its lines on stderr about the network, its network rule, and what `/cd --json` said. */
async function chat(
  { env }: Folders,
  workspace: string,
  args: readonly string[],
  lines: readonly string[] = [],
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await chatCommand([...args], {
    stdout: { write: (text: string) => out.push(text) > 0 },
    stderr: { write: (text: string) => err.push(text) > 0 },
    isTty: false,
    provider,
    workspace,
    env,
    memory: new InMemoryMemoryStore(),
    stdin: (async function* () {
      yield* lines;
      yield "/exit";
    })(),
  });
  expect(code).toBe(0);
  const start = evaluateChatManagedLaunchPolicy({ args, workspaceRoot: workspace, env });
  if (!start.ok) throw new Error(start.reason);
  const said = out
    .join("")
    .split("\n")
    .find((line) => line.startsWith('{"cd":'));
  const cd = said === undefined ? undefined : JSON.parse(said).cd;
  return {
    notices: err
      .join("")
      .split("\n")
      .filter((line) => line.includes("--sandbox-network")),
    network: start.sandboxPolicyOptions.network,
    hosts: start.sandboxPolicyOptions.egressAllowlist,
    moved: cd?.moved as boolean | undefined,
    detail: cd?.detail as string | undefined,
    next: (cd?.relaunch as string[] | undefined)?.slice(2) ?? [],
  };
}

describe("a permission profile that managed settings choose, with --sandbox-network full", () => {
  it.each(["off", "list", "ci-strict", "readonly"])(
    "%s keeps its network rule after /cd, and again after a second one",
    async (name) => {
      const at = await folders(name);
      const first = await chat(
        at,
        at.from,
        ["--model", "fixture", ...FULL],
        [`/cd ${at.to} --json`],
      );
      expect(first).toMatchObject({ moved: true, network: name === "list" ? "egress" : "none" });
      expect(first.notices).toEqual([
        expect.stringContaining("comes from managed settings, which choose it"),
      ]);
      const second = await chat(at, at.to, first.next, [`/cd ${at.from} --json`]);
      const third = await chat(at, at.from, second.next);
      for (const { notices, network, hosts } of [second, third])
        expect({ notices, network, hosts }).toEqual({
          notices: first.notices,
          network: first.network,
          hosts: first.hosts,
        });
    },
    60_000,
  );

  it("keeps it when a saved chat is opened again", async () => {
    const at = await folders("off");
    const { next, notices } = await chat(
      at,
      at.from,
      ["--model", "fixture", ...FULL],
      [`/cd ${at.to} --json`],
    );
    const saved = next[next.indexOf("--session") + 1]!;
    for (const open of [["--continue"], ["--session", saved]]) {
      const again = await chat(at, at.to, ["--model", "fixture", ...open, ...FULL]);
      expect(again).toMatchObject({ notices, network: "none" });
      const here = await chat(at, at.to, ["--model", "fixture", ...FULL], [`/resume ${saved}`]);
      expect(here).toMatchObject({ notices, network: "none" });
    }
  }, 60_000);

  it("a profile that the person named, at the start or in the chat, goes along by its name", async () => {
    const at = await folders("list");
    const named = ["--permission-profile", "off"];
    const typed = await chat(
      at,
      at.from,
      ["--model", "fixture", ...named, ...FULL],
      [`/cd ${at.to} --json`],
    );
    const chosen = await chat(
      at,
      at.from,
      ["--model", "fixture"],
      ["/permission-profile use off", `/cd ${at.to} --json`],
    );
    for (const { moved, next } of [typed, chosen]) {
      expect(moved).toBe(true);
      expect(next.join(" ")).toContain(named.join(" "));
    }
    expect(await chat(at, at.to, typed.next)).toMatchObject({ notices: [], network: "full" });
    expect(await chat(at, at.to, chosen.next)).toMatchObject({ notices: [], network: "none" });
  }, 60_000);

  it("the chat stays where managed settings no longer choose its profile", async () => {
    const at = await folders("off");
    for (const now of ["list", undefined]) {
      await at.choose("off");
      const lines = (async function* () {
        await at.choose(now);
        yield `/cd ${at.to} --json`;
        yield "/exit";
      })();
      const out: string[] = [];
      await chatCommand(["--model", "fixture", ...FULL], {
        stdout: { write: (text: string) => out.push(text) > 0 },
        stderr: { write: () => true },
        isTty: false,
        provider,
        workspace: at.from,
        env: at.env,
        memory: new InMemoryMemoryStore(),
        stdin: lines,
      });
      expect(out.join("")).toContain(
        "do not choose the permission profile of this chat, off, any more",
      );
      expect(out.join("")).not.toContain('"moved":true');
    }
  }, 60_000);
});
