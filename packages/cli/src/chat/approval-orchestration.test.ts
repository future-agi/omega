import { describe, expect, it } from "vitest";
import { withBuiltInToolIdentity, type ToolApprovalRequest } from "@omega/core";
import {
  DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE,
  TASK_TREE_ORCHESTRATION_TOOL_NAMES,
  clipAtWord,
  continuationPromptNamesCall,
  helpersCard,
  isTaskTreeOrchestrationRequest,
  orchestrationVocabularyRequested,
  taskTreeOrchestrationRequested,
  taskTreeOrchestrationSummary,
  turnAsksForOrchestration
} from "./approval-orchestration.js";
import { isExplicitOrganismWorkflowRequest } from "./organism-workflow-choice/explicit-request.js";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";

function request(toolName: string, args: ToolApprovalRequest["arguments"], source = "@omega/cli/chat/task-tree-run-tool"): ToolApprovalRequest {
  return {
    id: "a",
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: "c",
    arguments: args,
    reason: "t",
    // Omega's own tool of that name: its constructor stamps the built-in identity.
    annotations: withBuiltInToolIdentity(toolName, { readOnly: false, destructive: false, openWorld: false, risk: "high", provenance: { kind: "local", source } })
  };
}

describe("task-tree orchestration identity", () => {
  it("covers the planning/dispatching family and leaves the read-only tools out", () => {
    for (const name of ["run_task_tree", "drive_task_tree", "advance_task_tree", "dispatch_task_tree", "continue_task_tree", "run_task_tree_direct", "run_task_tree_elastic", "run_task_tree_society"]) {
      expect(TASK_TREE_ORCHESTRATION_TOOL_NAMES.has(name), name).toBe(true);
    }
    for (const name of ["inspect_task_tree", "task_tree_receipts", "plan_task_tree"]) {
      expect(TASK_TREE_ORCHESTRATION_TOOL_NAMES.has(name), name).toBe(false);
    }
  });

  it("covers chat's own delegate_to_society, and only with the cooperative tool's provenance", () => {
    expect(TASK_TREE_ORCHESTRATION_TOOL_NAMES.has("delegate_to_society")).toBe(true);
    expect(isTaskTreeOrchestrationRequest(request("delegate_to_society", { task: "x" }, DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE))).toBe(true);
    expect(isTaskTreeOrchestrationRequest(request("delegate_to_society", { task: "x" }, "some-mcp-server"))).toBe(false);
    // The wiring's provenance names delegate_to_society only: it does not lend the card to a task-tree name.
    expect(isTaskTreeOrchestrationRequest(request("run_task_tree", { task: "x" }, DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE))).toBe(false);
  });

  it("requires the local task-tree provenance — a borrowed name is not Omega's orchestration", () => {
    expect(isTaskTreeOrchestrationRequest(request("run_task_tree", { task: "x" }))).toBe(true);
    expect(isTaskTreeOrchestrationRequest(request("run_task_tree", { task: "x" }, "some-mcp-server"))).toBe(false);
    const destructive = request("run_task_tree", { task: "x" });
    expect(isTaskTreeOrchestrationRequest({ ...destructive, annotations: { ...destructive.annotations, destructive: true } })).toBe(false);
    const openWorld = request("run_task_tree", { task: "x" });
    expect(isTaskTreeOrchestrationRequest({ ...openWorld, annotations: { ...openWorld.annotations, openWorld: true } })).toBe(false);
    const { annotations: _dropped, ...unannotated } = openWorld;
    expect(isTaskTreeOrchestrationRequest(unannotated)).toBe(false);
    // Lead ruling 128: the name and the provenance, without Omega's built-in identity (a JSON copy drops it), are not enough.
    const copied = request("run_task_tree", { task: "x" });
    expect(isTaskTreeOrchestrationRequest({ ...copied, annotations: JSON.parse(JSON.stringify(copied.annotations)) as ToolApprovalRequest["annotations"] & object })).toBe(false);
  });
});

