import { describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createConfigSafetySlashCommands } from "./config-surface.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";

// A Linux without user namespaces, where the ticket's person was: the rule cannot be kept, and every command is refused.
vi.mock("./sandbox-policy.js", async (original) => {
  const real = await original<typeof import("./sandbox-policy.js")>();
  const summary =
    "network: egress cannot be enforced here, so every command is refused (no user namespaces)";
  return {
    ...real,
    chatSandboxReceipt: (...given: Parameters<typeof real.chatSandboxReceipt>) => {
      const receipt = real.chatSandboxReceipt(...given);
      const hosts = given[2]?.egressAllowlist;
      if (hosts === undefined) return receipt;
      const network = {
        requested: "egress",
        mechanism: "none",
        enforcement: "refused",
        egressAllowlist: hosts,
        summary,
      };
      const { mountNamespace: _none, ...shell } = receipt.enforcement.shell;
      return {
        ...receipt,
        enforcement: {
          ...receipt.enforcement,
          network,
          shell: { ...shell, writeConfinement: "unenforced", mechanism: "none" },
        },
      };
    },
  };
});

describe("/sandbox and /permissions where this host cannot keep the network rule", () => {
  const run = async (line: string): Promise<string> => {
    let text = "";
    const state = createDefaultChatOperatorState();
    const env = { PATH: process.env.PATH, OMEGA_HOME: "/nonexistent-omega-home" };
    const registry = new ChatSlashRegistry().registerAll(
      createConfigSafetySlashCommands({
        io: { stdout: { write: (part: string) => ((text += part), true) }, env },
        json: false,
        buildConfigStatus: () => {
          throw new Error("not asked");
        },
        buildPermissionsStatus: () => ({
          json: false,
          workspaceRoot: "/",
          preactionDeny: false,
          deniedCommands: [],
          forbiddenPaths: [],
          tools: [],
          mcpToolNames: new Set<string>(),
          operator: operatorSnapshot(state),
          env,
        }),
        operatorState: state,
        sandboxPolicyOptions: { env, network: "egress", egressAllowlist: ["127.0.0.1"] },
      }),
    );
    expect(await registry.dispatch(line, undefined)).toBe(true);
    return text;
  };

  it("says that every command is refused, and nowhere that one asks first", async () => {
    const permissions = await run("/permissions");
    expect(permissions).toContain(
      "    Shell commands: every command is refused: this host cannot keep",
    );
    expect(permissions.match(/ {4}Shell commands: /gu)).toHaveLength(1);
    expect(permissions).toContain(
      "    Network: egress cannot be enforced here, so every command is refused",
    );
    expect(await run("/sandbox")).toContain(
      "    network          : egress cannot be enforced here, so every command is refused",
    );
  });

  it("says the same in JSON", async () => {
    const { permissions } = JSON.parse(await run("/permissions --json")) as {
      permissions: Record<string, any>;
    };
    expect(permissions.approval.shell).toMatch(/^every command is refused/u);
    expect(permissions.network).toEqual({
      requested: "egress",
      enforcement: "refused",
      allowedHosts: ["127.0.0.1"],
      commandsRefused: true,
    });
    expect(permissions.sandbox.enforcement.network.enforcement).toBe("refused");
  });
});
