import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, MACOS_SEATBELT_EXECUTABLE, type SandboxConfinementReport, type SandboxTempDirectoryReport } from "@omega/core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createConfigSafetySlashCommands } from "./config-surface.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { formatPermissionsStatus, type ChatConfigStatusInput, type ChatPermissionsStatusInput } from "./status-formatters.js";

// Verify of lane R1-core-sandbox, HIGH-1: chat's `/sandbox` and `/permissions` receipt re-resolved the shell
// plan by hand. Once LocalSandbox stopped admitting the shared temp tree (L05-F05), the receipt still said a
// confined command could write os.tmpdir(), /tmp and /var/tmp, which the kernel refuses, and it had no network
// line. The receipt is now read from a LocalSandbox built from chat's own policy.

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-chat-receipt-"));
  created.push(root);
  return root;
}

/** Chat's sandbox for `root`, after one command, as the session builds it. */
async function chatSandboxAfterOneCommand(root: string): Promise<LocalSandbox> {
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  sandboxes.push(sandbox);
  await sandbox.run({ command: process.execPath, args: ["-e", ""] });
  return sandbox;
}

function permissionsInput(root: string, json: boolean): ChatPermissionsStatusInput {
  return {
    json,
    workspaceRoot: root,
    preactionDeny: false,
    deniedCommands: ["rm"],
    forbiddenPaths: [".env"],
    tools: [],
    mcpToolNames: new Set(),
    operator: operatorSnapshot(createDefaultChatOperatorState())
  };
}

/** Runs one `/sandbox` command through chat's slash registry and returns what it printed. */
async function sandboxCommand(root: string, line: string): Promise<string> {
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
    buildPermissionsStatus: () => permissionsInput(root, false),
    operatorState: state,
    rich: false
  }));
  await expect(registry.dispatch(line, undefined)).resolves.toBe(true);
  return buffer.join("");
}

async function sandboxJson(root: string): Promise<{ enforcement: SandboxConfinementReport; tempDirectory?: SandboxTempDirectoryReport }> {
  const line = (await sandboxCommand(root, "/sandbox --json")).split("\n").find((entry) => entry.startsWith("{"))!;
  return (JSON.parse(line) as { sandbox: { enforcement: SandboxConfinementReport; tempDirectory?: SandboxTempDirectoryReport } }).sandbox;
}

describe("chat's sandbox receipt is the plan its sandbox enforces", () => {
  it("/sandbox --json has the network line, shell write roots and kernel rules of chat's sandbox after a command", async () => {
    const root = await workspace();
    const { enforcement } = await sandboxJson(root);
    const sandbox = await chatSandboxAfterOneCommand(root);
    const enforced = sandbox.describeConfinement();
    expect(enforcement.network?.requested).toBe("full");
    expect(enforcement.network).toEqual(enforced.network);
    // The one root the receipt cannot name: the temp directory that sandbox's own first command made.
    const own = sandbox.describeTempDirectory().path;
    const ownCanonical = own === undefined ? undefined : await realpath(own);
    expect(enforcement.shell.writableRoots).toEqual(enforced.shell.writableRoots.filter((entry) => entry !== ownCanonical));
    expect(enforcement.shell.kernelRules).toEqual(enforced.shell.kernelRules);
    expect(enforcement.shell.writeConfinement).toBe(enforced.shell.writeConfinement);
  });

  it.runIf(SEATBELT)("names the session's temp directory instead of the shared ones a confined command cannot write (macOS)", async () => {
    const root = await workspace();
    const { enforcement, tempDirectory } = await sandboxJson(root);
    expect(enforcement.shell.writeConfinement).toBe("enforced");
    for (const shared of [tmpdir(), "/tmp", "/var/tmp"]) {
      expect(enforcement.shell.writableRoots).not.toContain(await realpath(shared));
    }
    expect(tempDirectory).toMatchObject({ mode: "private", parent: path.resolve(tmpdir()), variables: ["TMPDIR", "TMP", "TEMP"] });
    const text = await sandboxCommand(root, "/sandbox");
    expect(text).toContain(`shell writes     : confined by macos-seatbelt to ${await realpath(root)}, plus a temp directory of the session's own under ${path.resolve(tmpdir())} ($TMPDIR)`);
    expect(text).toContain("    network          : full (not restricted)");
    // What the receipt leaves out, the kernel refuses: a chat command cannot write /tmp itself.
    const probe = path.join("/tmp", `omega-chat-receipt-${process.pid}-${Date.now()}`);
    const sandbox = await chatSandboxAfterOneCommand(root);
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", `echo x > ${probe}`] });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Operation not permitted");
    expect(existsSync(probe)).toBe(false);
  });

  it("/sandbox names the project's folder for build caches before a command has made it", async () => {
    const root = "/somewhere/project";
    vi.stubEnv("XDG_CACHE_HOME", "/somewhere/cache");
    onTestFinished(() => void vi.unstubAllEnvs());
    const { enforcement } = await sandboxJson(root);
    if (enforcement.shell.writeConfinement !== "enforced") return;
    const text = await sandboxCommand(root, "/sandbox");
    expect(text).toMatch(/shell writes {5}: confined by \S+ to \S+, \/somewhere\/cache\/omega\/builds\/project-[0-9a-f]{16} \(what build tools download\), plus a temp directory/u);
  });

  it("/permissions --json carries the same receipt as /sandbox --json", async () => {
    const root = await workspace();
    const fromSandbox = await sandboxJson(root);
    const permissions = (JSON.parse(formatPermissionsStatus(permissionsInput(root, true))) as {
      permissions: { sandbox: { enforcement: SandboxConfinementReport; tempDirectory?: SandboxTempDirectoryReport } };
    }).permissions.sandbox;
    expect(permissions.enforcement.network?.requested).toBe("full");
    expect(permissions.enforcement).toEqual(fromSandbox.enforcement);
    expect(permissions.tempDirectory?.mode).toBe("private");
    expect(permissions.tempDirectory).toEqual(fromSandbox.tempDirectory);
  });
});
it("/permissions says that the host's Unix sockets are open to a command exactly where chat's sandbox leaves them open", async () => {
  const root = await workspace();
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  sandboxes.push(sandbox);
  const open = sandbox.describeConfinement().shell.unixSockets === "open";
  expect(formatPermissionsStatus(permissionsInput(root, false)).includes("the host's Unix sockets are open to a command")).toBe(open);
});
