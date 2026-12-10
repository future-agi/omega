// The Studio server's public surface. The HTTP server lives in http/, its routes in routes/, the project
// it serves in project/, and graph projection in graph/.

import type { AgentWorkflow, AgentWorkflowRunnerOptions, OmegaWorkflowLike } from "@omega/core";
import type { StudioManifest } from "@omega/studio-protocol";
import type { StudioWorkflowApp } from "./runs/executor.js";

export { startStudioServer, type StudioServerHandle, type StudioServerOptions } from "./http/server.js";
export { studioRequestForbiddenReason } from "./http/local-guard.js";

export interface StudioWorkflowFixture {
  readonly workflow: AgentWorkflow;
  readonly runnerOptions?: Omit<AgentWorkflowRunnerOptions, "onEvent">;
  readonly manifest?: Partial<Pick<StudioManifest, "workflowVersion" | "metadata">>;
  /**
   * An OmegaApp: runs and resumes go through app.runWorkflow and app.resumeWorkflow, so the workflow's own
   * tools and carried guardrails apply, in a fresh process too. Without one, the bare runner runs the graph.
   */
  readonly app?: StudioWorkflowApp;
  /** The workflow as the module defined it (with its tool and agent objects); `workflow` is its graph. */
  readonly definition?: OmegaWorkflowLike;
}
