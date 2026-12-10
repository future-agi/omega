/**
 * @module highlight/javascript
 *
 * JavaScript fences. The lexer is highlight/_js.mjs, shared with TypeScript.
 */

import { JS_WORDS, lexScript } from "./_js.mjs";
import { languageFrom } from "./_scan.mjs";

export const language = languageFrom(["js", "javascript", "mjs", "cjs", "jsx"], (code, tokens) => lexScript(code, tokens, JS_WORDS));
