import type { OrganismWorkflowChoice } from "./organism-workflow-choice.js";
import type { ChatWorkflowTaskTreeRoute, ChatWorkflowTurnRoute } from "./workflow-turn-route.js";

export interface ChatWorkflowTaskTreeRoutePolicyInput {
  readonly route: ChatWorkflowTurnRoute;
  readonly choice: OrganismWorkflowChoice;
  readonly societyRoutesViaTaskTree: boolean;
  readonly requireOrganismChoice?: boolean;
  readonly multimodalInput?: boolean;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute;
}

export function resolveChatWorkflowTaskTreeRoute(
  input: ChatWorkflowTaskTreeRoutePolicyInput,
): ChatWorkflowTaskTreeRoute | undefined {
  if (!input.societyRoutesViaTaskTree || input.multimodalInput === true) {
    return undefined;
  }
  if (input.requireOrganismChoice === true && input.choice.route !== "organism") {
    return undefined;
  }
  if (input.route.routeMode === "society" || input.route.routeMode === "elastic") {
    return input.route.routeMode;
  }
  if (input.route.routeMode === "organism") {
    return input.preferredOrganismTaskTreeRoute ?? "elastic";
  }
  return undefined;
}
