// The `/docs` page: the OpenAPI document rendered on the server into one self-contained page. It has no
// script, font, image or stylesheet from anywhere, and its Content-Security-Policy forbids loading any.

import { STUDIO_OPERATIONS, studioMountedOperations, type StudioOperation } from "@omega/studio-protocol";

/** Nothing may load from anywhere; only the page's own inline styles apply. */
export const STUDIO_DOCS_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STYLE = `
:root { --bg: #fbfbfa; --panel: #ffffff; --text: #1d1d1f; --muted: #5f6368; --line: #e3e3e0; --accent: #2f5bd3; --code: #f3f3f1; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #161618; --panel: #1e1e21; --text: #e9e9ea; --muted: #a1a1a6; --line: #2e2e33; --accent: #8fb0ff; --code: #26262a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 920px; margin: 0 auto; padding: 32px 16px 64px; }
header p { color: var(--muted); margin: 4px 0 0; white-space: pre-line; }
h1 { font-size: 22px; margin: 0; } h2 { font-size: 17px; margin: 36px 0 4px; } h3 { font-size: 15px; margin: 0; }
.tag-note { color: var(--muted); margin: 0 0 12px; }
.op { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; margin: 10px 0; }
.op h3 { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; overflow-wrap: anywhere; }
.method { color: var(--accent); margin-right: 8px; }
.summary { margin: 6px 0 0; }
table { border-collapse: collapse; width: 100%; margin-top: 10px; font-size: 14px; }
th, td { text-align: left; padding: 4px 8px 4px 0; border-top: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 500; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
pre { background: var(--code); border-radius: 6px; padding: 10px; overflow-x: auto; }
details { border-top: 1px solid var(--line); padding: 6px 0; } summary { cursor: pointer; }
a { color: var(--accent); }
`;

/**
 * `langgraph`: omega serve also answers the LangGraph-compatible document at /openapi.json, so the page names it
 * beside the Studio one (omega dev's page never does).
 */
export function renderStudioDocsPage(document: Record<string, unknown>, options: { readonly langgraph?: boolean } = {}): string {
  const info = (document.info ?? {}) as { title?: string; version?: string; description?: string };
  const tags = (document.tags ?? []) as Array<{ name: string; description: string }>;
  const schemas = ((document.components as { schemas?: Record<string, unknown> } | undefined)?.schemas ?? {});
  const sections = tags.map((tag) => {
    const operations = [...STUDIO_OPERATIONS, ...studioMountedOperations()].filter((operation) => operation.tag === tag.name).map((operation) => renderOperation(operation, document)).join("");
    return `<section><h2>${escape(tag.name)}</h2><p class="tag-note">${escape(tag.description)}</p>${operations}</section>`;
  }).join("");
  const schemaList = Object.entries(schemas).map(([name, schema]) =>
    `<details id="schema-${escape(name)}"><summary><code>${escape(name)}</code></summary><pre>${escape(JSON.stringify(schema, null, 2))}</pre></details>`
  ).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Omega Studio API</title><style>${STYLE}</style></head>
<body><main>
<header><h1>${escape(info.title ?? "Omega Studio protocol")} <span style="color:var(--muted)">${escape(info.version ?? "")}</span></h1>
<p>${escape(info.description ?? "")}</p>
<p>Machine-readable: <a href="/studio/v1/openapi.json">/studio/v1/openapi.json</a></p>${options.langgraph === true ? '\n<p>LangGraph-compatible API: <a href="/openapi.json">/openapi.json</a></p>' : ""}</header>
${sections}
<section><h2>Schemas</h2><p class="tag-note">The JSON Schemas every response is checked against.</p>${schemaList}</section>
</main></body></html>
`;
}

/** An operation's summary as the document words it (omega serve's differs from the table's), else the table's. */
function summaryText(document: Record<string, unknown>, operation: StudioOperation): string {
  const paths = document.paths as Record<string, Record<string, { summary?: unknown }>> | undefined;
  const described = paths?.[operation.path]?.[operation.method]?.summary;
  return typeof described === "string" ? described : operation.summary;
}

/** A response's text as the document words it (omega serve's differs from the table's), else the table's. */
function responseText(document: Record<string, unknown>, operation: StudioOperation, status: string, fallback: string): string {
  const paths = document.paths as Record<string, Record<string, { responses?: Record<string, { description?: unknown }> }>> | undefined;
  const described = paths?.[operation.path]?.[operation.method]?.responses?.[status]?.description;
  return typeof described === "string" ? described : fallback;
}

/** The operation as the document lists it (omega serve's lists a refused one with only 401 and 403, and no body). */
function documented(document: Record<string, unknown>, operation: StudioOperation): { responses?: Record<string, unknown>; requestBody?: unknown } | undefined {
  const paths = document.paths as Record<string, Record<string, { responses?: Record<string, unknown>; requestBody?: unknown }>> | undefined;
  return paths?.[operation.path]?.[operation.method];
}

function renderOperation(operation: StudioOperation, document: Record<string, unknown>): string {
  const listed = documented(document, operation);
  const statuses = Object.entries(operation.responses).filter(([status]) => listed?.responses === undefined || status in listed.responses);
  const parameters = operation.parameters.length === 0 ? "" : `<table><tr><th>Parameter</th><th>In</th><th>Meaning</th></tr>${
    operation.parameters.map((item) => `<tr><td><code>${escape(item.name)}</code></td><td>${item.in}</td><td>${escape(item.description)}</td></tr>`).join("")
  }</table>`;
  const responses = `<table><tr><th>Status</th><th>Meaning</th><th>Body</th></tr>${
    statuses.map(([status, response]) => {
      const body = response.body === "html" ? "HTML page"
        : response.body === "events" ? "Event stream (<code>text/event-stream</code>)"
          : response.body === "empty" ? "No body"
          : `<a href="#schema-${escape(response.body)}"><code>${escape(response.body)}</code></a>`;
      return `<tr><td>${escape(status)}</td><td>${escape(responseText(document, operation, status, response.description))}</td><td>${body}</td></tr>`;
    }).join("")
  }</table>`;
  const heading = `<h3><span class="method">${operation.method.toUpperCase()}</span>${escape(operation.path)}</h3>`;
  const request = operation.requestBody === undefined || (listed !== undefined && listed.requestBody === undefined) ? ""
    : `<p class="summary">Body: <a href="#schema-${escape(operation.requestBody)}"><code>${escape(operation.requestBody)}</code></a></p>`;
  return `<article class="op" id="op-${escape(operation.operationId)}">${heading}` +
    `<p class="summary">${escape(summaryText(document, operation))}</p>${request}${parameters}${responses}</article>`;
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
