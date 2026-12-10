// Reading GitHub Actions expressions for the workflow policy (rules-access.mjs, rules-supply.mjs).
//
// An expression starts at `${{` and ends at the first `}}` outside a string literal: this is the scan
// GitHub's own template reader runs (actions/languageservices workflow-parser, template-reader.ts,
// parseScalar; the runner's TemplateReader is the same): a single quote toggles "inside a literal", so
// `'it''s'` toggles twice and stays one literal, and a `}}` inside quotes does not end the expression.
// An expression with no closing `}}` is one GitHub refuses; here the rest of the text is read as its
// body, so a reference in it is still seen (fail closed). Fix round 2: the reader had ended an
// expression at the first `}}` even inside a literal, so `${{ format('}}{0}', X) }}` hid X.
//
// Context and property names compare case-insensitively in GitHub expressions, so the references
// are lower-cased: `SECRETS.X`, `secrets['X']` and `Secrets.x` are all `secrets.x`.

const OPEN = "${{";
// Context names and property names are case-insensitive in GitHub expressions, so the match is too.
// A path step is `.name` or `.*`; an index by a literal was rewritten to `.name` before matching, so a
// `[` that follows a match is a computed index (`secrets[inputs.name]`): the reference becomes
// `<path>.*` (any property), and the index's own references are matched on their own.
const CONTEXT_REF = /(?<![.\w-])(github|inputs|steps|env|secrets|vars|needs|matrix|strategy|runner|job|jobs)\b((?:\.[A-Za-z_*][\w-]*)*)(\s*\[)?/gi;

/** The body of every `${{ }}` in a text, as GitHub delimits them. Pure. */
export function expressionBodies(text) {
  const raw = String(text);
  const bodies = [];
  let start = raw.indexOf(OPEN);
  while (start !== -1) {
    let inString = false;
    let end = -1;
    for (let i = start + OPEN.length; i < raw.length - 1; i += 1) {
      if (raw[i] === "'") inString = !inString;
      else if (!inString && raw[i] === "}" && raw[i + 1] === "}") {
        end = i;
        break;
      }
    }
    if (end === -1) {
      bodies.push(raw.slice(start + OPEN.length)); // unclosed: GitHub refuses it; read the rest anyway
      break;
    }
    bodies.push(raw.slice(start + OPEN.length, end));
    start = raw.indexOf(OPEN, end + 2);
  }
  return bodies;
}

/**
 * The context references inside every `${{ }}` of a string, lower-cased as GitHub compares them
 * (`SECRETS.X` is `secrets.x`; a bare `secrets`, as in `toJSON(secrets)`, is the whole context). Pure.
 */
export function contextRefs(text) {
  const refs = [];
  for (const expression of expressionBodies(text)) {
    // An index by a literal (github.event['issue']) is a path step; any other string literal is data.
    const body = expression.replace(/\[\s*'((?:[^']|'')*)'\s*\]/g, (_, name) => `.${name.replace(/''/g, "'")}`).replace(/'(?:[^']|'')*'/g, "''");
    for (const ref of body.matchAll(CONTEXT_REF)) refs.push(`${ref[1]}${ref[2]}${ref[3] ? ".*" : ""}`.toLowerCase());
  }
  return refs;
}

/** The context references of one YAML value; an `if:` value is an expression even without `${{ }}`. Pure. */
export function refsOfValue(text, path) {
  const key = path[path.length - 1];
  return contextRefs(key === "if" && !String(text).includes(OPEN) ? `${OPEN} ${text} }}` : text);
}

/** A reference to a secret other than the job's own GITHUB_TOKEN (or to the whole context). Pure. */
export const isSecretRef = (ref) => (ref === "secrets" || ref.startsWith("secrets.")) && ref !== "secrets.github_token";
