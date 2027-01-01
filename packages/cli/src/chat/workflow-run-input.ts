import type { Message, RunInput } from "@omega/core";
import {
  decideOrganismWorkflowChoice,
  operatorRouteOptsIntoSignalRouting,
  type OrganismWorkflowChoice,
} from "./organism-workflow-choice.js";
import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import {
  chatWorkflowTurnRouteControlMessage,
  resolveChatWorkflowTurnRoute,
  type ChatWorkflowTaskTreeRoute,
  type ChatWorkflowTurnRoute,
  type ChatWorkflowTurnRouteControlMessage,
} from "./workflow-turn-route.js";
import { resolveChatWorkflowTaskTreeRoute } from "./workflow-task-tree-routing.js";
import {
  chatWorkflowTaskTreeContinuationControlMessageFromPrompt,
  type ChatWorkflowTaskTreeContinuationControlMessage,
} from "./workflow-task-tree-continuation-control.js";
import {
  chatWorkflowStatusInspectionControlMessage,
  type ChatWorkflowStatusInspectionControlMessage,
} from "./workflow-status-inspection-control.js";
import { turnOriginRunFields, withTurnOrigin } from "./transcript-turns.js";

export interface ChatWorkflowRunInputOptions {
  readonly input: RunInput["input"];
  /** The text the chat stores as this turn's user row; says whether the user wrote it (`withTurnOrigin`). */
  readonly rowText?: string;
  /** What wrote that row when the user did not. */
  readonly rowTag?: string | undefined;
  readonly routeText: string;
  readonly history: readonly Message[];
  readonly sessionId?: string;
  readonly workspaceId?: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  /** The chat's workspace root, for whether the turn is about Omega's own repository (`taskTreeRequestConcernsOmega`). */
  readonly workspaceRoot?: string | undefined;
  readonly override?: ChatWorkflowRouteOverride;
  readonly backgroundMerge?: boolean;
  readonly societyRoutesViaTaskTree?: boolean;
  readonly societyModeOn?: boolean;
  readonly societyAutoMode?: boolean;
  readonly societyElasticMode?: boolean;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute;
  /** Opt-in signal auto-routing (`OMEGA_CHAT_ORGANISM_AUTO=1`); off means only explicit asks route organism. */
  readonly organismAutoRoute?: boolean;
  /** A person types this chat: without the opt-in above, words alone start no agents (`modelDecides`). */
  readonly personAtTerminal?: boolean;
}

export interface ChatWorkflowRunInput {
  readonly runInput: RunInput;
  readonly choice: OrganismWorkflowChoice;
  readonly route: ChatWorkflowTurnRoute;
  readonly history: readonly Message[];
  readonly routeControl?: ChatWorkflowTurnRouteControlMessage | ChatWorkflowTaskTreeContinuationControlMessage;
  readonly statusControl?: ChatWorkflowStatusInspectionControlMessage;
}

export function buildChatWorkflowRunInput(options: ChatWorkflowRunInputOptions): ChatWorkflowRunInput {
  const choice = decideOrganismWorkflowChoice({
    text: options.routeText,
    autoRoute: options.organismAutoRoute === true,
    modelDecides: options.personAtTerminal === true && options.organismAutoRoute !== true,
  });
  const route = resolveChatWorkflowTurnRoute({
    override: options.override ?? "auto",
    text: options.routeText,
    backgroundMerge: options.backgroundMerge === true,
    choice,
    societyModeOn: options.societyModeOn ?? false,
    societyAutoMode: options.societyAutoMode ?? false,
    societyElasticMode: options.societyElasticMode ?? false,
  });
  const preferredOrganismTaskTreeRoute = route.source === "continuation" ? undefined : options.preferredOrganismTaskTreeRoute ??
    (route.routeMode === "organism" ? "elastic" : undefined);
  const taskTreeRoute = resolveChatWorkflowTaskTreeRoute({
    route,
    choice,
    societyRoutesViaTaskTree: options.societyRoutesViaTaskTree === true,
    ...(preferredOrganismTaskTreeRoute !== undefined ? { preferredOrganismTaskTreeRoute } : {}),
  });
  const continuationControl = typeof options.routeText === "string"
    ? chatWorkflowTaskTreeContinuationControlMessageFromPrompt(options.routeText)
    : undefined;
  const routeControl = route.source === "continuation" ? undefined : continuationControl ?? (() => {
    const forcedTaskTreeRoute = taskTreeRoute ?? preferredOrganismTaskTreeRoute;
    if (forcedTaskTreeRoute !== undefined) {
      return chatWorkflowTurnRouteControlMessage(
        { routeMode: "organism", source: route.source },
        choice,
        { forceTaskTree: true, taskTreeRoute: forcedTaskTreeRoute, text: options.routeText, workspaceRoot: options.workspaceRoot },
      );
    }
    return chatWorkflowTurnRouteControlMessage(route, choice, { text: options.routeText, workspaceRoot: options.workspaceRoot });
  })();
  // Words such as "running", "current" or "failed" stand in ordinary requests ("run the tests and tell me which failed"): they
  // start this note only where the words may choose the way, and then only for a message that does nothing but ask.
  const wordsMayRoute = options.organismAutoRoute === true || operatorRouteOptsIntoSignalRouting(options.override ?? "auto");
  const statusControl = routeControl === undefined && wordsMayRoute
    ? chatStatusQuestionControl(options.routeText)
    : undefined;
  const history: Message[] = routeControl !== undefined
    ? [...options.history, routeControl]
    : statusControl !== undefined
      ? [...options.history, statusControl]
    : [...options.history];
  const runInput: RunInput = {
    input: options.input,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(options.rowText !== undefined ? turnOriginRunFields(withTurnOrigin({ role: "user", content: options.rowText }, options.rowTag), options.input) : {}),
  };
  return {
    runInput,
    choice,
    route,
    history,
    ...(routeControl !== undefined ? { routeControl } : {}),
    ...(statusControl !== undefined ? { statusControl } : {}),
  };
}

/**
 * The status note for a message that only asks how the work stands. The note forbids the model to start anything, so a
 * message that also gives work, or that is not clearly such a question, goes without it: then the model reads it as it is.
 */
export function chatStatusQuestionControl(text: string): ChatWorkflowStatusInspectionControlMessage | undefined {
  return onlyAsksForStatus(text) ? chatWorkflowStatusInspectionControlMessage(text) : undefined;
}
import { onlyAsksForStatus } from "./status-question.js";
