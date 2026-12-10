import {
  workflowOverrideSocietyRouting,
  type ChatWorkflowRouteOverride,
  type ChatWorkflowSocietyRouting,
} from "./workflow-route-override.js";

export interface ChatWorkflowRouteStateChange {
  readonly mode: ChatWorkflowRouteOverride;
  readonly societyRouting: ChatWorkflowSocietyRouting;
}

export interface ChatWorkflowRouteStateOptions {
  readonly initialMode?: ChatWorkflowRouteOverride;
  readonly onChange?: (change: ChatWorkflowRouteStateChange) => void;
}

export interface ChatWorkflowRouteState {
  readonly getMode: () => ChatWorkflowRouteOverride;
  readonly setMode: (mode: ChatWorkflowRouteOverride) => ChatWorkflowRouteStateChange;
  readonly reset: () => ChatWorkflowRouteStateChange;
}

export function createChatWorkflowRouteState(
  options: ChatWorkflowRouteStateOptions = {}
): ChatWorkflowRouteState {
  let mode = options.initialMode ?? "auto";

  const setMode = (next: ChatWorkflowRouteOverride): ChatWorkflowRouteStateChange => {
    mode = next;
    const change = {
      mode,
      societyRouting: workflowOverrideSocietyRouting(mode),
    };
    options.onChange?.(change);
    return change;
  };

  return {
    getMode: () => mode,
    setMode,
    reset: () => setMode("auto"),
  };
}
