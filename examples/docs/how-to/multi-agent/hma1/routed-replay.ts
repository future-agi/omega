/**
 * Wire replay by content instead of by order, for the multi-agent how-tos whose model calls overlap.
 *
 * Moved to `@omega/core/testing` (`withRoutedReplay`, `lastUserText`, `Responder`, `ErrorReply`). This
 * file re-exports them so code written against it keeps working; import from `@omega/core/testing`.
 */

export { lastUserText, withRoutedReplay, type ErrorReply, type Responder } from "@omega/core/testing";
