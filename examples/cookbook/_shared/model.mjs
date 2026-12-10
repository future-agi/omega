/**
 * Moved to @omega/core/testing. This file re-exports it so code written against it keeps working.
 * Import from "@omega/core/testing" instead; this file is deleted after the launch cleanup.
 *
 * `scriptedModel` plays one scripted turn per call and records each request; `liveOrScripted` swaps in
 * the model OMEGA_LIVE_MODEL names, behind a call cap. docs/public-docs/reference/core/testing.md lists
 * every name and option.
 */
export {
  createLiveModel,
  functionModel,
  isLive,
  lastToolOutputs,
  LIVE_ENV_VARS,
  liveModelName,
  liveModelSpec,
  liveOrScripted,
  scriptedModel,
  toolOutputs,
  withCallBudget
} from "@omega/core/testing";
