/**
 * Local-only mode: the rule is in `@omega/memory/local-only`, the package below this one, and the one checked sender in
 * same-host-fetch.ts. What needs a model provider is in local-only-provider.ts, so that a small module that asks for the
 * setting does not load the model code.
 */
export {
  LOCAL_ONLY_ERROR_CODE,
  LocalOnlyError,
  assertLocalOnlyUrl,
  localOnlyBlockReason,
  localOnlyEnabled,
} from "@omega/memory/local-only";
export { localOnlyFetch } from "./same-host-fetch.js";
