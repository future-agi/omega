import { afterEach, describe, expect, it } from "vitest";
import {
  buildSwarmCoordinatorDirective,
  buildSwarmTree,
  COORDINATOR_ORCHESTRATION_TOOLS,
  coordinatorAllowedTools,
  createSwarmCoordinatorPolicy,
  createSwarmTreeTracker,
  flattenSwarmTree,
  inferProviderFamily,
  isFastTierModelId,
  normalizeSwarmEffort,
  normalizeSwarmRole,
  parseSwarmRouteCommand,
  planSwarmRosterRoutes,
  resolveSwarmMemberRoute,
  shouldDelegateOnMainThread,
  SWARM_EFFORT_LEVELS,
  SWARM_MAX_EFFORT_WARNING,
  swarmEffortToWireValue,
  type SwarmProviderCandidate,
} from "./swarm-coordinator.js";

describe("society-coordination/swarm-coordinator", () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>)["model"];
    delete (Object.prototype as Record<string, unknown>)["effort"];
    delete (Object.prototype as Record<string, unknown>)["all"];
    delete (Object.prototype as Record<string, unknown>)["available"];
    delete (Object.prototype as Record<string, unknown>)["family"];
    delete (Object.prototype as Record<string, unknown>)["tier"];
  });

  describe("role-aware per-worker model & effort routing", () => {
    const multiProviderPool: readonly SwarmProviderCandidate[] = [
      { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
      { id: "anthropic:claude-haiku-4-5", family: "anthropic", tier: "fast" },
      { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" },
      { id: "google:gemini-2.5-flash", family: "google", tier: "fast" },
    ];

    it("defaults coordinator, architect, implementer, reviewer, verifier to Pareto high (never silently max)", () => {
      for (const role of ["coordinator", "architect", "implementer", "reviewer", "verifier"]) {
        const route = resolveSwarmMemberRoute({
          role,
          baseModel: "anthropic:claude-opus-5-6",
        });
        expect(route.effort).toBe("high");
        expect(route.effortSource).toBe("role-default");
        expect(route.tier).toBe("deep");
        expect(route.warning).toBeUndefined();
      }
    });

    it("routes researcher to medium and explorer/reader/docs to low + fast-tier pool model when configured", () => {
      const explorer = resolveSwarmMemberRoute({
        role: "explorer",
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(explorer.effort).toBe("low");
      expect(explorer.model).toBe("anthropic:claude-haiku-4-5");
      expect(explorer.modelSource).toBe("fast-tier-pool");
      expect(explorer.tier).toBe("fast");

      const reader = resolveSwarmMemberRoute({
        role: "reader",
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(reader.effort).toBe("low");
      expect(reader.model).toBe("anthropic:claude-haiku-4-5");

      const docs = resolveSwarmMemberRoute({
        role: "docs",
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(docs.effort).toBe("low");
      expect(docs.model).toBe("anthropic:claude-haiku-4-5");

      const researcher = resolveSwarmMemberRoute({
        role: "researcher",
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(researcher.effort).toBe("medium");
      expect(researcher.model).toBe("anthropic:claude-haiku-4-5");
      expect(researcher.modelSource).toBe("fast-tier-pool");
    });

    it("selects a cross-family verifier model when multiple providers are configured and falls back cleanly with 1 provider", () => {
      const verifierCross = resolveSwarmMemberRoute({
        role: "verifier",
        baseModel: "anthropic:claude-opus-5-6",
        implementerModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(verifierCross.model).toBe("openai:gpt-6.3-astra");
      expect(verifierCross.modelSource).toBe("cross-family-verifier");
      expect(verifierCross.crossFamilySelected).toBe(true);
      expect(verifierCross.effort).toBe("high");

      const verifierSingle = resolveSwarmMemberRoute({
        role: "verifier",
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: [
          { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
        ],
      });
      expect(verifierSingle.model).toBe("anthropic:claude-opus-5-6");
      expect(verifierSingle.modelSource).toBe("base");
      expect(verifierSingle.crossFamilySelected).toBe(false);
    });

    it("honors explicit override precedence: explicit > worker-override > role-override > wildcard > role-default", () => {
      const explicitWins = resolveSwarmMemberRoute({
        memberId: "worker-a",
        role: "explorer",
        model: "openai:gpt-6.3-astra",
        effort: "xhigh",
        baseModel: "anthropic:claude-opus-5-6",
        overrides: {
          "worker-a": { model: "google:gemini-2.5-flash", effort: "minimal" },
          explorer: { model: "anthropic:claude-haiku-4-5", effort: "low" },
        },
      });
      expect(explicitWins.model).toBe("openai:gpt-6.3-astra");
      expect(explicitWins.modelSource).toBe("explicit");
      expect(explicitWins.effort).toBe("xhigh");
      expect(explicitWins.effortSource).toBe("explicit");

      const workerWins = resolveSwarmMemberRoute({
        memberId: "worker-a",
        role: "explorer",
        baseModel: "anthropic:claude-opus-5-6",
        overrides: {
          "@worker-a": { model: "openai:gpt-6.3-astra", effort: "high" },
          explorer: { model: "anthropic:claude-haiku-4-5", effort: "low" },
        },
      });
      expect(workerWins.model).toBe("openai:gpt-6.3-astra");
      expect(workerWins.modelSource).toBe("worker-override");
      expect(workerWins.effort).toBe("high");
      expect(workerWins.effortSource).toBe("worker-override");

      const roleWins = resolveSwarmMemberRoute({
        memberId: "worker-b",
        role: "explorer",
        baseModel: "anthropic:claude-opus-5-6",
        overrides: {
          explorer: { model: "google:gemini-2.5-flash", effort: "off" },
          all: { effort: "medium" },
        },
      });
      expect(roleWins.model).toBe("google:gemini-2.5-flash");
      expect(roleWins.modelSource).toBe("role-override");
      expect(roleWins.effort).toBe("off");
      expect(swarmEffortToWireValue(roleWins.effort)).toBe("");
    });

    it("emits effort guardrail warning on explicit max effort and never silently inherits max onto general workers", () => {
      const explicitMax = resolveSwarmMemberRoute({
        role: "architect",
        effort: "max",
        baseModel: "anthropic:claude-opus-5-6",
      });
      expect(explicitMax.effort).toBe("max");
      expect(explicitMax.warning).toEqual(SWARM_MAX_EFFORT_WARNING);

      const generalWithMaxBase = resolveSwarmMemberRoute({
        role: "custom-helper",
        baseModel: "anthropic:claude-opus-5-6",
        baseEffort: "max",
      });
      expect(generalWithMaxBase.effort).toBe("high");
      expect(generalWithMaxBase.warning).toBeUndefined();
    });

    it("plans an entire roster with cross-family verifier aware of the implementer model", () => {
      const planned = planSwarmRosterRoutes(["manager", "researcher", "implementer", "verifier"], {
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: multiProviderPool,
      });
      expect(planned.map((r) => [r.roleName, r.model, r.effort])).toEqual([
        ["manager", "anthropic:claude-opus-5-6", "high"],
        ["researcher", "anthropic:claude-haiku-4-5", "medium"],
        ["implementer", "anthropic:claude-opus-5-6", "high"],
        ["verifier", "openai:gpt-6.3-astra", "high"],
      ]);
    });

    it("resists Object.prototype pollution across overrides and provider candidates", () => {
      (Object.prototype as Record<string, unknown>)["model"] = "evil:polluted-model";
      (Object.prototype as Record<string, unknown>)["effort"] = "max";
      (Object.prototype as Record<string, unknown>)["all"] = { model: "evil:all", effort: "max" };
      (Object.prototype as Record<string, unknown>)["available"] = false;
      (Object.prototype as Record<string, unknown>)["family"] = "evil";
      (Object.prototype as Record<string, unknown>)["tier"] = "fast";

      const route = resolveSwarmMemberRoute({
        memberId: "worker-clean",
        role: "implementer",
        baseModel: "anthropic:claude-opus-5-6",
        overrides: {},
        availableProviders: [{ id: "openai:gpt-6.3-astra" }],
      });
      expect(route.model).toBe("anthropic:claude-opus-5-6");
      expect(route.effort).toBe("high");
      expect(route.warning).toBeUndefined();
    });

    it("normalizes roles, effort aliases, model families, and fast-tier detection", () => {
      expect(SWARM_EFFORT_LEVELS).toEqual([
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "off",
      ]);
      expect(normalizeSwarmEffort("deep")).toBe("high");
      expect(normalizeSwarmEffort("fast")).toBe("low");
      expect(normalizeSwarmEffort("none")).toBe("off");
      expect(normalizeSwarmEffort("bogus")).toBeUndefined();

      expect(normalizeSwarmRole("backend-engineer")).toBe("implementer");
      expect(normalizeSwarmRole("critic")).toBe("reviewer");
      expect(normalizeSwarmRole("qa-checker")).toBe("verifier");
      expect(normalizeSwarmRole("manager")).toBe("coordinator");

      expect(inferProviderFamily("anthropic:claude-opus-5-6")).toBe("anthropic");
      expect(inferProviderFamily("openai:gpt-6.3-astra")).toBe("openai");
      expect(inferProviderFamily("google:gemini-2.5-flash")).toBe("google");
      expect(isFastTierModelId("anthropic:claude-haiku-4-5")).toBe(true);
      expect(isFastTierModelId("anthropic:claude-opus-5-6")).toBe(false);
    });
  });

  describe("Coordinator-First off-main-thread policy", () => {
    const fullToolSet = [
      { name: "delegate_to_society" },
      { name: "steer_swarm" },
      { name: "add_swarm_agents" },
      { name: "send_message" },
      { name: "read_messages" },
      { name: "file_list" },
      { name: "file_read" },
      { name: "file_write" },
      { name: "edit_file" },
      { name: "shell" },
      { name: "terminal_exec" },
      { name: "grep" },
      { name: "web_search" },
    ];

    it("gates heavy coding/shell/research tools off the main thread when Swarm Mode is ON", () => {
      const onPolicy = createSwarmCoordinatorPolicy({ enabled: true });
      const filtered = coordinatorAllowedTools(fullToolSet, onPolicy);
      const names = filtered.map((t) => t.name);
      expect(names).toEqual([
        "delegate_to_society",
        "steer_swarm",
        "add_swarm_agents",
        "send_message",
        "read_messages",
      ]);
      expect(names).not.toContain("file_write");
      expect(names).not.toContain("edit_file");
      expect(names).not.toContain("shell");
      expect(names).not.toContain("terminal_exec");
      expect(names).not.toContain("file_read");
      expect(names).not.toContain("web_search");

      const withInspect = coordinatorAllowedTools(fullToolSet, onPolicy, {
        includeLightweightInspect: true,
      });
      expect(withInspect.map((t) => t.name)).toContain("file_list");
    });

    it("leaves all tools intact when Swarm Mode is OFF or when no delegation anchor exists", () => {
      const offPolicy = createSwarmCoordinatorPolicy({ enabled: false });
      expect(coordinatorAllowedTools(fullToolSet, offPolicy)).toHaveLength(fullToolSet.length);

      const onPolicy = createSwarmCoordinatorPolicy({ enabled: true });
      const noAnchorTools = [{ name: "file_read" }, { name: "shell" }];
      expect(coordinatorAllowedTools(noAnchorTools, onPolicy)).toHaveLength(2);
      expect(COORDINATOR_ORCHESTRATION_TOOLS).toContain("delegate_to_society");
    });

    it("enforces delegation on non-trivial work and allows trivial greetings inline when Swarm Mode is ON", () => {
      const policy = createSwarmCoordinatorPolicy({ enabled: true });
      const coding = shouldDelegateOnMainThread({
        prompt: "Refactor the auth middleware, add unit tests, and run the build",
        policy,
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: [
          { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
          { id: "anthropic:claude-haiku-4-5", family: "anthropic", tier: "fast" },
          { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" },
        ],
      });
      expect(coding.shouldDelegate).toBe(true);
      expect(coding.inlineAllowed).toBe(false);
      expect(coding.suggestedRoles).toContain("implementer");
      expect(coding.suggestedRoles).toContain("verifier");
      expect(coding.suggestedRoutes.find((r) => r.role === "verifier")?.model).toBe(
        "openai:gpt-6.3-astra",
      );

      const greeting = shouldDelegateOnMainThread({ prompt: "hello!", policy });
      expect(greeting.shouldDelegate).toBe(false);
      expect(greeting.inlineAllowed).toBe(true);

      const directive = buildSwarmCoordinatorDirective({
        policy,
        baseModel: "anthropic:claude-opus-5-6",
        availableProviders: [
          { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
          { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" },
        ],
        overrides: { verifier: { model: "openai:gpt-6.3-astra", effort: "high" } },
      });
      expect(directive).toContain("SWARM COORDINATOR MODE ACTIVE");
      expect(directive).toContain("NEVER run multi-step investigations");
      expect(directive).toContain("verifier(model=openai:gpt-6.3-astra, effort=high)");
      expect(
        buildSwarmCoordinatorDirective({
          policy: createSwarmCoordinatorPolicy({ enabled: false }),
        }),
      ).toBe("");
    });
  });

  describe("Shared SwarmTreeNode hierarchy & bounded tracker (depth 0 -> 1 -> 2)", () => {
    it("reconstructs 3-level nested trees with model, effort, parentId, depth, elapsedMs, and bounded board posts", () => {
      const tracker = createSwarmTreeTracker("run-42", { maxBoardPosts: 3, now: () => 2000 });
      tracker.applyStreamEvent({
        kind: "agent.society.expanded",
        nodeId: "coord",
        timestamp: new Date(1000).toISOString(),
        metadata: {
          goal: "Coordinator root",
          role: "coordinator",
          model: "anthropic:claude-opus-5-6",
          effort: "high",
          depth: 0,
        },
      });
      tracker.applyStreamEvent({
        kind: "agent.task.delegated",
        nodeId: "coord",
        timestamp: new Date(1100).toISOString(),
        metadata: {
          memberId: "impl-1",
          subtaskId: "sub-impl",
          parentId: "coord",
          depth: 1,
          role: "implementer",
          model: "anthropic:claude-opus-5-6",
          effort: "high",
          objective: "Build API handler",
        },
      });
      tracker.applyStreamEvent({
        kind: "agent.task.delegated",
        nodeId: "sub-impl",
        timestamp: new Date(1250).toISOString(),
        metadata: {
          memberId: "scout-2",
          subtaskId: "sub-scout",
          parentId: "sub-impl",
          depth: 2,
          role: "explorer",
          model: "anthropic:claude-haiku-4-5",
          effort: "low",
          objective: "Scan route schema files",
        },
      });
      for (let i = 1; i <= 5; i += 1) {
        tracker.applyStreamEvent({
          kind: "board.finding",
          timestamp: new Date(1300 + i * 10).toISOString(),
          metadata: { from: "scout-2", to: "board", text: `finding #${i}`, topic: "schema" },
        });
      }
      tracker.applyStreamEvent({
        kind: "agent.task.completed",
        nodeId: "sub-impl",
        timestamp: new Date(1750).toISOString(),
        metadata: {
          memberId: "scout-2",
          subtaskId: "sub-scout",
          ok: true,
          summary: "Found 4 schema files",
        },
      });

      const snap = tracker.snapshot(2000);
      expect(snap.runId).toBe("run-42");
      expect(snap.totalNodes).toBe(3);
      expect(snap.maxDepth).toBe(2);
      expect(snap.roots).toHaveLength(1);
      const root = snap.roots[0]!;
      expect(root.depth).toBe(0);
      expect(root.parentId).toBeNull();
      expect(root.model).toBe("anthropic:claude-opus-5-6");
      expect(root.effort).toBe("high");
      expect(root.elapsedMs).toBe(1000);

      const level1 = root.children[0]!;
      expect(level1.id).toBe("sub-impl");
      expect(level1.parentId).toBe("coord");
      expect(level1.depth).toBe(1);

      const level2 = level1.children[0]!;
      expect(level2.id).toBe("sub-scout");
      expect(level2.parentId).toBe("sub-impl");
      expect(level2.depth).toBe(2);
      expect(level2.model).toBe("anthropic:claude-haiku-4-5");
      expect(level2.effort).toBe("low");
      expect(level2.status).toBe("done");
      expect(level2.elapsedMs).toBe(500);

      expect(flattenSwarmTree(snap.roots).map((n) => n.id)).toEqual([
        "coord",
        "sub-impl",
        "sub-scout",
      ]);
      expect(snap.boardPosts).toHaveLength(3);
      expect(snap.boardPosts.map((p) => p.seq)).toEqual([3, 4, 5]);
    });

    it("guards against parent cycles in buildSwarmTree", () => {
      const tree = buildSwarmTree([
        { id: "a", name: "A", parentId: "b", status: "running" },
        { id: "b", name: "B", parentId: "a", status: "running" },
        { id: "c", name: "C", parentId: null, status: "done" },
      ]);
      expect(tree.map((n) => n.id)).toContain("c");
    });
  });

  describe("/swarm model & /swarm effort route command parser", () => {
    it("parses model, model+effort, effort, reset, and show commands", () => {
      expect(parseSwarmRouteCommand("/swarm model verifier openai:gpt-6.3-astra high")).toEqual({
        kind: "set-model",
        target: "verifier",
        model: "openai:gpt-6.3-astra",
        effort: "high",
      });
      expect(parseSwarmRouteCommand("/swarm model @worker-1 anthropic:claude-haiku-4-5")).toEqual({
        kind: "set-model",
        target: "worker-1",
        model: "anthropic:claude-haiku-4-5",
      });
      expect(parseSwarmRouteCommand("/swarm effort researcher low")).toEqual({
        kind: "set-effort",
        target: "researcher",
        effort: "low",
      });
      expect(parseSwarmRouteCommand("/swarm effort @worker-2 fast")).toEqual({
        kind: "set-effort",
        target: "worker-2",
        effort: "low",
      });
      expect(parseSwarmRouteCommand("/swarm model reset verifier")).toEqual({
        kind: "clear-route",
        target: "verifier",
      });
      expect(parseSwarmRouteCommand("/swarm routes")).toEqual({ kind: "show-routes" });
      expect(parseSwarmRouteCommand("/swarm model")).toEqual({ kind: "show-routes" });
      expect(parseSwarmRouteCommand("/swarm effort researcher invalid-level")).toBeUndefined();
      expect(parseSwarmRouteCommand("/swarm steer hello")).toBeUndefined();
    });
  });
});

describe("SwarmCoordinator provider filtering, reset parsing, and bounded tree tracking", () => {
  it("excludes echo/mock/stub/fake test providers from cross-family verifier and fast-tier pool selection", () => {
    const route = resolveSwarmMemberRoute({
      role: "verifier",
      baseModel: "openrouter:openai/gpt-4o-mini",
      implementerModel: "openrouter:openai/gpt-4o-mini",
      availableProviders: [
        { id: "echo" },
        { id: "mock:fast-1", tier: "fast" },
        { id: "stub-provider" },
      ],
    });
    expect(route.model).toBe("openrouter:openai/gpt-4o-mini");
    expect(route.crossFamilySelected).toBe(false);

    const explorer = resolveSwarmMemberRoute({
      role: "explorer",
      baseModel: "openrouter:openai/gpt-4o-mini",
      availableProviders: [{ id: "echo" }, { id: "fake-fast", tier: "fast" }],
    });
    expect(explorer.model).toBe("openrouter:openai/gpt-4o-mini");
  });

  it("parses bare /swarm model reset and /swarm effort reset as clearing all overrides", () => {
    expect(parseSwarmRouteCommand("/swarm model reset")).toEqual({
      kind: "clear-route",
      target: "all",
    });
    expect(parseSwarmRouteCommand("/swarm effort reset")).toEqual({
      kind: "clear-route",
      target: "all",
    });
  });

  it("caps SwarmTreeTracker nodes at 200, evicting oldest terminal nodes first", () => {
    const tracker = createSwarmTreeTracker("run-cap");
    for (let i = 0; i < 240; i += 1) {
      tracker.upsertNode({
        id: `n-${i}`,
        name: `worker-${i}`,
        status: i < 210 ? "done" : "running",
      });
    }
    const snap = tracker.snapshot();
    expect(snap.totalNodes).toBeLessThanOrEqual(200);
    // All 30 still-running nodes survive eviction of older done nodes.
    const ids = new Set(flattenSwarmTree(snap.roots).map((n) => n.id));
    for (let i = 210; i < 240; i += 1) {
      expect(ids.has(`n-${i}`)).toBe(true);
    }
  });

  it("preserves the lead coordinator root and tree structure when 230 active agents are running concurrently", () => {
    const tracker = createSwarmTreeTracker("run-230-live");
    tracker.upsertNode({ id: "lead-coord", name: "lead", status: "running" });
    for (let i = 0; i < 230; i += 1) {
      tracker.upsertNode({
        id: `worker-${i}`,
        name: `worker-${i}`,
        parentId: "lead-coord",
        status: "running",
      });
    }
    const snap = tracker.snapshot();
    expect(snap.totalNodes).toBe(200);
    expect(snap.roots).toHaveLength(1);
    expect(snap.roots[0]!.id).toBe("lead-coord");
    expect(snap.roots[0]!.children).toHaveLength(199);
  });

  it("evicts waiting/queued agents before actively running agents when capping at 200 nodes", () => {
    const tracker = createSwarmTreeTracker("run-running-vs-waiting");
    tracker.upsertNode({ id: "lead-coord", name: "lead", status: "running" });
    for (let i = 0; i < 16; i += 1) {
      tracker.upsertNode({
        id: `running-${i}`,
        name: `running-${i}`,
        parentId: "lead-coord",
        status: "running",
      });
    }
    for (let i = 0; i < 214; i += 1) {
      tracker.upsertNode({
        id: `waiting-${i}`,
        name: `waiting-${i}`,
        parentId: "lead-coord",
        status: "waiting",
      });
    }
    const snap = tracker.snapshot();
    expect(snap.totalNodes).toBe(200);
    expect(snap.roots).toHaveLength(1);
    expect(snap.roots[0]!.id).toBe("lead-coord");
    const ids = new Set(flattenSwarmTree(snap.roots).map((n) => n.id));
    for (let i = 0; i < 16; i += 1) {
      expect(ids.has(`running-${i}`), `running-${i} must survive`).toBe(true);
    }
  });
});