describe("the card when a plan goes on", () => {
  it("says in the headline what goes on, once, and keeps the rest of the call for the whole text", () => {
    const next = helpersCard(request("drive_task_tree", { latest: true, maxSteps: 3 }), true);
    expect(next).toMatchObject({ title: "go on with the next parts of its plan", isSaid: true, fields: "latest: true\nmaxSteps: 3" });
    const one = helpersCard(request("advance_task_tree", { nodeId: "traffic" }), false);
    expect(one).toMatchObject({ title: 'go on with the part "traffic" of its plan', isSaid: true });
    expect(one).not.toHaveProperty("fields");
    expect(helpersCard(request("run_task_tree", { task: "ship it" }), true)).not.toHaveProperty("isSaid");
  });

  it("names no task tree, lane or node", () => {
    for (const name of ["drive_task_tree", "advance_task_tree", "continue_task_tree", "run_task_tree_direct", "run_task_tree_elastic", "run_task_tree_society"])
      expect(taskTreeOrchestrationSummary(request(name, { nodeId: "traffic" }))).not.toMatch(/task[- ]tree|lane|node|elastic/iu);
  });
});

describe("taskTreeOrchestrationSummary", () => {
  it("states the task in one line, clipped at a word boundary", () => {
    const summary = taskTreeOrchestrationSummary(request("run_task_tree", { task: `refactor\n\n the parser ${"and more words ".repeat(20)}` }));
    expect(summary.startsWith("Plan and run this as a task tree: refactor the parser and more words")).toBe(true);
    expect(summary).not.toContain("\n");
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).not.toMatch(/\bwor…$/u);
  });

  it("says what a team is for when the model named its parts and no task", () => {
    const children = ["MacBook Air M4", "Dell XPS 13", "ThinkPad X1"].map((name) => ({ id: name, goal: `Research the ${name}: price, weight and battery.` }));
    const summary = taskTreeOrchestrationSummary(request("delegate_to_society", { children }, DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE));
    expect(summary).toMatch(/^Delegate this to a team of 3 agents: Research the MacBook Air M4: price, weight and battery\.; Research the Dell/u);
    expect(summary.length).toBeLessThan(220);
    expect(taskTreeOrchestrationSummary(request("delegate_to_society", { children: [{ id: "x" }] }, DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE))).toBe("Delegate this to a team of agents");
  });

  it("says a delegation hands the task to a team", () => {
    expect(taskTreeOrchestrationSummary(request("delegate_to_society", { task: "audit the auth module", depth: 2 }, DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE)))
      .toBe("Delegate this to a team of agents: audit the auth module");
  });

  it("never mentions the planner's inputs", () => {
    const summary = taskTreeOrchestrationSummary(request("run_task_tree", { task: "ship it", environmentSnapshot: "SNAP", complexitySignals: ["x"], planningIntent: "organism_entry" }));
    expect(summary).toBe("Plan and run this as a task tree: ship it");
  });
});

describe("clipAtWord", () => {
  it("keeps whole words", () => {
    expect(clipAtWord("alpha beta gamma delta", 12)).toBe("alpha beta…");
    expect(clipAtWord("short", 12)).toBe("short");
  });
});

describe("taskTreeOrchestrationRequested — only the operator's own ask counts", () => {
  const classifier = { routeMode: "organism", source: "classifier" } as const;
  it("the user's words asking for a task tree / lanes", () => {
    expect(taskTreeOrchestrationRequested({ route: classifier, text: "run this as a task tree" })).toBe(true);
  });
  it("a route the classifier INFERRED is not consent", () => {
    expect(taskTreeOrchestrationRequested({ route: classifier, text: "refactor the parser and fix its tests" })).toBe(false);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "direct", source: "auto" }, text: "hello" })).toBe(false);
  });
  it("a route the operator pinned, the team switched on, or an asked-for continuation", () => {
    const text = "refactor the parser";
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "operator" }, text })).toBe(true);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "elastic", source: "operator" }, text })).toBe(true);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "direct", source: "operator" }, text })).toBe(false);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "society", source: "society" }, text })).toBe(true);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "direct", source: "continuation" }, text })).toBe(true);
  });
});

