import {
  keepInternalCallsOnGenerate, modelProviderDeclaration,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ContentPart,
  type Message,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { loadedCapabilityInstructionLines } from "./capability-operating-instructions/index.js";
import {
  CHAT_ORGANISM_FAMILY_TOOL_NAMES,
  isChatBrowserFamilyTool,
  isChatOrganismActionTool,
  type ChatToolSurface,
} from "./tool-surface.js";
import { parseChatWorkflowStatusInspectionControl } from "./workflow-status-inspection-control.js";
import { parseChatWorkflowTaskTreeContinuationControl } from "./workflow-task-tree-continuation-control.js";
import { parseChatWorkflowTurnRouteControl } from "./workflow-turn-route.js";

/** `CHAT_AGENT_ID` (agent-runtime.ts), repeated to keep this wrapper free of the toolkit import graph. */
export const CHAT_TOOL_SURFACE_AGENT_ID = "omega-chat" as const;

const TOOL_SEARCH_TOOL_NAME = "tool_search";
const ORGANISM_ENTRY_TOOLS = new Set(["run_task_tree", "dispatch_task_tree", "drive_task_tree", "advance_task_tree"]);

/**
 * Where an instruction to the agent can start: the start of the message or a sentence or clause, or
 * after a request marker ("please", "then", "can you", "I want you to"). Every intent pattern below
 * needs one, so a sentence that DESCRIBES a browser, a background worker or a task tree
 * ("the button does not render in the browser", "the worker runs in the background") loads nothing.
 */
const IMPERATIVE_LEAD = String.raw`(?:^\s*|[\n.!?;:,]\s*|\b(?:please|then|and|also|now|first|next|(?:can|could|would|will)\s+you|(?:want|need|like)\s+you\s+to|go\s+ahead\s+and)\s+)(?:[-*]\s+)?(?:please\s+)?`;
/** Not inside a path or dotted name (`src/agents/subagent.ts`, `task-tree-direct/run.ts`). */
const NOT_IN_PATH = String.raw`(?![\w/-]|\.\w)`;
/**
 * Not the name of code: "run the task tree tests", "use the browser API", "use the task-tree
 * module's parser" ask for coding work on something named after the organ, not for the organ.
 */
const NOT_CODE_OBJECT = String.raw`(?!(?:'s)?\s+(?:tests?|specs?|suites?|files?|modules?|packages?|class(?:es)?|functions?|methods?|code|types?|bugs?|components?|handlers?|logic|runners?|schemas?|implementation|apis?|storage|events?|globals?|polyfills?)\b)`;
const DOMAIN = String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|co|edu|gov|uk|de|me|xyz)(?!\.?[a-z0-9-])`;

function imperative(body: string): RegExp {
  return new RegExp(`${IMPERATIVE_LEAD}(?:${body})`, "iu");
}

/**
 * Plain requests to drive a site. A bare URL is NOT one: `web_fetch` reads pages, and loading ~20K
 * chars of browser schemas for every pasted link is exactly the cost this surface exists to avoid.
 */
const BROWSER_INTENT_PATTERNS: readonly RegExp[] = [
  imperative(String.raw`(?:use|using|open|launch|drive)\s+(?:the\s+|a\s+|your\s+)?(?:web\s+)?browser\b${NOT_CODE_OBJECT}`),
  imperative(String.raw`browse\b[^\n]{0,40}\b(?:site|website|web|internet|online|https?:\/\/)`),
  imperative(
    String.raw`(?:open|visit|go\s+to|navigate\s+to|(?:log|sign)\s*in\s+(?:to|at))\s+(?:the\s+|this\s+|that\s+|my\s+|our\s+)?` +
    String.raw`(?:https?:\/\/|www\.|(?:web\s?)?site\b|web\s?page\b|${DOMAIN})`,
  ),
  imperative(
    String.raw`(?:log|sign)\s*in(?:to|\s+to|\s+at)\s+(?:the\s+|my\s+|your\s+|this\s+|our\s+)?(?:[\w.-]+\s+){0,2}` +
    String.raw`(?:site|website|portal|account|dashboard)\b`,
  ),
];

/**
 * Plain requests to START background lanes, task trees, subagents or society delegation. Status
 * questions and code that merely names them load nothing: the organism route (its own control
 * message) and `tool_search` cover everything else.
 */
const ORGANISM_INTENT_PATTERNS: readonly RegExp[] = [
  imperative(
    String.raw`(?:run|start|launch|spawn|kick\s+off|put|use)\s+(?:an?\s+|the\s+)?(?:\w+\s+)?background\s+` +
    String.raw`(?:tasks?|lanes?|researchers?|coders?|agents?)${NOT_IN_PATH}${NOT_CODE_OBJECT}`,
  ),
  imperative(String.raw`(?:run|start|do|put|move)\s+(?:it|this|that|them|these|those|the\s+\w+)\s+in(?:to)?\s+the\s+background\b`),
  imperative(String.raw`(?:use|run|start|build|plan|make)\s+(?:a\s+|the\s+)?task[\s-]?trees?${NOT_IN_PATH}${NOT_CODE_OBJECT}`),
  imperative(String.raw`(?:spawn|use|start|run|launch)\s+(?:\w+\s+){0,2}sub-?agents?${NOT_IN_PATH}${NOT_CODE_OBJECT}`),
  imperative(String.raw`delegate\b[^\n]{0,40}\b(?:society|sub-?agents?|agents|team)${NOT_IN_PATH}`),
];

const DOCUMENT_INTENTS: readonly (readonly [tool: string, pattern: RegExp])[] = [
  ["extract_pdf", /\.pdf\b|(?<![\w/-])pdfs?(?![\w/-])/iu],
  ["extract_spreadsheet", /\.(?:xlsx|xlsm|xls|ods)\b|(?<![\w/-])(?:spreadsheet|excel|workbook)s?(?![\w/-])/iu],
];

function textOf(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

/** The operator's latest message, skipping the runtime's own repair prompts (same rule as organism entry). */
function latestUserText(request: ModelRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index]!;
    if (message.role !== "user") continue;
    if (request.runtimeContinuation === "adversarial_verify" && message.metadata?.runtimeContinuation === "adversarial_verify") {
      continue;
    }
    return textOf(message.content);
  }
  return "";
}

/** Where each operator turn starts: user messages, minus the runtime's own continuation prompts. */
function operatorTurnStarts(messages: readonly Message[]): number[] {
  const starts: number[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" && message.metadata?.runtimeContinuation === undefined) starts.push(index);
  });
  return starts;
}

/** Tool names a `tool_search` result offered. JSON first; a clipped result still yields its names. */
export function toolSearchResultNames(content: string | readonly ContentPart[]): string[] {
  const text = textOf(content);
  try {
    const parsed = JSON.parse(text) as { readonly results?: readonly { readonly name?: unknown }[] };
    if (Array.isArray(parsed.results)) {
      return parsed.results.flatMap((result) => typeof result?.name === "string" ? [result.name] : []);
    }
  } catch {
    // fall through to the tolerant scan
  }
  return [...text.matchAll(/"name"\s*:\s*"([^"\\]+)"/gu)].map((match) => match[1]!);
}

export interface ChatToolSurfaceLoad {
  /** Deferred tools this request carries. */
  readonly loaded: ReadonlySet<string>;
  /** True when this turn is on the organism route, which is when its escalation guidance applies. */
  readonly organismRoute: boolean;
}

/**
 * Which deferred tools a request carries. Pure over the request, so every model step recomputes it
 * from the conversation rather than from wrapper state:
 * - a tool the conversation already called or received a result from (Responses-style providers
 *   must see the schema of every call they replay);
 * - a whole family, when this turn or the previous one used a browser tool or a task-tree ACTION
 *   tool (a follow-up such as "click the login button" needs the rest of the family); older use
 *   keeps only the tools actually called;
 * - a tool a `tool_search` result offered;
 * - a route that requires tools, from this turn's control message: the organism route / task-tree
 *   continuation controls load the task-tree family, a status-inspection control loads its
 *   suggested tools;
 * - a plain request to drive a site (browser family) or for background / task-tree / subagent work
 *   (task-tree family, without the escalation rubric), a PDF/spreadsheet mention (its extractor),
 *   or a deferred tool the operator named.
 */
export function chatToolSurfaceLoad(request: ModelRequest, surface: ChatToolSurface): ChatToolSurfaceLoad {
  const present = new Set(request.tools.filter((tool) => surface.deferred.has(tool.name)).map((tool) => tool.name));
  const wanted = new Set<string>();
  const turnStarts = operatorTurnStarts(request.messages);
  const currentTurnStart = turnStarts.at(-1) ?? -1;
  // The previous turn's start. A turn's route control sits just BEFORE its user message, so
  // "after the previous turn's start" covers the current turn's control but not older ones.
  const recentStart = turnStarts.at(-2) ?? -1;
  let organismRoute = false;
  let usedBrowser = false;
  let usedOrganism = false;
  request.messages.forEach((message, index) => {
    const recent = index > recentStart;
    const used = message.role === "assistant"
      ? (message.toolCalls ?? []).map((call) => call.name)
      : message.role === "tool" && message.name !== undefined ? [message.name] : [];
    for (const name of used) {
      wanted.add(name);
      usedBrowser ||= recent && isChatBrowserFamilyTool(name);
      usedOrganism ||= recent && isChatOrganismActionTool(name);
      organismRoute ||= index > currentTurnStart && ORGANISM_ENTRY_TOOLS.has(name);
    }
    if (message.role === "tool" && message.name === TOOL_SEARCH_TOOL_NAME) {
      for (const name of toolSearchResultNames(message.content)) wanted.add(name);
    }
    if (recent && message.role === "developer" && typeof message.content === "string" && surface.mode !== "lean") {
      if (
        parseChatWorkflowTurnRouteControl(message.content) !== undefined ||
        parseChatWorkflowTaskTreeContinuationControl(message.content) !== undefined
      ) {
        organismRoute = true;
        usedOrganism = true;
      }
      for (const name of parseChatWorkflowStatusInspectionControl(message.content)?.suggestedTools ?? []) {
        wanted.add(name);
      }
    }
  });
  if (surface.mode === "lean") {
    return { loaded: new Set([...present].filter((name) => wanted.has(name))), organismRoute: false };
  }
  const userText = latestUserText(request);
  if (usedOrganism || ORGANISM_INTENT_PATTERNS.some((pattern) => pattern.test(userText))) {
    for (const name of CHAT_ORGANISM_FAMILY_TOOL_NAMES) wanted.add(name);
  }
  if (usedBrowser || BROWSER_INTENT_PATTERNS.some((pattern) => pattern.test(userText))) {
    for (const name of present) if (isChatBrowserFamilyTool(name)) wanted.add(name);
  }
  for (const [tool, pattern] of DOCUMENT_INTENTS) if (pattern.test(userText)) wanted.add(tool);
  for (const name of present) if (mentionsToolName(userText, name)) wanted.add(name);
  return { loaded: new Set([...present].filter((name) => wanted.has(name))), organismRoute };
}

/** The operator named the tool itself (`run safety_status`), not a file sharing its name. */
function mentionsToolName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![\\w./-])${escaped}${NOT_IN_PATH}`, "u").test(text);
}

