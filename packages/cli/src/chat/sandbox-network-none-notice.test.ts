import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
  type SandboxDockerProbe,
  type SandboxMountNamespaceReport,
  type SandboxNetworkNoneHostInput,
  type SandboxNetworkNoneHostReport
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createConfigSafetySlashCommands } from "./config-surface.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { chatNetworkNoneNotice, chatSandboxReceipt } from "./sandbox-policy.js";
import { formatPermissionsStatus, type ChatConfigStatusInput, type ChatPermissionsStatusInput } from "./status-formatters.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

// Lead ruling 149 (2), R1-core-sandbox-b: on a host where a local sandbox cannot hold network "none" (Ubuntu
// 24.04's default restricted user namespaces, Windows), the omega init project's shell
// commands are refused. At 841c5bb42 nothing said so before the first refused command: /sandbox --json and
// /permissions --json described only chat's own (unrestricted) network, and chat's first run was silent. Now
// both receipts carry `networkNone`, and the first-run notice states it with the fix. The host is simulated
// through the confinement probe's seam and a Docker seam.

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });
const HOLDS: SandboxNetworkNoneHostInput = {
  platform: "darwin",
  hasExecutable: () => true,
  probeDocker: () => {
    throw new Error("Docker was asked on a host that holds none");
  }
};

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-chat-149-"));
  created.push(root);
  return root;
}

function permissionsInput(root: string, json: boolean, networkHost: SandboxNetworkNoneHostInput): ChatPermissionsStatusInput {
  return {
    json, workspaceRoot: root, preactionDeny: false, deniedCommands: ["rm"], forbiddenPaths: [".env"], tools: [],
    mcpToolNames: new Set(), operator: operatorSnapshot(createDefaultChatOperatorState()), networkHost
  };
}

/** Runs one `/sandbox` line through chat's slash registry and returns what it printed. */
async function sandboxCommand(root: string, line: string, networkHost: SandboxNetworkNoneHostInput): Promise<string> {
  const buffer: string[] = [];
  const state = createDefaultChatOperatorState();
  const configStatus = (): ChatConfigStatusInput => ({
    json: false, model: "fixture-model", providerId: "fixture-provider", backend: "echo", workspaceRoot: root,
    projectId: "fixture-project", rich: false, maxRetries: 0, learningEnabled: false, preactionDeny: false,
    operator: operatorSnapshot(state), config: {}, mcpServerCount: 0, mcpToolCount: 0
  });
  const registry = new ChatSlashRegistry().registerAll(createConfigSafetySlashCommands({
    io: { stdout: { write: (value: string) => buffer.push(value) > 0 } },
    json: false,
    buildConfigStatus: configStatus,
    buildPermissionsStatus: () => permissionsInput(root, false, networkHost),
    operatorState: state,
    rich: false
  }));
  await expect(registry.dispatch(line, undefined)).resolves.toBe(true);
  return buffer.join("");
}

async function sandboxJson(root: string, networkHost: SandboxNetworkNoneHostInput): Promise<{ networkNone: SandboxNetworkNoneHostReport; enforcement: { network?: { requested: string } } }> {
  const line = (await sandboxCommand(root, "/sandbox --json", networkHost)).split("\n").find((entry) => entry.startsWith("{"))!;
  return (JSON.parse(line) as { sandbox: { networkNone: SandboxNetworkNoneHostReport; enforcement: { network?: { requested: string } } } }).sandbox;
}

function permissionsJson(root: string, networkHost: SandboxNetworkNoneHostInput): { networkNone: SandboxNetworkNoneHostReport } {
  return (JSON.parse(formatPermissionsStatus(permissionsInput(root, true, networkHost))) as { permissions: { sandbox: { networkNone: SandboxNetworkNoneHostReport } } }).permissions.sandbox;
}