// Review finding — consent used to be the routing heuristic's verdict, whose first arm also fires on
// boasts. A false positive there costs a routing suggestion; here it starts paid lanes with no prompt.
describe("orchestrationVocabularyRequested — orchestration words, not boasts", () => {
  it("counts the ask in orchestration words, including the owner's spellings", () => {
    for (const text of [
      "run this as a task tree",
      "use run_task_tree for the migration",
      "delegate the audit to sub-agents",
      "run the review in parallel lanes",
      "start background agents on the docs",
      "use memory, tools, task distribution, and elastic society",
      "prefect the chat so all three based breadkdown and elastic socity work",
      "wire the omega organism workflow into chat"
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(true);
    }
  });

  it("does not count boasts, bare background runs, or a mention the person ruled out", () => {
    for (const text of [
      "use all features of pandas to clean this CSV",
      "make it better than Codex with full capability",
      "make omega a chat OS five years ahead",
      "run the tests in the background",
      "check with the team before merging",
      "what is a task tree?",
      "don't use a task tree for this, just fix the typo",
      "fix it without sub-agents"
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(false);
    }
  });

  it("never treats ambition, shell background jobs, team mentions or negations as consent", () => {
    // These used to satisfy the routing heuristic (and so were the consent). The explicit-request
    // detector now refuses them too; the approval check must refuse them on either route.
    for (const text of [
      "use all features of pandas to clean this CSV",
      "make it better than Codex with full capability",
      "run the tests in the background",
      "check with the team before merging",
      "don't use a task tree for this, just fix the typo"
    ]) {
      expect(isExplicitOrganismWorkflowRequest(text), text).toBe(false);
      expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "classifier" }, text }), text).toBe(false);
    }
  });
});

describe("orchestrationVocabularyRequested — a negation rules out every later mention in its sentence", () => {
  it("however many words sit between the negation and the mention", () => {
    for (const text of [
      "Don't under any circumstances ever actually use a task tree",
      "Please do not, under any circumstances, use a task tree",
      "I never want you to go and start any background agents here",
      "Avoid splitting this work into parallel lanes or sub-agents"
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(false);
      expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "classifier" }, text }), text).toBe(false);
    }
  });

  it("an ask before the negation, or in another sentence, still counts", () => {
    for (const text of [
      "use a task tree, not sub-agents",
      "No rush. Run this as a task tree"
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(true);
    }
  });

  it("a mention ahead of the asking verb, in another sentence, in a question or after a refusal is not an ask", () => {
    for (const text of [
      "You cannot use a task tree",
      "Refuse to use a task tree",
      "Please refrain from using a task tree; just do it",
      "A task tree is not what I want. Just do it inline.",
      "Forget the task tree, just do it",
      "Task trees are overkill. Do it yourself.",
      "Should we use a task tree or not?",
      "Do it yourself, zero task trees"
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(false);
      expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "classifier" }, text }), text).toBe(false);
    }
  });
});

describe("orchestrationVocabularyRequested — a break never cuts a negation off from what it rules out", () => {
  const ask = "use a task tree";
  it("a break the sentence goes on after, or a negation the break leaves with nothing to rule out", () => {
    for (const text of [
      ["Don't", ask].join("\n"),
      ["Do not.", ask].join("\n"),
      `Don't, e.g. ${ask}`,
      `Do not, i.e. ${ask}`,
      `Don't. ${ask.replace("use", "Use")}`,
      `Never;\n\n${ask}`
    ]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(false);
      expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "classifier" }, text }), text).toBe(false);
    }
  });

  it("a negation that ended with what it ruled out leaves the next sentence's ask standing", () => {
    for (const text of [`No rush. ${ask.replace("use", "Use")}`, `Never mind that. ${ask.replace("use", "Use")}`, `Don't wait.\n${ask.replace("use", "Use")}`]) {
      expect(orchestrationVocabularyRequested(text), text).toBe(true);
    }
  });
});

