import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolCall,
} from "@omega/core";
import { directDecisionFixture } from "./direct-decision.js";

/**
 * Agent ids belonging to the chat assembly's ORGANS rather than to the user's own turn.
 *
 * Chat now builds its cognitive organ stack on EVERY assembly, `--json` and a piped stdout included,
 * where it used to build none (`resolveChatFlagshipOrgans`). These fixtures script their tool calls
 * by turn INDEX and branch on the prompt text, so an organ's internal model call reaching the same
 * provider shifts the whole script by a turn — the autonomous merge-review fixture stopped issuing
 * `request_background_merge` for exactly that reason. An organ call is not a chat turn.
 */
const CHAT_ORGAN_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor",
  "chat-forage-relevance",
  "chat-forge-codegen",
  "chat-model-skeptic-verifier",
  "harness-metacognition",
  "harness-forage-relevance",
  "harness-forge-codegen",
]);

function isChatOrganRequest(request: ModelRequest): boolean {
  return CHAT_ORGAN_AGENT_IDS.has(request.agent.id);
}

function contentText(request: ModelRequest): string {
  return request.messages
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("\n");
}

function mergeReviewPlanContent(): string {
  return JSON.stringify({
    mode: "tree",
    rationale: "Integrate merge-review policy first, then produce an isolated coder artifact.",
    nodes: [
      {
        id: "scope",
        title: "Scope merge-review policy",
        objective: "Integrate the evidence and safety policy for governed merge review.",
        role: "integrator",
        dependsOn: [],
        successCriteria: ["Merge-review policy is available as dependency evidence."],
        expectedEvidence: ["society integration artifact"],
      },
      {
        id: "implement",
        title: "Prepare merge-review artifact",
        objective: "Produce reviewable coder evidence in an isolated worktree.",
        role: "coder",
        dependsOn: ["scope"],
        successCriteria: ["A coder worktree artifact exists and is routed through governed merge review."],
        expectedEvidence: ["background coder artifact", "merge receipt"],
      },
    ],
  });
}

function autonomousMergeReviewPlanContent(): string {
  return JSON.stringify({
    mode: "tree",
    rationale: "Produce the isolated coder artifact first, then integrate its evidence through society.",
    nodes: [
      {
        id: "implement",
        title: "Prepare merge-review artifact",
        objective: "Produce reviewable coder evidence in an isolated worktree.",
        role: "coder",
        dependsOn: [],
        successCriteria: ["A coder worktree artifact exists and is routed through governed merge review."],
        expectedEvidence: ["background coder artifact", "merge receipt"],
      },
      {
        id: "integrate",
        title: "Integrate merge-review evidence",
        objective: "Integrate the coder artifact as untrusted evidence while preserving merge-review gating.",
        role: "integrator",
        dependsOn: ["implement"],
        successCriteria: ["Integration evidence exists without claiming code is merged."],
        expectedEvidence: ["society integration artifact"],
      },
    ],
  });
}

function mergeReviewElasticResponse(request: ModelRequest): ModelResponse | undefined {
  if (request.agent.id === "elastic-decomposer") {
    return { content: JSON.stringify(["merge-review policy"]) };
  }
  if (request.agent.id === "chat-elastic-member" || request.agent.id === "elastic-member") {
    return { content: `merge-review policy member: ${contentText(request).slice(0, 160)}` };
  }
  if (request.agent.id === "elastic-joiner") {
    return { content: "merge-review policy integrated for governed coder artifacts." };
  }
  return undefined;
}

