/**
 * Local-only mode (`OMEGA_LOCAL_ONLY=1`), as `@omega/memory/local-only`: the rule and the sender. It is here because this
 * package sends too and is below all others; `@omega/core` exports it on.
 */
export {
  LOCAL_ONLY_ERROR_CODE,
  LocalOnlyError,
  assertLocalOnlyUrl,
  isLocalModelBaseUrl,
  localOnlyBlockReason,
  localOnlyEnabled,
  localOnlyRedirectError,
} from "./local-only-rule.js";
export { localOnlyFetch } from "./same-host-fetch.js";