describe("orchestrationVocabularyRequested — a full stop ends the sentence for a person who writes without capitals", () => {
  it.each([
    "problem with chat is, it has not intergted all the compoenets and socity in a good way. prefect the chat os with elastic socity and all the tasks distirbution in place.",
    "the last run did not finish. use a task tree",
    "it never worked!\nrun this as a task tree",
    "it hasn't finished. the log is empty. now use a task tree",
    "the chat is still not good. please launch background agents"
  ])("%j is an ask", (text) => {
    expect(orchestrationVocabularyRequested(text)).toBe(true);
  });

  it.each([
    "do not use tools, workers, etc. or a task tree",
    "do not start long things, e.g. a task tree, or launch background agents",
    "don't edit package.json or run a task tree",
    "never. use a task tree",
    "please do not... use a task tree",
    "never do this. use a task tree",
    "please do not do the following. use a task tree",
    "do not. ever. use a task tree",
    "do not wait and never\nuse a task tree",
    "the plan is not ready; use a task tree",
    // A dot that is no full stop, in a sentence that rules the task tree out.
    "look at a.txt. don't run it for more than 10 mins. or spawn background agents",
    "never wait longer than 30 secs. or start background lanes, just read a.txt",
    "don't take more than two hrs. and launch background agents",
    "clean a.txt but do not touch the config, misc. or launch sub-agents",
    "do not use tools like grep. or run background agents",
    "do not use heavy equip. run background agents or anything like it",
    "do not under any circumstances. use a task tree",
    "this did not work so do not under any circumstances. use a task tree",
    "you are not to touch the db dept. run background agents neither",
    // A report followed by a dot goes on when no instruction starts after it.
    "the last run did not finish in 10 mins. or start background agents",
    "it has not got the req. fields to launch background agents",
    // What somebody has not said or allowed is no report of how the work went.
    "i did not say you should. use a task tree",
    "i have not said you may. run background agents",
    "we did not agree that you would. spawn sub-agents",
    "the lead has not approved extras, spec. launch background agents",
    "it is not good to spend more. launch background agents",
    "never work without asking. launch background agents"
  ])("%j is not an ask", (text) => {
    expect(orchestrationVocabularyRequested(text)).toBe(false);
  });
});

describe("continuationPromptNamesCall — Omega's continuation prompt asks for one call", () => {
  const spec = { route: "elastic", waitMs: 100, maxSteps: 2 } as const;
  const prompt = taskTreeBackgroundContinuationPrompt(spec);
  const named = { latest: true, waitMs: 100, maxSteps: 2, route: "elastic" };
  const call = (toolName: string, args: Record<string, unknown>, source?: string): ToolApprovalRequest =>
    request(toolName, args as ToolApprovalRequest["arguments"], source);

  it("the drive it names, with the values it names", () => {
    expect(continuationPromptNamesCall(prompt, call("drive_task_tree", named))).toBe(true);
    // The host sends the values within the tool's own limits.
    expect(continuationPromptNamesCall(taskTreeBackgroundContinuationPrompt({ ...spec, waitMs: 9_000, maxSteps: 40 }), call("drive_task_tree", { ...named, waitMs: 2_000, maxSteps: 6 }))).toBe(true);
  });

  it.each([
    ["more steps", "drive_task_tree", { ...named, maxSteps: 3 }],
    ["another route", "drive_task_tree", { ...named, route: "auto" }],
    ["a plan the prompt did not show", "drive_task_tree", { ...named, dispatch: { task: "something else", nodes: [] } }],
    ["another tree", "drive_task_tree", { ...named, receiptId: "task-tree-other" }],
    ["a value left out", "drive_task_tree", { latest: true, waitMs: 100, maxSteps: 2 }],
    ["a new tree", "run_task_tree", { task: "something else" }],
    ["another task-tree tool", "advance_task_tree", named]
  ])("not %s", (_what, toolName, args) => {
    expect(continuationPromptNamesCall(prompt, call(toolName, args))).toBe(false);
  });

  it("not another tool with its name, and not another text", () => {
    expect(continuationPromptNamesCall(prompt, call("drive_task_tree", named, "somebody-else"))).toBe(false);
    for (const text of [`${prompt} Do not start anything.`, `Do not: ${prompt}`, "continue the task tree", ""]) {
      expect(continuationPromptNamesCall(text, call("drive_task_tree", named)), text).toBe(false);
    }
  });
});