export class OrganismAcceptanceProvider implements ModelProvider {
  readonly id = "fixture-organism";
  readonly supports = ["text"] as const;
  readonly toolNeedle = "OMEGA_ORGANISM_TOOL_NEEDLE";
  mainCalls = 0;
  plannerCalls = 0;
  elasticDecomposerCalls = 0;
  elasticMemberCalls = 0;
  elasticJoinerCalls = 0;
  backgroundCalls = 0;
  memberSawFileSearchTool = false;
  memberSawToolResult = false;
  readonly backgroundInputs: string[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isChatOrganRequest(request)) return { content: "organ call" };
    if (request.agent.id === "omega-chat-direct-coordinator") return directDecisionFixture(request);
    if (request.agent.id === "omega-chat-task-planner") {
      this.plannerCalls += 1;
      return {
        content: JSON.stringify({
          mode: "tree",
          rationale: "Integrate first through elastic society, then start the dependent implementation lane.",
          nodes: [
            {
              id: "integrate",
              title: "Integrate organism evidence",
              objective: "Integrate memory, tool, society, and task-distribution evidence.",
              role: "integrator",
              dependsOn: [],
              successCriteria: ["Elastic society creates an evidence-grounded integration artifact."],
              expectedEvidence: ["elastic society artifact"],
            },
            {
              id: "publish",
              title: "Publish implementation artifact",
              objective: "Prepare the integrated organism acceptance evidence for review.",
              role: "coder",
              dependsOn: ["integrate"],
              successCriteria: ["A coder lane starts only after integration evidence exists."],
              expectedEvidence: ["background task artifact"],
            },
          ],
        }),
      };
    }
    if (request.agent.id === "elastic-decomposer") {
      this.elasticDecomposerCalls += 1;
      return { content: JSON.stringify(["memory and tool evidence", "task distribution and society evidence"]) };
    }
    if (request.agent.id === "chat-elastic-member") {
      if (request.tools.some((tool) => tool.name === "file_search")) {
        this.memberSawFileSearchTool = true;
      }
      const serialized = JSON.stringify(request.messages);
      if (serialized.includes("organism-member-search")) {
        this.memberSawToolResult = serialized.includes(this.toolNeedle);
        this.elasticMemberCalls += 1;
        return {
          content: this.memberSawToolResult
            ? "elastic member found organism tool evidence via file_search"
            : "elastic member did not find organism tool evidence",
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "organism-member-search",
          name: "file_search",
          arguments: { query: this.toolNeedle, path: "." },
        }],
      };
    }
    if (request.agent.id === "elastic-member") {
      this.elasticMemberCalls += 1;
      return { content: `elastic member integrated: ${contentText(request).slice(0, 160)}` };
    }
    if (request.agent.id === "elastic-joiner") {
      this.elasticJoinerCalls += 1;
      return { content: "elastic society integrated memory, tools, task distribution, and dependent evidence." };
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      this.backgroundCalls += 1;
      const text = contentText(request);
      this.backgroundInputs.push(text);
      return { content: "coder lane produced reviewable organism acceptance artifact." };
    }

    this.mainCalls += 1;
    if (this.mainCalls === 1) {
      return {
        content: "",
        toolCalls: [{
          id: "remember-organism",
          name: "remember",
          arguments: {
            fact: "Omega organism acceptance requires memory, tools, task distribution, and elastic society evidence.",
          },
        }],
      };
    }
    if (this.mainCalls === 2) {
      return {
        content: "",
        toolCalls: [{
          id: "run-organism-tree",
          name: "run_task_tree",
          arguments: {
            task: "prove omega chat organism integration end to end",
            complexitySignals: ["memory", "tools", "task distribution", "elastic society"],
            maxLaunches: 1,
            maxSteps: 5,
            route: "auto",
          },
        }],
      };
    }
    return {
      content: "organism acceptance complete: memory stored, elastic society integrated, and coder lane started from evidence.",
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall: toolCall as ToolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    const text = typeof response.content === "string" ? response.content : "";
    if (text.length > 0) {
      yield { kind: "model.stream.delta", content: text };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class OrganismFixedSocietyProvider implements ModelProvider {
  readonly id = "fixture-organism-fixed-society";
  readonly supports = ["text"] as const;
  readonly toolNeedle = "OMEGA_FIXED_SOCIETY_CLASSIC_NEEDLE";
  mainCalls = 0;
  plannerCalls = 0;
  societyMemberCalls = 0;
  societySynthesizerCalls = 0;
  backgroundCalls = 0;
  memberSawFileSearchTool = false;
  memberSawToolResult = false;
  readonly backgroundInputs: string[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isChatOrganRequest(request)) return { content: "organ call" };
    if (request.agent.id === "omega-chat-direct-coordinator") return directDecisionFixture(request);
    if (request.agent.id === "omega-chat-task-planner") {
      this.plannerCalls += 1;
      return {
        content: JSON.stringify({
          mode: "tree",
          rationale: "Use fixed society to inspect tool evidence, then launch the dependent coder lane.",
          nodes: [
            {
              id: "inspect",
              title: "Inspect fixed-society tool evidence",
              objective: "Use fixed society and read-only tools to inspect the organism marker.",
              role: "integrator",
              dependsOn: [],
              successCriteria: ["Fixed society produces tool-grounded evidence."],
              expectedEvidence: ["society file_search evidence"],
            },
            {
              id: "publish",
              title: "Publish fixed-society artifact",
              objective: "Prepare a downstream coder artifact after fixed-society evidence exists.",
              role: "coder",
              dependsOn: ["inspect"],
              successCriteria: ["Coder lane starts only after fixed-society evidence exists."],
              expectedEvidence: ["background task artifact"],
            },
          ],
        }),
      };
    }
    if (request.agent.id === "chat-society-member") {
      if (request.tools.some((tool) => tool.name === "file_search")) {
        this.memberSawFileSearchTool = true;
      }
      const serialized = JSON.stringify(request.messages);
      if (serialized.includes("fixed-society-classic-search")) {
        this.memberSawToolResult = serialized.includes(this.toolNeedle);
        this.societyMemberCalls += 1;
        return {
          content: this.memberSawToolResult
            ? "fixed society member found classic organism tool evidence via file_search"
            : "fixed society member did not find classic organism tool evidence",
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "fixed-society-classic-search",
          name: "file_search",
          arguments: { query: this.toolNeedle, path: "." },
        }],
      };
    }
    if (request.agent.id === "society-synthesizer") {
      this.societySynthesizerCalls += 1;
      return { content: "fixed society integrated read-only tool evidence for the organism path." };
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      this.backgroundCalls += 1;
      const text = contentText(request);
      this.backgroundInputs.push(text);
      return { content: "coder lane produced fixed-society downstream artifact." };
    }

    this.mainCalls += 1;
    return {
      content: "fixed-society organism acceptance complete: tool-grounded society evidence and dependent coder lane are recorded.",
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall: toolCall as ToolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    const text = typeof response.content === "string" ? response.content : "";
    if (text.length > 0) {
      yield { kind: "model.stream.delta", content: text };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class OrganismMergeReviewProvider implements ModelProvider {
  readonly id = "fixture-organism-merge";
  readonly supports = ["text"] as const;
  mainCalls = 0;
  plannerCalls = 0;
  backgroundCalls = 0;
  mergeRequests = 0;
  readonly backgroundInputs: string[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isChatOrganRequest(request)) return { content: "organ call" };
    if (request.agent.id === "omega-chat-task-planner") {
      this.plannerCalls += 1;
      return { content: mergeReviewPlanContent() };
    }
    const elasticResponse = mergeReviewElasticResponse(request);
    if (elasticResponse !== undefined) return elasticResponse;
    if (request.agent.id.startsWith("chat-sub-")) {
      this.backgroundCalls += 1;
      const text = contentText(request);
      this.backgroundInputs.push(text);
      return { content: "coder lane produced merge-review artifact without file edits." };
    }

    this.mainCalls += 1;
    const text = contentText(request);
    if (this.mergeRequests > 0) {
      return { content: "merge review completed without edits; no_changes receipt should prove review." };
    }
    if (text.includes("request merge review for bg-2")) {
      this.mergeRequests += 1;
      return {
        content: "",
        toolCalls: [{
          id: "merge-review-request",
          name: "request_background_merge",
          arguments: { id: "bg-2" },
        }],
      };
    }
    if (this.mainCalls > 1) {
      return { content: "merge-review task tree dispatched; inspect merge_pending status before final completion." };
    }
    return {
      content: "",
      toolCalls: [{
        id: "run-merge-tree",
        name: "run_task_tree",
        arguments: {
          task: "prove omega merge review loop",
          complexitySignals: ["task distribution", "isolated worktree", "merge review"],
          maxLaunches: 1,
          maxSteps: 3,
          waitMs: 2000,
          route: "auto",
        },
      }],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall: toolCall as ToolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    const text = typeof response.content === "string" ? response.content : "";
    if (text.length > 0) {
      yield { kind: "model.stream.delta", content: text };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class OrganismAutonomousMergeReviewProvider implements ModelProvider {
  readonly id = "fixture-organism-auto-merge";
  readonly supports = ["text"] as const;
  mainCalls = 0;
  plannerCalls = 0;
  backgroundCalls = 0;
  mergeRequests = 0;
  readonly backgroundInputs: string[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isChatOrganRequest(request)) return { content: "organ call" };
    if (request.agent.id === "omega-chat-task-planner") {
      this.plannerCalls += 1;
      return { content: autonomousMergeReviewPlanContent() };
    }
    const elasticResponse = mergeReviewElasticResponse(request);
    if (elasticResponse !== undefined) return elasticResponse;
    if (request.agent.id.startsWith("chat-sub-")) {
      this.backgroundCalls += 1;
      const text = contentText(request);
      this.backgroundInputs.push(text);
      return { content: "coder lane produced autonomous merge-review artifact without file edits." };
    }

    this.mainCalls += 1;
    const text = contentText(request);
    if (this.mergeRequests > 0) {
      return { content: "autonomous merge review completed without edits; no_changes receipt proves review." };
    }
    if (text.includes("\"drive_merge_pending\"") && text.includes("\"mergePendingTasks\":[\"bg-1\"]")) {
      this.mergeRequests += 1;
      return {
        content: "",
        toolCalls: [{
          id: "auto-merge-request",
          name: "request_background_merge",
          arguments: { id: "bg-1" },
        }],
      };
    }
    return {
      content: "",
      toolCalls: [{
        id: "run-auto-merge-tree",
        name: "run_task_tree",
        arguments: {
          task: "prove omega autonomous merge review loop",
          complexitySignals: ["task distribution", "isolated worktree", "merge review"],
          maxLaunches: 1,
          maxSteps: 3,
          waitMs: 2000,
          route: "auto",
        },
      }],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall: toolCall as ToolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    const text = typeof response.content === "string" ? response.content : "";
    if (text.length > 0) {
      yield { kind: "model.stream.delta", content: text };
    }
    yield { kind: "model.stream.completed", response };
  }
}
