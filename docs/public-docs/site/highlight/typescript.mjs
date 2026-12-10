/**
 * @module highlight/typescript
 *
 * TypeScript fences: the JavaScript lexer (highlight/_js.mjs) plus the type keywords
 * (`interface`, `type`, `keyof`, `string`, …). A type keyword used as an object key
 * (`{ type: "text" }`) or a property (`event.type`) is still read as a key or property.
 */

import { lexScript, TS_WORDS } from "./_js.mjs";
import { languageFrom } from "./_scan.mjs";

export const language = languageFrom(["ts", "typescript", "mts", "cts", "tsx"], (code, tokens) => lexScript(code, tokens, TS_WORDS));
