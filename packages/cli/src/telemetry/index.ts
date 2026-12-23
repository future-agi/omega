export {
  DEFAULT_POSTHOG_API_KEY,
  DEFAULT_POSTHOG_HOST,
  FIRST_RUN_TELEMETRY_NOTICE,
  bumpTelemetryConfigEpoch,
  ensureTelemetryInstallId,
  getTelemetryConfigEpoch,
  isCiEnvironment,
  isTestEnvironment,
  maybeConsumeFirstRunTelemetryNotice,
  omegaHomeDirectory,
  readTelemetryState,
  resolveTelemetryConfig,
  setTelemetryEnabled,
  telemetryStatePath,
  writeTelemetryState,
  type ResolveTelemetryOptions,
  type ResolvedTelemetryConfig,
  type TelemetryDisableReason,
  type TelemetryStateFile,
} from "./config.js";
export {
  EXIT_REASONS,
  exitNoteOf,
  exitReasonProperties,
  noteExitError,
  noteExitReason,
  takeExitNote,
  withExitReason,
  type ExitReason,
} from "./exit-reason.js";
export {
  installCrashHook,
  isOwnStreamGone,
  type CrashHookOptions,
  type CrashHookStart,
} from "./crash-hook.js";
export {
  buildScrubbedCrashReport,
  scrubCrashText,
  type CrashScrubOptions,
  type ScrubbedCrashReport,
} from "./crash-scrub.js";
export { namedProject, passOnNamedProject } from "./named-project.js";
export {
  appendToTelemetryQueue,
  clearTelemetryQueue,
  loadTelemetryQueue,
  MAX_TELEMETRY_EVENT_AGE_MS,
  MAX_TELEMETRY_QUEUE_BYTES,
  MAX_TELEMETRY_QUEUE_EVENTS,
  saveTelemetryQueue,
  telemetryQueuePath,
  type QueuedTelemetryEvent,
} from "./queue.js";
export {
  COMMON_TELEMETRY_PROPERTIES,
  EVENT_PROPERTY_ALLOWLIST,
  KNOWN_CLI_SUBCOMMANDS,
  LOGIN_FAILURE_REASONS,
  bucketDurationMs,
  classifyEndpointKind,
  classifyTelemetryErrorClass,
  isExpectedCliUserError,
  sanitizeCliSubcommand,
  sanitizeTelemetryProperties,
  telemetryHttpStatus,
  type LoginFailureReason,
  type TelemetryEventName,
  type TelemetryPrimitive,
} from "./schema.js";
export {
  acquireFlushLock,
  DETACHED_SEND_TIMEOUT_MS,
  FLUSH_CHILD_DEADLINE_MS,
  FLUSH_LOCK_STALE_MS,
  releaseFlushLock,
  runTelemetryFlushChild,
  spawnDetachedFlush,
  TELEMETRY_FLUSH_ARG,
  TELEMETRY_FLUSH_TOKEN_ENV,
  telemetryFlushLockPath,
  type SpawnDetachedFlushOptions,
} from "./detached-flush.js";
export {
  DEFAULT_EXIT_FLUSH_TIMEOUT_MS,
  createTelemetryClient,
  getTelemetryClient,
  resetTelemetryClientForTests,
  type TelemetryClient,
  type TelemetryClientOptions,
} from "./client.js";
export { reportUnhandledRejection } from "./unhandled-rejection.js";
export { telemetryCommand, type TelemetryCommandIo } from "./telemetry-command.js";
