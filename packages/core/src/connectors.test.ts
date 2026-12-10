import { describe, expect, it } from "vitest";
import {
  OMEGA_BUILTIN_PERSONAL_TOOLS,
  OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS,
  OMEGA_GATEWAY_CHANNEL_CONNECTOR_IDS,
  compileAgentBlueprint,
  DESKTOP_CONTROL_DOCKER_REFUSAL,
  ToolRegistry,
  type ToolExecutionContext,
  createPersonalAgentKit,
  describeDesktopControlHost,
  describeSandboxNetworkNoneHost,
  getOmegaConnector,
  listOmegaConnectors,
  resolveOmegaConnectors
} from "./index.js";
import { NoopSandbox } from "./sandbox.js";

const dockerAnswers = describeDesktopControlHost({ probeDocker: () => ({ usable: true, serverVersion: "27.0.1" }), providerInstalled: () => true });
const noDocker = describeDesktopControlHost({ probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }) });

describe("Omega connectors", () => {
  it("tracks the gateway channel parity surface", () => {
    expect(OMEGA_GATEWAY_CHANNEL_CONNECTOR_IDS).toEqual([
      "channel.community-chat",
      "channel.regional-work-chat",
      "channel.workspace-chat",
      "channel.local-messenger",
      "channel.legacy-chat",
      "channel.mobile-chat",
      "channel.federated-chat",
      "channel.team-chat",
      "channel.collaboration-chat",
      "channel.self-hosted-talk",
      "channel.decentralized-relay",
      "channel.regional-bot",
      "channel.secure-signal",
      "channel.approval-chat",
      "channel.office-chat",
      "channel.global-chat",
      "channel.local-social",
      "channel.streaming-chat",
      "channel.voice-call",
      "channel.webchat",
      "channel.mobile-superapp",
      "channel.business-messaging",
      "channel.assistant-inbox",
      "channel.regional-chat",
      "channel.personal-regional-chat"
    ]);
    for (const id of OMEGA_GATEWAY_CHANNEL_CONNECTOR_IDS) {
      expect(getOmegaConnector(id)?.kind).toBe("channel");
    }
  });

  it("keeps local-operator personal-agent capabilities in the catalog", () => {
    const localOperatorIds = listOmegaConnectors({ source: "local-operator-reference" }).map((connector) => connector.id);

    expect(localOperatorIds).toEqual(
      expect.arrayContaining([
        "channel.email",
        "channel.sms",
        "tool.browser",
        "tool.terminal",
        "tool.code-execution",
        "tool.memory",
        "tool.scheduled-tasks"
      ])
    );
    expect(resolveOmegaConnectors(["tool.scheduled-tasks", "tool.subagents", "realtime.room"]).map((item) => item.kind)).toEqual([
      "automation",
      "tool",
      "realtime"
    ]);
  });

  it("makes skillpack, brain, integration, runtime, and methodology references first-class sources", () => {
    for (const source of ["skillpack-reference", "personal-memory-reference", "integration-reference", "runtime-adapter-reference", "methodology-reference", "verification-reference"] as const) {
      expect(listOmegaConnectors({ source }).length).toBeGreaterThan(0);
    }

    expect(listOmegaConnectors({ source: "skillpack-reference" }).map((connector) => connector.id)).toEqual(
      expect.arrayContaining(["tool.skills", "tool.capability-packs", "automation.agent-methodology", "workspace.local-first"])
    );
    expect(listOmegaConnectors({ source: "personal-memory-reference" }).map((connector) => connector.id)).toEqual(
      expect.arrayContaining(["tool.memory", "tool.personal-brain", "tool.capability-packs", "workspace.local-first"])
    );
    expect(listOmegaConnectors({ source: "integration-reference" }).map((connector) => connector.id)).toEqual(
      expect.arrayContaining(["tool.memory", "tool.personal-brain", "automation.personal-integrations", "workspace.local-first"])
    );
    expect(listOmegaConnectors({ source: "runtime-adapter-reference" }).map((connector) => connector.id)).toEqual(
      expect.arrayContaining(["automation.runtime-bridge"])
    );

    const defaultKit = createPersonalAgentKit({ desktopControlHost: noDocker });
    expect(defaultKit.connectors.map((connector) => connector.id)).toEqual(
      expect.arrayContaining([
        "tool.capability-packs",
        "tool.personal-brain",
        "automation.agent-methodology",
        "automation.personal-integrations",
        "automation.runtime-bridge"
      ])
    );
    // Planned tools have no executor, so they stay out of the agent's tool list and are recorded as planned.
    for (const plannedTool of ["skillpack_import", "skillpack_doctor", "memory_graph_query", "integration_fetch", "runtime_bridge_invoke", "verification_gate"]) {
      expect(defaultKit.agent.tools, plannedTool).not.toContain(plannedTool);
    }
    expect(defaultKit.agent.tools).toEqual(expect.arrayContaining(["web_search", "file_read", "terminal_exec", "memory_search", "subagent_spawn"]));
    expect(defaultKit.agent.skills).toEqual(
      expect.arrayContaining(["skillpack-governance", "brain-first-recall", "adapter-bridge-governance", "subagent-driven-development", "goal-driven-execution"])
    );
    expect(defaultKit.agent.guardrails.map((guardrail) => guardrail.id)).toEqual(
      expect.arrayContaining(["capability-pack-activation-gates", "integration-activation-gates", "runtime-bridge-activation-gates", "pack-memory-isolation"])
    );
    expect(defaultKit.bootstrapFiles.map((file) => file.path)).toEqual(expect.arrayContaining(["SKILLPACKS.md", "INTEGRATIONS.md"]));
    expect(defaultKit.agent.metadata?.omegaPersonalKit).toMatchObject({
      referenceSources: expect.arrayContaining(["skillpack-reference", "personal-memory-reference", "integration-reference", "runtime-adapter-reference", "methodology-reference", "verification-reference"]),
      capabilityPackPolicy: {
        defaultMode: "discover_review_only",
        activation: "explicit_policy_gate_required",
        requiredGates: expect.arrayContaining(["permission_diff_reviewed", "memory_seed_diff_reviewed", "eval_passed"]),
        memorySeedScope: "pack_scoped_until_reviewed",
        installTransaction: "atomic_with_rollback"
      },
      integrationPolicy: {
        defaultMode: "declared_only",
        activation: "explicit_scoped_approval_required",
        sideEffects: "blocked_until_grant",
        memoryWrites: "review_required",
        pollingOrWebhookCadence: "declared_before_enablement"
      },
      runtimeBridgePolicy: {
        defaultMode: "declared_only",
        activation: "capability_and_evidence_gate_required",
        omegaOwnsState: true
      }
    });
  });

  it("marks each entry available, partial or planned, and keeps planned tools out of a kit's agent", () => {
    for (const connector of listOmegaConnectors()) {
      expect(["available", "partial", "planned"], connector.id).toContain(connector.status);
    }
    expect(getOmegaConnector("tool.web-search")?.status).toBe("available");
    // `file_search` and `schedule_task` run only inside the CLI chat, which no package exports.
    expect(getOmegaConnector("tool.files")).toMatchObject({ status: "partial", plannedTools: ["file_search", "apply_patch"] });
    expect(getOmegaConnector("workspace.local-first")).toMatchObject({ status: "partial", tools: ["memory_search"] });
    // `@omega/computer-use-provider` exports the computer tools Desktop Control names.
    expect(getOmegaConnector("tool.desktop-control")).toMatchObject({ status: "available" });
    expect(getOmegaConnector("tool.desktop-control")?.plannedTools).toBeUndefined();
    for (const id of [
      "tool.clipboard", "tool.notifications", "tool.productivity", "tool.media-capture", "tool.devices",
      "tool.scheduled-tasks", "automation.schedule", "channel.webchat", "integration.crm"
    ]) {
      expect(getOmegaConnector(id)?.status, id).toBe("planned");
      expect(getOmegaConnector(id)?.tools ?? [], id).toEqual([]);
    }
    const planned = listOmegaConnectors({ status: "planned" });
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((connector) => connector.status === "planned")).toBe(true);

    const kit = createPersonalAgentKit({ connectors: ["tool.files", "tool.clipboard"] });
    expect(kit.agent.tools).toEqual(["file_list", "file_read", "file_write", "file_delete", "file_move"]);
    const metadata = kit.agent.metadata?.omegaConnectors as Array<{ id: string; status: string; plannedTools?: string[] }>;
    expect(metadata.find((item) => item.id === "tool.clipboard")).toMatchObject({ status: "planned", plannedTools: ["clipboard_read", "clipboard_write"] });
    const agentsMd = kit.bootstrapFiles.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(agentsMd).toContain("- tool.clipboard (planned: no package in this release exports anything behind it):");
    expect(agentsMd).toContain("- tool.files (partial: file_search, apply_patch are planned):");
    const toolsMd = kit.bootstrapFiles.find((file) => file.path === "TOOLS.md")?.content ?? "";
    expect(toolsMd).toContain("- file_read\n");
    expect(toolsMd).toContain("## Planned (no package in this release exports an executor for these)\n\n- file_search\n- apply_patch\n- clipboard_read\n- clipboard_write\n");
  });

  it("does not tell the default kit's agent to use channels, realtime or scheduling it was not given", () => {
    const kit = createPersonalAgentKit({ desktopControlHost: noDocker });
    for (const name of ["gateway_receive", "realtime_session", "schedule_task", "desktop_click"]) {
      expect(kit.agent.tools ?? [], name).not.toContain(name);
    }
    for (const text of [kit.agent.instructions ?? "", kit.agent.description ?? ""]) {
      expect(text).not.toMatch(/gateway channel|realtime|scheduled task|scheduling/i);
    }
  });

  it("puts Desktop Control in the default kit, lists its computer tools, and leaves it out when connectors omit it", () => {
    const computerTools = getOmegaConnector("tool.desktop-control")?.tools ?? [];
    expect(computerTools).toHaveLength(9);
    expect(OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS).toContain("tool.desktop-control");

    // On by default: a kit built without `connectors` carries all nine computer tools.
    const defaultKit = createPersonalAgentKit({ desktopControlHost: dockerAnswers });
    expect(defaultKit.connectors.map((connector) => connector.id)).toContain("tool.desktop-control");
    expect(defaultKit.agent.tools).toEqual(expect.arrayContaining([...computerTools]));
    const defaultToolsMd = defaultKit.bootstrapFiles.find((file) => file.path === "TOOLS.md")?.content ?? "";
    for (const tool of computerTools) expect(defaultToolsMd).toContain(`- ${tool}`);
    expect(defaultKit.desktopControl).toEqual(dockerAnswers);
    expect(defaultKit.agent.metadata?.omegaPersonalKit).toMatchObject({ desktopControl: { available: true, dockerServerVersion: "27.0.1" } });
    expect(defaultKit.desktopControlTools).toEqual([]); // the host registers the provider's real tools
    expect(defaultToolsMd).not.toContain(DESKTOP_CONTROL_DOCKER_REFUSAL);

    // Opt out: a `connectors` list without it gives no computer tools and no Desktop Control status.
    const optedOut = createPersonalAgentKit({ connectors: OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS.filter((id) => id !== "tool.desktop-control") });
    expect(optedOut.connectors.map((connector) => connector.id)).not.toContain("tool.desktop-control");
    expect((optedOut.agent.tools ?? []).filter((name) => name.startsWith("computer_"))).toEqual([]);
    expect(optedOut.bootstrapFiles.find((file) => file.path === "TOOLS.md")?.content ?? "").not.toContain("computer_");
    expect(optedOut.desktopControl).toBeUndefined();
    expect(optedOut.desktopControlTools).toBeUndefined();
    expect(optedOut.agent.metadata?.omegaPersonalKit).not.toHaveProperty("desktopControl");

    const desktopOnly = createPersonalAgentKit({ connectors: ["tool.desktop-control"], desktopControlHost: dockerAnswers });
    expect(desktopOnly.agent.tools).toEqual([...computerTools]);
  });

  it("keeps Desktop Control and its tools where Docker is missing, and says Docker is needed", () => {
    const computerTools = getOmegaConnector("tool.desktop-control")?.tools ?? [];
    const kit = createPersonalAgentKit({ desktopControlHost: noDocker });
    expect(kit.connectors.map((connector) => connector.id)).toContain("tool.desktop-control");
    expect(kit.agent.tools).toEqual(expect.arrayContaining([...computerTools]));
    expect(kit.desktopControl).toEqual(noDocker);
    expect(kit.agent.metadata?.omegaPersonalKit).toMatchObject({ desktopControl: { available: false, reason: "no docker executable on PATH" } });
    const toolsMd = kit.bootstrapFiles.find((file) => file.path === "TOOLS.md")?.content ?? "";
    expect(toolsMd).toContain(`${DESKTOP_CONTROL_DOCKER_REFUSAL}: no docker executable on PATH`);
    for (const tool of computerTools) expect(toolsMd).toContain(`- ${tool}`);
    expect(toolsMd).toContain(`## Desktop Control\n\n${noDocker.summary}. The computer_* tools stay listed; each call is refused until Desktop Control can run here.\n`);
    const agentsMd = kit.bootstrapFiles.find((file) => file.path === "AGENTS.md")?.content ?? "";
    expect(agentsMd).toMatch(/- tool\.desktop-control \(Docker is needed for Desktop Control: no docker executable on PATH\)/);
  });

  it("gives a default kit the refusal tools where Desktop Control cannot run, so every computer_* name the agent lists resolves", async () => {
    for (const host of [noDocker, describeDesktopControlHost({ probeDocker: () => ({ usable: true, serverVersion: "27.0.1" }), providerInstalled: () => false })]) {
      const kit = createPersonalAgentKit({ desktopControlHost: host });
      const names = (kit.agent.tools ?? []).filter((name) => name.startsWith("computer_"));
      expect(names).toHaveLength(9);
      expect((kit.desktopControlTools ?? []).map((tool) => tool.name)).toEqual(names);
      const registry = new ToolRegistry({ validateInput: true });
      for (const tool of kit.desktopControlTools ?? []) registry.register(tool);
      expect(() => registry.list(names)).not.toThrow();
      const result = await registry.execute("computer_click", { x: 1, y: 2 }, { runId: "r", traceId: "t", sessionId: "s", agent: kit.agent, sandbox: new NoopSandbox(), remember: async () => undefined, learn: async () => undefined } as unknown as ToolExecutionContext);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Desktop Control");
    }
  });

  it("does not ask Docker for Desktop Control when the connectors leave it out", () => {
    const local = describeSandboxNetworkNoneHost({ platform: "linux", hasExecutable: () => true, probeNamespace: () => ({ ok: true }), probeDocker: () => { throw new Error("Docker must not be asked"); } });
    const withoutDesktop = createPersonalAgentKit({ networkNoneHost: local, connectors: OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS.filter((id) => id !== "tool.desktop-control") });
    expect(withoutDesktop.desktopControl).toBeUndefined();
  });

  it("asks this host's Docker for the Desktop Control status only when the kit carries it, reusing the sandbox answer", () => {
    const viaSandbox = createPersonalAgentKit({ networkNoneHost: describeSandboxNetworkNoneHost({ platform: "linux", hasExecutable: () => true, probeNamespace: () => ({ ok: false, reason: "unshare: Operation not permitted" }), probeDocker: () => ({ usable: false, reason: "docker version did not answer: probe-from-sandbox-answer ETIMEDOUT" }) }) });
    // A reason this host's own Docker probe could not give: it came from the sandbox answer.
    expect(viaSandbox.desktopControl).toMatchObject({ available: false, reason: "docker timed out" });
    expect(JSON.stringify(viaSandbox.desktopControl)).not.toContain("probe-from-sandbox-answer");
  });

  it("maps built-in personal tooling surfaces to connector definitions", () => {
    const connectorIds = Array.from(new Set(OMEGA_BUILTIN_PERSONAL_TOOLS.map((tool) => tool.connectorId)));

    expect(resolveOmegaConnectors(connectorIds).map((connector) => connector.id)).toEqual(connectorIds);
    expect(getOmegaConnector("tool.browser")?.tools).toContain("browser_dom_query");
    // Desktop Control lists the computer tools @omega/computer-use-provider ships (its own test checks the full list).
    expect(getOmegaConnector("tool.desktop-control")?.tools).toEqual(expect.arrayContaining(["computer_screenshot", "computer_click", "computer_type", "computer_key"]));
    expect(getOmegaConnector("tool.desktop-control")?.tools).not.toEqual(expect.arrayContaining(["desktop_click"]));
    expect(getOmegaConnector("tool.productivity")?.sources).toEqual(expect.arrayContaining(["production-app-reference", "omega"]));
  });

  it("creates a local-first personal kit with connectors, workspace files, and a governed workflow", () => {
    // A simulated host where a local sandbox holds network "none", so the kit's sandbox is the local one on every
    // machine; hosts that cannot hold it are sandbox-network-templates.test.ts's.
    const holdsNone = describeSandboxNetworkNoneHost({ platform: "darwin", hasExecutable: () => true });
    const kit = createPersonalAgentKit({
      networkNoneHost: holdsNone,
      id: "my-personal-agent",
      connectors: [
        "channel.global-chat",
        "channel.community-chat",
        "tool.web-search",
        "tool.browser",
        "tool.memory",
        "tool.scheduled-tasks",
        "tool.message-send",
        "automation.approval",
        "model.chat-completions",
        "workspace.local-first"
      ]
    });

    expect(kit.agent.id).toBe("my_personal_agent");
    expect(kit.agent.tools).toEqual(expect.arrayContaining(["web_search", "browser_open", "memory_search"]));
    expect(kit.agent.tools).not.toContain("message_send");
    expect(kit.agent.tools).not.toContain("schedule_task");
    expect(kit.agent.skills).toEqual(expect.arrayContaining(["preference-learning", "approval-aware-execution", "recurring-automation"]));
    expect(kit.agent.modalities).toEqual(expect.arrayContaining(["text", "image", "audio", "file", "event"]));
    expect(kit.agent.sandbox).toMatchObject({ mode: "local", root: ".omega/workspaces/my_personal_agent", network: "none" });
    expect(kit.bootstrapFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining(["AGENTS.md", "SOUL.md", "USER.md", "TOOLS.md", "MEMORY.md", "skills/README.md", "canvas/README.md"])
    );
    expect(kit.workflow.nodes.map((node) => node.kind)).toEqual(["input", "agent", "approval", "output"]);
    expect(kit.workflow.metadata?.connectorIds).toEqual(expect.arrayContaining(["channel.global-chat", "channel.community-chat", "tool.scheduled-tasks"]));
    expect(kit.blueprint.nodes.some((node) => node.kind === "connector")).toBe(true);
    expect(kit.releaseCommands).toEqual(expect.arrayContaining([
      "omega framework bundle --spec omega.agent.json --workflow omega.workflow.json --out-dir .omega/framework/my_personal_agent --json",
      "omega framework check .omega/framework/my_personal_agent/omega.framework.json --json",
      "omega framework commands .omega/framework/my_personal_agent/omega.framework.json --script",
      "omega framework status .omega/framework/my_personal_agent/omega.framework.json --json",
      "omega release create --spec omega.agent.json --policy development --store .omega/releases.json --json"
    ]));
  });

  it("compiles connector blueprint nodes into AgentSpec capabilities and metadata", () => {
    const kit = createPersonalAgentKit({
      connectors: ["channel.global-chat", "tool.web-search", "tool.scheduled-tasks", "automation.approval", "model.chat-completions"]
    });
    const result = compileAgentBlueprint(kit.blueprint);

    expect(result.agent?.tools).toEqual(["web_search"]);
    expect(result.agent?.tools).not.toContain("gateway_receive");
    expect(result.agent?.skills).toEqual(expect.arrayContaining(["gateway-routing", "recurring-automation"]));
    expect(result.agent?.metadata?.omegaBlueprint).toEqual(
      expect.objectContaining({
        connectors: expect.arrayContaining([
          expect.objectContaining({ id: "channel.global-chat", kind: "channel" }),
          expect.objectContaining({ id: "tool.scheduled-tasks", kind: "automation" })
        ])
      })
    );
    expect(result.issues.some((issue) => issue.severity === "error")).toBe(false);
  });
});