describe("turnAsksForOrchestration — which trees the continuation prompt covers", () => {
  const text = taskTreeBackgroundContinuationPrompt({ route: "elastic", waitMs: 100, maxSteps: 2 });
  const drive = request("drive_task_tree", { latest: true, waitMs: 100, maxSteps: 2, route: "elastic" });
  const asks = (requested: boolean, trees: readonly string[], startedHere: readonly string[], call = drive): boolean =>
    turnAsksForOrchestration({ requested, text }, call, trees.map((id) => ({ id })), new Set(startedHere));

  it("a tree this chat started, or no tree at all", () => {
    expect(asks(false, ["old", "mine"], ["mine"])).toBe(true);
    expect(asks(false, [], [])).toBe(true);
  });

  it("not a tree that came back with a session, even when this chat started an earlier one", () => {
    expect(asks(false, ["old"], [])).toBe(false);
    expect(asks(false, ["mine", "old"], ["mine"])).toBe(false);
  });

  it("the person's own request covers any orchestration call, as before; the continuation prompt covers one", () => {
    const other = request("run_task_tree", { task: "something else" });
    expect(asks(true, ["old"], [], other)).toBe(true);
    expect(asks(false, ["mine"], ["mine"], other)).toBe(false);
  });
});

describe("orchestrationVocabularyRequested — a negated lead-in rules out what it introduces", () => {
  const requested = (text: string): boolean => {
    const vocabulary = orchestrationVocabularyRequested(text);
    expect(taskTreeOrchestrationRequested({ route: { routeMode: "organism", source: "classifier" }, text }), text).toBe(vocabulary);
    return vocabulary;
  };

  it.each([
    "Do not do the following:\n- use sub-agents\n- edit package.json",
    "Never do this:\nLaunch background agents",
    "Never do any of this:\n\n* Edit package.json\n\n* Launch background agents",
    "**Do not do the following:**\r\n1. Edit package.json. Ever.\r\n2. Use sub-agents\r\n",
    "Never do this: 1. Edit package.json 2. Launch background agents",
    "Do not.\nDo the following:\n- use sub-agents",
    "Never do this:\nEdit package.json\nLaunch background agents",
    "Do not do the following:\n- edit package.json:\n  Use a script\n  - Launch background agents"
  ])("%j is not an ask", (text) => {
    expect(requested(text)).toBe(false);
  });

  it.each([
    "Do not do the following:\n- edit package.json\n- touch the lockfile\n\nRun this as a task tree",
    "do not do the following:\n- edit package.json\n\nuse a task tree for the rest",
    "Do not do the following:\n- edit package.json\nRun this as a task tree",
    "Never do this:\nEdit package.json\n\nRun this as a task tree",
    "Don't touch these files: package.json. Run this as a task tree",
    "Don't start before 10:30. Run this as a task tree",
    "Do the following:\n- use sub-agents\n- edit package.json",
    "Do the following:\n- don't edit package.json\n- use sub-agents"
  ])("%j is an ask", (text) => {
    expect(requested(text)).toBe(true);
  });
});
