import { describe, expect, it, vi } from "vitest";
import {
  decideOrganismWorkflowChoice,
  OMEGA_CHAT_ORGANISM_AUTO_ENV,
  operatorRouteOptsIntoSignalRouting,
  organismSignalAutoRouteEnabled,
  READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON,
  workflowChoiceSummary,
} from "./organism-workflow-choice.js";
import { explicitOrganismRequestKind } from "./organism-workflow-choice/explicit-request.js";

// The pre-2026-09-23 contract: complexity signals alone route to organism. It is now opt-in
// (OMEGA_CHAT_ORGANISM_AUTO=1), so the signal-routing cases below pass `autoRoute: true`.
function decideWithSignalAutoRoute(input: { readonly text: string }) {
  return decideOrganismWorkflowChoice({ ...input, autoRoute: true });
}

describe("organism workflow choice", () => {
  it("keeps small factual turns on the direct path", () => {
    const choice = decideOrganismWorkflowChoice({ text: "what is the capital of France?" });

    expect(choice).toMatchObject({
      route: "direct",
      signalCount: 0,
    });
    expect(choice.suggestedTool).toBeUndefined();
    expect(workflowChoiceSummary(choice)).toBe("direct (0/2 organism signals)");
  });

  it.each([
    "refactor utils.py and add tests",
    "fix the off-by-one in the pagination component and run the tests",
    "fix the typo in src/tool-format.ts then run the tests",
    "Inspect the memory and MCP tool seams, wire the chat runtime across modules, and add acceptance tests.",
  ])("keeps an ordinary coding request direct by default even when signals meet the threshold: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.route).toBe("direct");
    expect(choice.suggestedTool).toBeUndefined();
    expect(choice.explicitOrganismRequest).toBe(false);
    // The signals stay as telemetry: what they would have decided is still on the receipt.
    expect(choice.signalCount).toBeGreaterThanOrEqual(choice.threshold);
    expect(choice.signalRoute).toBe("organism");
    expect(choice.reason).toContain(OMEGA_CHAT_ORGANISM_AUTO_ENV);
    expect(workflowChoiceSummary(choice)).toMatch(/^direct \(/u);
  });

  it("reads the signal auto-routing opt-in from OMEGA_CHAT_ORGANISM_AUTO", () => {
    expect(organismSignalAutoRouteEnabled({})).toBe(false);
    expect(organismSignalAutoRouteEnabled({ OMEGA_CHAT_ORGANISM_AUTO: "0" })).toBe(false);
    expect(organismSignalAutoRouteEnabled({ OMEGA_CHAT_ORGANISM_AUTO: "1" })).toBe(true);
    expect(organismSignalAutoRouteEnabled({ OMEGA_CHAT_ORGANISM_AUTO: " TRUE " })).toBe(true);
    expect(decideOrganismWorkflowChoice({
      text: "refactor utils.py and add tests",
      autoRoute: organismSignalAutoRouteEnabled({ OMEGA_CHAT_ORGANISM_AUTO: "1" }),
    }).route).toBe("organism");
  });

  it("treats an operator organism, society or elastic route as the signal auto-routing opt-in", () => {
    expect(operatorRouteOptsIntoSignalRouting("organism")).toBe(true);
    expect(operatorRouteOptsIntoSignalRouting("society")).toBe(true);
    expect(operatorRouteOptsIntoSignalRouting("elastic")).toBe(true);
    expect(operatorRouteOptsIntoSignalRouting("auto")).toBe(false);
    expect(operatorRouteOptsIntoSignalRouting("direct")).toBe(false);
  });

  it("routes complex multi-signal work to the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Inspect the memory and MCP tool seams, wire the chat runtime across modules, and add acceptance tests.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signalCount).toBeGreaterThanOrEqual(2);
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "research_plus_coding",
      "verification_review",
      "organ_integration",
    ]));
    expect(workflowChoiceSummary(choice)).toContain("organism via run_task_tree");
  });

  it("keeps remote repo issue-fix bootstraps direct so foreground tools can clone first", () => {
    const choice = decideOrganismWorkflowChoice({
      text:
        "Fix this real issue in the open-source repo Lightning-AI/lightning (clone it if needed): " +
        "CometLogger does not implement name() and version() class methods. Add an implementation and tests, then verify.",
    });

    expect(choice.route).toBe("direct");
    expect(choice.suggestedTool).toBeUndefined();
    expect(choice.signals.map((signal) => signal.id)).toContain("verification_review");
    expect(choice.reason).toContain("remote repository coding bootstrap");
  });

  it.each([
    "using socity, cn u run 1500 agents at once?",
    "use the society to compare these five libraries",
    "use subagents to review the whole codebase",
    "run this in background lanes and tell me the current status",
  ])("starts nothing from the words when the model decides: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text, modelDecides: true });
    expect(choice).toMatchObject({
      route: "direct", explicitOrganismRequest: true, reason: "the message names agent work; the model decides whether to start any",
    });
    expect(choice.suggestedTool).toBeUndefined();
  });

  it("honors explicit full-organism requests even when the text is short", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Use the full Omega organism workflow for this.",
    });

    expect(choice).toMatchObject({
      route: "organism",
      explicitOrganismRequest: true,
      suggestedTool: "run_task_tree",
    });
  });

  it("treats frontier chat-OS ambition as a signal, not an explicit orchestration request", () => {
    const text = "Perfect the Omega chat OS so it can do any task using all features and full capability, better than Codex and Hermes.";
    const choice = decideOrganismWorkflowChoice({ text });

    // "all features", "full capability" and "better than Codex" describe ambition; they used to
    // count as an explicit organism request and forced a task tree on ordinary improvement asks.
    expect(choice.route).toBe("direct");
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "frontier_chat_os",
    ]));
    const optedIn = decideWithSignalAutoRoute({ text });
    expect(optedIn.route).toBe("organism");
    expect(optedIn.suggestedTool).toBe("run_task_tree");
  });

  it.each([
    ["use the society to review this change", "team"],
    ["use the team", "team"],
    ["use parallel teams for the migration", "team"],
    ["run it through the elastic society", "team"],
    ["put this in background lanes", "task_tree"],
    ["run this through the task tree", "task_tree"],
    ["split this across agents", "task_tree"],
    ["delegate the audit to sub-agents", "task_tree"],
    ["inspect the whole repository in the background and report back", "task_tree"],
  ] as const)("recognizes an explicit orchestration request: %s", (text, kind) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.explicitRequestKind).toBe(kind);
    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
  });

  it.each([
    "make sure all features work",
    "make the CLI better than Codex at resuming sessions",
    "run the dev server in the background",
    "run npm test in the background and fix what fails",
    "run the task tree tests",
    "fix the direct-node bug in task-tree.ts",
    "share this summary with the team",
    "use the society module in the tests",
    "thanks!",
  ])("does not treat ordinary coding or chat phrasing as an orchestration request: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.explicitRequestKind).toBeUndefined();
    expect(choice.route).toBe("direct");
  });

  it.each([
    "identify the landmark in the background",
    "describe the person in the background",
    "inspect the logo in the background",
    "research which song plays in the background",
    "do not start background tasks",
  ])("keeps background subject descriptions and explicit stops direct: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.route).toBe("direct");
  });

  it.each([
    "check the repo for dead code in the background",
    "review the image pipeline in the background",
    "don't wait for me and review the repo in the background",
    "in the background, review the repo",
    "in the background review the repo",
    "review the repo, in the background",
    "please review every package under packages/ for unsafe casts and missing error handling in the background",
    "research the song catalog API in the background",
    "inspect the object store code in the background",
  ])("routes governed background work: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });
    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.route).toBe("organism");
  });

  // Worker counts, thread pools and "the team" as a business noun are ordinary coding vocabulary.
  // The explicit detector is the only default gate to the task tree, so none of these may reach it.
  it.each([
    "start the server with 2 workers",
    "use 4 workers for the thread pool",
    "spawn 8 workers in the pool",
    "run the job with multiple workers",
    "set up the celery queue to use several workers",
    "run the tests with parallel workers",
    "create a background task that syncs users",
    "spawn background tasks with asyncio",
    "start the background workers",
    "run the background task in the worker",
    "spawn 3 agents in the simulation",
    "assign the ticket to the team",
    "assign tickets to multiple agents round-robin",
    "route the users to their team page",
    "use the data from the team",
    "use the team page layout for the settings screen",
    "use the Team model in the resolver",
    "run it by the team before merging",
    "add a use case for multiple agents to the docs",
  ])("keeps concurrency and team-domain coding direct by default: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.explicitRequestKind).toBeUndefined();
    expect(choice.route).toBe("direct");
  });

  it.each([
    // negated
    "don't use the task tree, just fix it",
    "do not use sub-agents for this",
    "please don't split this across agents",
    "without using sub-agents, fix the bug",
    "fix it directly rather than using background lanes",
    // questions about the capability
    "how do I use the task tree?",
    "can you use subagents?",
    "is it possible to run background lanes here?",
    "explain the use of background agents in the docs",
    "why did it use sub-agents?",
    "what happens when I run it through the society?",
    // the machinery named as code
    "run tests for the task tree",
    "fix the bug in the task tree drive",
    "fix the bug in task-tree-drive/run.ts",
    "run the organism workflow choice tests",
    "run the organism workflow choice unit tests",
    "update the task tree's receipts",
    "show me what's in the task tree",
    // a component of the code is the subject: this asks for a code change
    "make the planner use sub-agents for large diffs",
    "the router should use the task tree when signals are high",
  ])("does not escalate a negated, questioned or code-naming mention of the machinery: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.explicitRequestKind).toBeUndefined();
    expect(choice.route).toBe("direct");
  });

  it.each([
    ["can you use the team to review this change", "team"],
    ["could you split this across agents?", "task_tree"],
    ["don't just answer, use the task tree", "task_tree"],
    ["use sub-agents to fix the bug in the task tree drive", "task_tree"],
    ["use 3 agents to review the auth module", "task_tree"],
    ["review the auth flow with background agents", "task_tree"],
    ["do this in background lanes", "task_tree"],
    ["can you do the refactor in the background?", "task_tree"],
    ["use background workers to audit the repo", "task_tree"],
    ["route this through the team", "team"],
    ["don't touch the tests and use sub-agents to refactor the parser", "task_tree"],
  ] as const)("keeps a polite or qualified orchestration request explicit: %s", (text, kind) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.explicitRequestKind).toBe(kind);
    expect(choice.route).toBe("organism");
  });

  it("routes typo-heavy full chat-OS integration goals through organism lanes", () => {
    const choice = decideOrganismWorkflowChoice({
      text:
        "problem with chat is, it has not intergted all the compoenets, all three based breadkdown and " +
        "socity in a good way. prefect the chat os so it can do any task using the full capability of omega, " +
        "with elastic socity and all the tasks distirbution in place. it becomes tter than any hermes / claw-bot / codex",
    });

    expect(choice.route).toBe("organism");
    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "parallel_background",
      "organ_integration",
      "frontier_chat_os",
    ]));
    expect(workflowChoiceSummary(choice)).toContain("organism via run_task_tree");
  });

  it("treats five-years-ahead autonomous chat work as organism-shaped when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Make Omega chat five years ahead with autonomous task distribution.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "frontier_chat_os",
      "parallel_background",
    ]));
  });

  it("keeps read-only feature inventory requests on the direct path", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "we built a lot of things and it works. can you just explore. i added a lot of features",
    });

    expect(choice.route).toBe("direct");
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.suggestedTool).toBeUndefined();
    expect(choice.reason).toBe(READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON);
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "feature_inventory",
    ]));
  });

  it("keeps broad repository review and improvement advice on the direct path", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "can you first check all the code in this dir and then tell me how can i improve the code",
    });

    expect(choice.route).toBe("direct");
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.suggestedTool).toBeUndefined();
    expect(choice.signals.map((signal) => signal.id)).toContain("feature_inventory");
  });

  it.each([
    "read all files in this repo and tell me how to improve it",
    "review all code in this repository and suggest improvements",
    "analyze the entire codebase and propose improvements",
    "review all code in this repository and tell me what you would fix or change",
    "inspect every file in this repo and tell me what to fix or change",
    "analyze the whole codebase; what would you change?",
  ])("recognizes equivalent broad read-only repository reviews: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.route).toBe("direct");
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.signals.map((signal) => signal.id)).toContain("feature_inventory");
    expect(choice.signals.map((signal) => signal.id)).not.toContain("research_plus_coding");
  });

  it.each([
    "review all code in this repository, then fix the problems",
    "inspect every file in this repo and then change the unsafe code",
    "analyze the whole codebase and implement the improvements",
    "review all code and tell me what is wrong, then fix it",
    "review all code in this repository and improve it",
    "audit the entire codebase, then harden it",
  ])("routes broad reviews with an imperative change step through the organism: %s when signal auto-routing is opted in", (text) => {
    const choice = decideWithSignalAutoRoute({ text });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "feature_inventory",
      "research_plus_coding",
    ]));
  });

  it("preserves an explicit request to run a repository review in the background", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "inspect all the code in this repository in the background, then report improvements",
    });

    expect(choice.route).toBe("organism");
    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "feature_inventory",
      "parallel_background",
    ]));
  });

  it.each([
    "use background tasks to check all code in this repo",
    "start background agents to inspect all repository files",
    "use a team to review all code in this repository",
    "review all code in this repository with parallel workers",
  ])("recognizes direct-object background execution requests: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.route).toBe("organism");
    expect(choice.explicitOrganismRequest).toBe(true);
    expect(choice.suggestedTool).toBe("run_task_tree");
  });

  it("keeps a background-status inspection read-only", () => {
    const choice = decideOrganismWorkflowChoice({ text: "check background tasks status" });

    expect(choice.route).toBe("direct");
    expect(choice.explicitOrganismRequest).toBe(false);
  });

  it("routes local feature exploration plus implementation through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "explore all the features that they have locally and implement all",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "research_plus_coding",
      "feature_inventory",
    ]));
  });

  it("routes autonomous all-component wiring with memory, society, tools, and safety through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "wire all components so chat works autonomously with memory, society, tools, task distribution, and safety features",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "parallel_background",
      "organ_integration",
      "frontier_chat_os",
      "long_running_safety",
    ]));
  });

  it("routes distributed subagent team worktrees through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "parallel_background",
      "distributed_team_workflow",
      "dependent_phases",
      "long_running_safety",
    ]));
  });

  it("routes typo-heavy parallel roadmap and benchmark workstreams through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Can we have 2 things in parallel, working on roadmpa and the terminal bench work.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "parallel_background",
      "parallel_roadmap_benchmark_workstreams",
      "roadmap_handoff_acceptance",
    ]));
  });

  it("routes RSI transcript and implementation inventory through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Study the RSI implementation, docs, and transcript, then tell me how much of the distributed RSI loop is done without changing code.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "organ_integration",
      "recursive_self_improvement",
    ]));
    expect(choice.signals.map((signal) => signal.id)).not.toContain("research_plus_coding");
  });

  it("routes minimum viable organism planning through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Create a minimum version of this organism fast; we added a few more modules in the organism.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "organ_integration",
      "minimum_organism_blueprint",
    ]));
  });

  it("routes terminal chat and TUI layer inventory through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "We also have a chat layer using TUI; can you see that as well?",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "organ_integration",
      "terminal_chat_layer_inventory",
    ]));
  });

  it("routes onboarding setup-flow work through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Inspect local docs and implement the Omega chat onboarding flow: easy setup that does all settings and asks the required choices during setup; add it to the roadmap.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "research_plus_coding",
      "roadmap_handoff_acceptance",
      "organ_integration",
      "onboarding_setup_flow",
      "frontier_chat_os",
    ]));
  });

  it("routes Claude Code bridge repair with online research through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Maybe use Claude Code and research online to fix the bridge fast.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "research_plus_coding",
      "external_coding_bridge",
    ]));
  });

  it("routes handover documentation packages through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "Give me a complete handover doc with links of docs you kept editing so my engineers can continue.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "roadmap_handoff_acceptance",
      "handoff_documentation",
    ]));
  });

  it("routes folder and multiple-file refactors through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "the chat command is becoming really big; create a folder and split the code into multiple files",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "parallel_background",
    ]));
  });

  it("routes monolithic-file component split prompts through the organism path when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text: "why are you writing a monotytic file. break into compoents right?",
    });

    expect(choice.route).toBe("organism");
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "multi_component",
      "parallel_background",
    ]));
  });

  it("keeps narrow parser status questions direct", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "why is it taking time in the parser that should be common",
    });

    expect(choice.route).toBe("direct");
    expect(choice.suggestedTool).toBeUndefined();
  });

  it("keeps current-work progress and pause questions direct even when they mention Omega scope", () => {
    const progress = decideOrganismWorkflowChoice({
      text: "what's the progress on the full Omega chat OS work? are we continuing a new thing?",
    });
    const pause = decideOrganismWorkflowChoice({
      text: "let's take a pause when you are done on the current running tasks",
    });

    expect(progress.route).toBe("direct");
    expect(progress.suggestedTool).toBeUndefined();
    expect(progress.reason).toContain("status/progress request");
    expect(pause.route).toBe("direct");
    expect(pause.suggestedTool).toBeUndefined();
  });

  it("keeps a status disposition distinct from an incidental repository-inventory signal", () => {
    const choice = decideOrganismWorkflowChoice({
      text:
        "For this task, use current external facts when needed, verify them, then inspect all local files only when provided. " +
        "How many minutes are in seven six-minute intervals? Calculate exactly.",
    });

    expect(choice.route).toBe("direct");
    expect(choice.reason).toContain("status/progress request");
    expect(choice.reason).not.toBe(READ_ONLY_REPOSITORY_INVENTORY_DIRECT_REASON);
    expect(choice.signals.map((signal) => signal.id)).toContain("feature_inventory");
  });

  it("routes unseen domain-neutral multi-focus evidence synthesis through the organism when signal auto-routing is opted in", () => {
    const choice = decideWithSignalAutoRoute({
      text:
        "Examine how provider switching, session restoration, and queued-run recovery retain state. " +
        "For each area, trace the relevant paths and substantiate the result with file-and-line evidence. " +
        "Reconcile any contradictions and rank the remedies. Do not alter the workspace.",
    });

    expect(choice.route).toBe("organism");
    expect(choice.explicitOrganismRequest).toBe(false);
    expect(choice.suggestedTool).toBe("run_task_tree");
    expect(choice.signals.map((signal) => signal.id)).toEqual(expect.arrayContaining([
      "structured_multi_focus",
      "evidence_backed_synthesis",
    ]));
  });

  it.each([
    "Examine how provider switching retains state and answer concisely. Do not alter the workspace.",
    "Compare tea and coffee.",
    "For each item, state its name.",
  ])("keeps a structurally incomplete analysis direct: %s", (text) => {
    const choice = decideOrganismWorkflowChoice({ text });

    expect(choice.route).toBe("direct");
    expect(choice.suggestedTool).toBeUndefined();
  });
});

describe("a message that names none of it", () => {
  it("goes through no pattern: it holds no key up", () => {
    const looks = vi.spyOn(RegExp.prototype, "exec");
    try {
      expect(explicitOrganismRequestKind("why is the checkout slow? please look at the cart first")).toBeUndefined();
      expect(looks.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      looks.mockRestore();
    }
  });

  it.each([
    ["use the full omega for this", "task_tree"],
    ["use the organism workflow", "task_tree"],
    ["use the task tree", "task_tree"],
    ["use task distribution for this", "task_tree"],
    ["use task distirbution for this", "task_tree"],
    ["use sub-agents for this", "task_tree"],
    ["run this in background lanes", "task_tree"],
    ["do it in three lanes", "task_tree"],
    ["use the 3 based breadkdown", "task_tree"],
    ["split the review across agents", "task_tree"],
    ["use the team", "team"],
    ["run it through the society", "team"],
    ["run it through the elastic socity", "team"],
  ])("still finds: %s", (text, kind) => {
    expect(explicitOrganismRequestKind(text)).toBe(kind);
  });
});
