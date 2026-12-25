// `/sandbox` and `/permissions` report the sandbox this session runs with: the network rule of the flag or of the profile
// the chat was started with, not the default of a chat.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  createDefaultChatOperatorState,
  operatorSnapshot,
  type ChatPermissionMode,
} from "./operator-state.js";
import type { ChatSandboxPolicyOptions } from "./sandbox-policy.js";
import { formatPermissionsStatus, REFUSED_SHELL_GATE } from "./status-formatters.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const provider: ModelProvider = {
  id: "fixture-network-receipt",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model turn was expected");
  },
};

/** A workspace and an Omega home whose profile `team` allows one host. */
async function setup(): Promise<{ workspace: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-network-receipt-"));
  roots.push(root);
  const workspace = path.join(root, "work");
  const home = path.join(root, "home");
  await mkdir(workspace);
  await mkdir(home);
  await writeFile(
    path.join(home, "permission-profiles.json"),
    JSON.stringify({
      profiles: {
        team: {
          mode: "default",
          sandboxNetwork: "allowlist",
          egressAllowlist: ["registry.example.com"],
        },
      },
    }),
  );
  return {
    workspace,
    env: { PATH: process.env["PATH"], HOME: root, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" },
  };
}

/** What a line-mode chat started with `args` prints for `commands`. */
async function lineMode(args: readonly string[], commands: readonly string[]): Promise<string> {
  const { workspace, env } = await setup();
  const out: string[] = [];
  const code = await chatCommand(
    ["--model", "fixture", "--session", "network-receipt", "--trust-directory", "trusted", ...args],
    {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: () => true },
      isTty: false,
      provider,
      workspace,
      env,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        yield* [...commands, "/exit"];
      })(),
    },
  );
  expect(code).toBe(0);
  return out.join("");
}

/** The last message a full-screen chat started with `args` shows for `command`. */
async function fullScreen(
  args: readonly string[],
  command: string,
  marker: string,
): Promise<string> {
  const { workspace, env } = await setup();
  const texts: string[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => texts.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
    args: ["--model", "fixture", "--no-society-auto", ...args],
    workspaceRoot: workspace,
  });
  try {
    await controller.start(handlers);
    controller.dispatchSlash!(command);
    await vi.waitFor(() => expect(texts.some((text) => text.includes(marker))).toBe(true), {
      timeout: 10_000,
    });
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  return texts.filter((text) => text.includes(marker)).at(-1)!;
}

interface NetworkReceipt {
  readonly requested: string;
  readonly egressAllowlist?: readonly string[];
}
const RULE = expect.objectContaining({
  requested: "egress",
  egressAllowlist: ["registry.example.com"],
}) as NetworkReceipt;

describe("the network rule in /sandbox and /permissions", () => {
  it("is the profile's in a line-mode chat, as text and as JSON", async () => {
    const out = await lineMode(
      ["--permission-profile", "team"],
      ["/sandbox --json", "/permissions --json", "/sandbox", "/permissions"],
    );
    const json = out
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, any>);
    expect(
      json.map(
        (entry) =>
          entry["sandbox"]?.enforcement?.network ??
          entry["permissions"]?.sandbox?.enforcement?.network,
      ),
    ).toEqual([RULE, RULE]);
    expect(out).toMatch(/ {4}network {10}: [^\n]*egress/u);
    expect(out).toMatch(/ {4}Network: [^\n]*egress/u);
    expect(out).not.toContain("full (not restricted)");
  }, 60_000);

  it("is the flag's in a line-mode chat", async () => {
    const out = await lineMode(["--sandbox-network", "off"], ["/permissions --json"]);
    const line = out.split("\n").find((entry) => entry.startsWith("{"))!;
    expect(
      (JSON.parse(line) as Record<string, any>)["permissions"].sandbox.enforcement.network
        .requested,
    ).toBe("none");
  }, 60_000);

  it("is the profile's in a full-screen chat", async () => {
    expect(
      await fullScreen(["--permission-profile", "team"], "/sandbox", "network          :"),
    ).toMatch(/network {10}: [^\n]*egress/u);
  }, 60_000);
});

describe("/permissions where the sandbox starts no command", () => {
  const permissions = async (
    options: ChatSandboxPolicyOptions,
    mode: ChatPermissionMode,
    json: boolean,
  ): Promise<string> => {
    const { workspace } = await setup();
    return formatPermissionsStatus({
      json,
      workspaceRoot: workspace,
      preactionDeny: false,
      deniedCommands: ["rm"],
      forbiddenPaths: [".env"],
      tools: [],
      mcpToolNames: new Set(),
      operator: { ...operatorSnapshot(createDefaultChatOperatorState()), permissionMode: mode },
      sandboxPolicyOptions: options,
    });
  };

  it("says that every command is refused, in each mode, exactly where the network rule cannot be kept", async () => {
    for (const mode of ["default", "full-access"] as const) {
      const status = (
        JSON.parse(await permissions({ network: "none", env: {} }, mode, true)) as Record<
          string,
          any
        >
      )["permissions"];
      const refused = status.sandbox.enforcement.network.enforcement === "refused";
      expect(status.approval.shell === REFUSED_SHELL_GATE).toBe(refused);
      expect(
        (await permissions({ network: "none", env: {} }, mode, false)).includes(
          `    Shell commands: ${REFUSED_SHELL_GATE}\n`,
        ),
      ).toBe(refused);
    }
  });

  it("adds no network row to a chat with full network", async () => {
    expect(await permissions({ env: {} }, "default", false)).not.toContain("    Network: ");
  });
});