describe("/sandbox --json and /permissions --json say up front whether network none holds here", () => {
  it("docker absent: not enforceable, shell commands will be refused, with the fix", async () => {
    const root = await workspace();
    const { networkNone, enforcement } = await sandboxJson(root, ubuntu(DOCKER_ABSENT));
    expect(networkNone).toMatchObject({ protocol: "omega-sandbox-network-none-host/v1", enforceable: false, backend: "refused", docker: DOCKER_ABSENT });
    expect(networkNone.fix).toBe(
      'install Docker and use a docker sandbox with "network": "none" (omega init writes one where Docker answers), ' +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network with "network": "full" in the spec'
    );
    expect(networkNone.summary).toContain("so its shell commands will be refused. Fix: install Docker and use a docker sandbox");
    expect(networkNone.summary).toContain("or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    // Chat's own commands keep the network chat's policy sets.
    expect(enforcement.network?.requested).toBe("full");
    expect(permissionsJson(root, ubuntu(DOCKER_ABSENT)).networkNone).toEqual(networkNone);
    const text = await sandboxCommand(root, "/sandbox", ubuntu(DOCKER_ABSENT));
    expect(text.split("\n").filter((line) => line.startsWith('    network "none"   : '))).toEqual([
      `    network "none"   : ${networkNone.summary.replace(/^network "none": /u, "")}`
    ]);
    const permissions = formatPermissionsStatus(permissionsInput(root, false, ubuntu(DOCKER_ABSENT)));
    expect(permissions).toContain('    Network "none": a local sandbox cannot enforce it on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts');
  });

  it("docker present: not enforceable locally, Docker holds it", async () => {
    const root = await workspace();
    const { networkNone } = await sandboxJson(root, ubuntu(DOCKER_PRESENT));
    expect(networkNone).toMatchObject({ enforceable: false, backend: "docker", docker: DOCKER_PRESENT });
    expect(networkNone.summary).toContain("Docker 29.2.1 answers here, and a docker sandbox with network \"none\" enforces it");
    expect(permissionsJson(root, ubuntu(DOCKER_PRESENT)).networkNone).toEqual(networkNone);
  });

  it("enforceable: says so, adds no line, and asks no Docker", async () => {
    const root = await workspace();
    const { networkNone } = await sandboxJson(root, HOLDS);
    expect(networkNone).toMatchObject({ enforceable: true, backend: "local", mechanism: "macos-seatbelt" });
    expect(await sandboxCommand(root, "/sandbox", HOLDS)).not.toContain('network "none"   :');
    expect(formatPermissionsStatus(permissionsInput(root, false, HOLDS))).not.toContain('Network "none":');
  });

  it("the receipt's networkNone comes from the same host probe as chatSandboxReceipt's", async () => {
    const root = await workspace();
    const fromReceipt = chatSandboxReceipt(root, [], { networkHost: ubuntu(DOCKER_ABSENT) }).networkNone;
    expect(fromReceipt).toMatchObject({ enforceable: false, backend: "refused" });
    expect(fromReceipt).toEqual((await sandboxJson(root, ubuntu(DOCKER_ABSENT))).networkNone);
  });
});

/** Never asked: the session below exits before any model turn. */
class SilentProvider implements ModelProvider {
  readonly id = "fixture-149";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("no model turn was expected");
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<ModelStreamEvent> {
    throw new Error("no model turn was expected");
  }
}

/** Chat's own shell gets its mount namespace: pinned, so these launches test the network-"none" note alone on any host (sandbox-start-line.test.ts covers the shell clause). */
const MOUNT_HOLDS: SandboxMountNamespaceReport = { enforced: true, readOnlyPaths: [], hiddenPaths: [], skipped: [] };

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

async function firstRunTranscript(networkHost: SandboxNetworkNoneHostInput): Promise<string> {
  const root = await workspace();
  const buffer: string[] = [];
  const code = await chatCommand(["--model", "fixture", "--session", "first-run-149"], {
    stdout: { write: (value: string) => buffer.push(value) > 0 },
    isTty: true,
    provider: new SilentProvider(),
    workspace: root,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines(["/exit"]),
    sandboxNetworkHost: networkHost,
    sandboxShellMountNamespace: () => MOUNT_HOLDS
  });
  expect(code).toBe(0);
  return buffer.join("");
}

// Spec (RL, Ready bar): "When the host cannot confine the local sandbox AND what the user turned on needs it, print exactly
// ONE line [...] Otherwise (nothing the session enabled needs it, or the host confines fine): print nothing about the
// sandbox at launch." These workspaces hold no project sandbox with network "none", so the launch prints no note; the
// paired cells that print the one line are sandbox-start-line.test.ts.
describe("chat's first-run notice, before the first command", () => {
  it("docker absent, nothing in the workspace asks for network none: no note", async () => {
    const transcript = await firstRunTranscript(ubuntu(DOCKER_ABSENT));
    expect(transcript).not.toContain('note: network "none"');
    expect(transcript).not.toContain("note: code scripts");
    expect(transcript).not.toContain("Sandbox:");
    expect(transcript).toContain("Setup is incomplete.");
    expect(transcript).toContain("Use /setup to review setup.");
  });

  it("docker present, nothing in the workspace asks for network none: no note", async () => {
    const transcript = await firstRunTranscript(ubuntu(DOCKER_PRESENT));
    expect(transcript).not.toContain('note: network "none"');
    expect(transcript).not.toContain("note: code scripts");
    expect(transcript).not.toContain("Sandbox:");
  });

  it("the notice, when a project sandbox asks for network none, names code scripts and leaves out the host-wide sysctl", () => {
    for (const host of [ubuntu(DOCKER_ABSENT), ubuntu(DOCKER_PRESENT)]) {
      const notice = chatNetworkNoneNotice(chatSandboxReceipt("/", [], { networkHost: host }).networkNone)!;
      expect(notice).toContain("note: code scripts (orchestration scripts) run with the network off");
      expect(notice).toContain("Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.");
      expect(notice).not.toMatch(/sysctl -w|sudo|host-wide/u);
    }
  });

  it("enforceable: no notice", async () => {
    const transcript = await firstRunTranscript(HOLDS);
    expect(transcript).not.toContain("note: code scripts");
    expect(transcript).toContain("Setup is incomplete.");
    expect(transcript).toContain("Use /setup to review setup.");
  });

  it("the notice is the receipt's, word for word, except the host-wide sysctl option", () => {
    const report = chatSandboxReceipt("/", [], { networkHost: ubuntu(DOCKER_ABSENT) }).networkNone;
    const notice = chatNetworkNoneNotice(report)!;
    const sysctl = report.fixParts!.options.filter((option) => option.text.includes("sysctl"));
    expect(sysctl).toHaveLength(1);
    expect(report.fix).toContain(sysctl[0]!.text);
    for (const option of report.fixParts!.options) {
      if (option === sysctl[0]) expect(notice).not.toContain(option.text);
      else expect(notice).toContain(option.text);
    }
    expect(chatNetworkNoneNotice(chatSandboxReceipt("/", [], { networkHost: HOLDS }).networkNone)).toBeUndefined();
  });
});

/** Starts the full-screen chat's live controller (the default for a person in a terminal) and returns its messages. */
async function tuiStartMessages(networkHost: SandboxNetworkNoneHostInput): Promise<TuiMessage[]> {
  const root = await workspace();
  const messages: TuiMessage[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const controller: ChatTuiController = createLiveTuiController({
    io: { provider: new SilentProvider(), memory: new InMemoryMemoryStore(), workspace: root, sandboxNetworkHost: networkHost, sandboxShellMountNamespace: () => MOUNT_HOLDS },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: root
  });
  try {
    await controller.start(handlers);
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  return messages;
}

describe("the full-screen chat's first run, before the first command", () => {
  it("docker absent, nothing in the workspace asks for network none: no system message about it", async () => {
    const messages = await tuiStartMessages(ubuntu(DOCKER_ABSENT));
    expect(messages.some((message) => message.id === "sys-network-none")).toBe(false);
    expect(messages.some((message) => message.text.includes("note: code scripts"))).toBe(false);
  }, 30_000);

  it("docker present, nothing in the workspace asks for network none: no system message about it", async () => {
    const messages = await tuiStartMessages(ubuntu(DOCKER_PRESENT));
    expect(messages.some((message) => message.id === "sys-network-none")).toBe(false);
    expect(messages.some((message) => message.text.includes("note: code scripts"))).toBe(false);
  }, 30_000);

  it("enforceable: no notice", async () => {
    const messages = await tuiStartMessages(HOLDS);
    expect(messages.some((message) => message.id === "sys-network-none")).toBe(false);
    expect(messages.some((message) => message.text.includes("note: code scripts"))).toBe(false);
  }, 30_000);
});