function withLoadedInstructions(messages: readonly Message[], lines: readonly string[]): Message[] {
  const addendum = ["# Loaded tools", ...lines].join("\n");
  // Append as a trailing developer message so the cached system message prefix is never mutated when tools load.
  return [...messages, { role: "developer", content: addendum }];
}

/**
 * Shape one main-chat request to the tool surface: withhold deferred tools that are not loaded, and
 * add the operating guidance of the ones that are. Requests from other agents (society members,
 * verifiers, organs), and passes whose tool list the host narrowed on purpose, pass unchanged.
 */
export function shapeChatToolSurfaceRequest(request: ModelRequest, surface: ChatToolSurface): ModelRequest {
  if (surface.deferred.size === 0 || request.agent.id !== CHAT_TOOL_SURFACE_AGENT_ID) return request;
  const allowlist = request.agent.tools === undefined ? undefined : new Set(request.agent.tools);
  if (allowlist !== undefined && [...surface.deferred].some((name) => !allowlist.has(name))) return request;
  const { loaded, organismRoute } = chatToolSurfaceLoad(request, surface);
  // On the minimal-entropy lean headless surface, strip heuristic status-inspection / auto-route
  // developer control messages so autonomous engineering prompts mentioning words like "status",
  // "progress", or "current" are never hijacked into startNewWork:false workflow status checks.
  const baseMessages = surface.mode === "lean"
    ? request.messages.filter((message) => {
        if (message.role !== "developer" || typeof message.content !== "string") return true;
        if (parseChatWorkflowStatusInspectionControl(message.content) !== undefined) return false;
        const route = parseChatWorkflowTurnRouteControl(message.content);
        if (route !== undefined && route.source !== "operator") return false;
        return true;
      })
    : request.messages;
  // Loaded tools go AFTER the base list, so the base tools' serialized prefix is the same on every
  // request whatever is loaded.
  const baseTools = request.tools.filter((tool) => !surface.deferred.has(tool.name));
  const tools = [...baseTools, ...request.tools.filter((tool) => loaded.has(tool.name))];
  const lines = loaded.size === 0
    ? []
    : loadedCapabilityInstructionLines({
        baseNames: new Set(baseTools.map((tool) => tool.name)),
        loadedNames: loaded,
        organismRoute,
      });
  if (tools.length === request.tools.length && lines.length === 0 && baseMessages.length === request.messages.length) return request;
  return {
    ...request,
    tools,
    ...(lines.length > 0
      ? { messages: withLoadedInstructions(baseMessages, lines) }
      : baseMessages.length !== request.messages.length
        ? { messages: baseMessages }
        : {}),
  };
}

/**
 * Stateless provider wrapper applying {@link shapeChatToolSurfaceRequest}. It sits INSIDE the
 * organism-entry wrapper, so that wrapper still sees the full inventory it forces `run_task_tree`
 * from; only what reaches the vendor is narrowed. The runtime's callable check reads the agent's
 * full inventory, so every withheld tool remains executable.
 */
export function createDeferredToolsProvider(provider: ModelProvider, surface: ChatToolSurface): ModelProvider {
  if (surface.deferred.size === 0) return provider;
  const spendBinding = provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  const wrapped: ModelProvider = {
    get id() { return provider.id; },
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => createDeferredToolsProvider(map(provider), surface),
    generate: (request) => provider.generate(shapeChatToolSurfaceRequest(request, surface)),
    ...(provider.stream !== undefined
      ? { stream: (request: ModelRequest) => provider.stream!(shapeChatToolSurfaceRequest(request, surface)) }
      : {}),
  };
  Object.defineProperties(wrapped, {
    limits: { enumerable: true, configurable: true, get: () => provider.limits },
    keepsTurnHints: { enumerable: true, configurable: true, get: () => provider.keepsTurnHints },
    route: { enumerable: true, configurable: true, get: () => provider.route },
  });
  return keepInternalCallsOnGenerate(provider, wrapped);
}
