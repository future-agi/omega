// The readable page a browser gets from a share link: one concern. It is rendered on the server from the public tree
// (public-run.ts), needs no script and no sign-in, and shows the run's question, its answer and its steps in plain words
// with the dates the link was shared and expires. Every value a run recorded is escaped; no identifier is printed.

import { createHash } from "node:crypto";
import { ownField, regExpTest } from "../own-fields.js";

const STYLE = `
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--line:#d6d3d1;--card:#fff;--ok:#166534;--bad:#b91c1c;--accent:#1d4ed8}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#f5f5f4;--muted:#a8a29e;--line:#44403c;--card:#1c1b1a;--ok:#4ade80;--bad:#f87171;--accent:#93c5fd}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.5rem;line-height:1.25;margin:.25rem 0 .5rem;overflow-wrap:anywhere}
h2{font-size:1.1rem;margin:2rem 0 .5rem}
h3{font-size:1rem;margin:0 0 .25rem;overflow-wrap:anywhere}
.kicker{margin:0;color:var(--muted);font-size:.85rem;text-transform:uppercase;letter-spacing:.04em}
.meta{margin:0;color:var(--muted);font-size:.9rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:.5rem;padding:.75rem 1rem;margin:.5rem 0}
.text{white-space:pre-wrap;overflow-wrap:anywhere;margin:.25rem 0}
ol.steps{list-style:none;margin:0;padding:0}
ol.steps ol.steps{margin:.5rem 0 0 .75rem;border-left:2px solid var(--line);padding-left:.75rem}
.badge{display:inline-block;font-size:.75rem;border:1px solid var(--line);border-radius:999px;padding:0 .5rem;margin-left:.25rem;color:var(--muted)}
.badge.ok{color:var(--ok)}.badge.bad{color:var(--bad)}
dl{margin:.25rem 0}dt{font-weight:600;font-size:.85rem;color:var(--muted);margin-top:.35rem}dd{margin:0 0 0 .75rem;overflow-wrap:anywhere}
ul{margin:.25rem 0;padding-left:1.25rem}
details{margin:.25rem 0}summary{cursor:pointer;color:var(--accent)}
.err{color:var(--bad);margin:.25rem 0;overflow-wrap:anywhere}
footer{margin-top:2.5rem;color:var(--muted);font-size:.85rem}
`;

/** The page's policy: no script, no network, only its own inline style (by hash), and it cannot be framed. */
export const SHARED_PAGE_CSP = [
  "default-src 'none'", `style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"
].join("; ");

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const MAX_TEXT = 20_000;
const MAX_DEPTH = 5;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Keys that name an identifier or only count nothing: not shown. */
const HIDDEN_KEY = /^(?:id|ids|.*Ids?|learningItems|memoriesWritten)$/;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function when(stamp: string): string {
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return "an unknown time";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}
function words(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-:]+/g, " ").trim().toLowerCase();
  return spaced === "" ? "step" : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
function duration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}
const STATUS: Readonly<Record<string, readonly [string, string]>> = {
  succeeded: ["Done", "ok"], failed: ["Failed", "bad"], cancelled: ["Cancelled", ""], running: ["Running", ""], waiting: ["Waiting for a person", ""],
  interrupted: ["Stopped early", "bad"], "not-run": ["Did not run", ""], waited: ["Waited for a person", ""]
};
const badge = (status: unknown): string => {
  const [label, tone] = STATUS[String(status)] ?? [words(String(status)), ""];
  return `<span class="badge${tone === "" ? "" : ` ${tone}`}">${escapeHtml(label)}</span>`;
};

function shortText(text: string): string {
  return escapeHtml(text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(shortened)` : text);
}

/** A recorded value in plain words: text as text, a list as a list, an object as labelled lines. Never JSON. */
function plain(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return `<p class="text">Nothing recorded.</p>`;
  if (typeof value === "string") return `<p class="text">${shortText(value)}</p>`;
  if (typeof value === "number" || typeof value === "boolean") return `<p class="text">${escapeHtml(String(value))}</p>`;
  if (depth >= MAX_DEPTH) return `<p class="text">…</p>`;
  if (Array.isArray(value)) {
    if (value.length === 0) return `<p class="text">None.</p>`;
    if (value.every((item) => isRecord(item) && typeof item.role === "string" && "content" in item)) {
      return value.map((item) => {
        const message = item as Record<string, unknown>;
        return `<div><strong>${escapeHtml(words(String(message.role)))}</strong>${plain(message.content, depth + 1)}</div>`;
      }).join("");
    }
    return `<ul>${value.map((item) => `<li>${plain(item, depth + 1)}</li>`).join("")}</ul>`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([key, item]) => !regExpTest(HIDDEN_KEY, key) && item !== null && item !== undefined
      && !(Array.isArray(item) && item.length === 0) && !(isRecord(item) && Object.keys(item).length === 0));
    if (entries.length === 0) return `<p class="text">Nothing recorded.</p>`;
    return `<dl>${entries.map(([key, item]) => `<dt>${escapeHtml(words(key))}</dt><dd>${plain(item, depth + 1)}</dd>`).join("")}</dl>`;
  }
  return `<p class="text">${escapeHtml(String(value))}</p>`;
}

/** What a step's value says as the run's question or answer: an agent's `content` text alone, otherwise the value in plain words. */
function answerOf(value: unknown): string {
  if (isRecord(value) && typeof value.content === "string") return plain(spoken(value.content));
  return plain(value);
}

/** Text that is itself a JSON object or list (a model asked for JSON) read as the value it holds, so it shows as labelled lines, not braces. */
function spoken(text: string): unknown {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") && trimmed.endsWith("}")) && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) return text;
  try { const value: unknown = JSON.parse(trimmed); return value !== null && typeof value === "object" ? value : text; } catch { return text; }
}

const KIND: Readonly<Record<string, string>> = { input: "Input", output: "Output", agent: "Agent", decision: "Decision", tool: "Tool", workflow: "Workflow", map: "Map" };

function details(label: string, value: unknown): string {
  return `<details><summary>${escapeHtml(label)}</summary>${plain(value)}</details>`;
}

function stepHtml(node: Record<string, unknown>, position: number, children: string): string {
  const name = words(String(node.nodeId ?? "step"));
  const label = typeof node.nodeKind === "string" ? (KIND[node.nodeKind] ?? words(node.nodeKind).toLowerCase()) : undefined;
  const kind = label === undefined || label.toLowerCase() === name.toLowerCase() ? "" : ` (${escapeHtml(label)})`;
  const time = duration(node.durationMs);
  return `<li class="card"><h3>${position}. ${escapeHtml(name)}${kind} ${badge(ownField(node, "status"))}</h3>`
    + (time === "" ? "" : `<p class="meta">Took ${escapeHtml(time)}</p>`)
    + (typeof node.error === "string" && node.error !== "" ? `<p class="err">${shortText(node.error)}</p>` : "")
    + details("What it was given", node.input) + details("What it produced", node.output) + children + `</li>`;
}
function modelHtml(node: Record<string, unknown>): string {
  const call = isRecord(node.call) ? node.call : {};
  const content = isRecord(call.content) ? call.content : undefined;
  const time = duration(node.durationMs);
  return `<li class="card"><h3>Model call: ${escapeHtml(String(call.model ?? "model"))} ${badge(ownField(node, "status"))}</h3>`
    + (time === "" ? "" : `<p class="meta">Took ${escapeHtml(time)}</p>`)
    + (content === undefined ? `<p class="meta">The prompt and the reply were not kept.</p>` : details("What it was sent", content.prompt) + details("What it answered", content.response))
    + `</li>`;
}
function toolHtml(node: Record<string, unknown>): string {
  const call = isRecord(node.call) ? node.call : {};
  const time = duration(node.durationMs);
  return `<li class="card"><h3>Tool call: ${escapeHtml(String(call.toolName ?? "tool"))} ${badge(ownField(node, "status"))}</h3>`
    + (time === "" ? "" : `<p class="meta">Took ${escapeHtml(time)}</p>`)
    + (typeof call.error === "string" && call.error !== "" ? `<p class="err">${shortText(call.error)}</p>` : "")
    + (ownField(call, "arguments") === null || ownField(call, "arguments") === undefined ? "" : details("What it was asked", ownField(call, "arguments")))
    + (call.result === undefined ? "" : details("What it returned", call.result)) + `</li>`;
}
function waitHtml(node: Record<string, unknown>): string {
  const decision = typeof node.decision === "string" ? `Decision: ${words(node.decision).toLowerCase()}.` : node.withdrawn === true ? "The question was withdrawn." : "";
  return `<li class="card"><h3>Waited for a person${typeof node.label === "string" && node.label !== "" ? `: ${escapeHtml(node.label)}` : ""} ${badge(ownField(node, "status"))}</h3>`
    + (decision === "" ? "" : `<p class="meta">${escapeHtml(decision)}</p>`) + `</li>`;
}

function stepsHtml(nodes: readonly Record<string, unknown>[]): string {
  const calls = new Map<string, Record<string, unknown>[]>();
  for (const node of nodes) {
    if (typeof node.parentId === "string" && node.kind !== "step") calls.set(node.parentId, [...(calls.get(node.parentId) ?? []), node]);
  }
  const callHtml = (node: Record<string, unknown>) => node.kind === "model" ? modelHtml(node) : node.kind === "tool" ? toolHtml(node) : waitHtml(node);
  let position = 0;
  const parts: string[] = [];
  const claimed = new Set<string>();
  for (const node of nodes) {
    if (node.kind === "step") {
      position += 1;
      const mine = calls.get(String(node.id)) ?? [];
      mine.forEach((call) => claimed.add(String(call.id)));
      parts.push(stepHtml(node, position, mine.length === 0 ? "" : `<ol class="steps">${mine.map(callHtml).join("")}</ol>`));
    }
  }
  for (const node of nodes) if (node.kind !== "step" && !claimed.has(String(node.id))) parts.push(callHtml(node));
  return parts.length === 0 ? `<p class="meta">No steps were recorded.</p>` : `<ol class="steps">${parts.join("")}</ol>`;
}

export interface SharedPageInput {
  /** The public tree (publicRun's answer). */
  readonly run: unknown;
  readonly sharedAt: string;
  readonly expiresAt: string;
}

/** The share page: the question, the answer, the steps, and when the link was shared and when it expires. */
export function renderSharedPage(input: SharedPageInput): string {
  const run = isRecord(input.run) ? input.run : {};
  const nodes = (Array.isArray(run.nodes) ? run.nodes : []).filter(isRecord);
  const steps = nodes.filter((node) => node.kind === "step");
  const first = steps.find((node) => node.nodeKind === "input") ?? steps[0];
  const last = [...steps].reverse().find((node) => node.nodeKind === "output") ?? [...steps].reverse().find((node) => ownField(node, "status") === "succeeded");
  const question = first === undefined ? undefined : first.output ?? first.input;
  const failed = steps.find((node) => ownField(node, "status") === "failed" && typeof node.error === "string");
  const headline = isRecord(question) && typeof question.question === "string" ? question.question : typeof question === "string" ? question : "A shared run";
  const title = headline.length > 120 ? `${headline.slice(0, 117)}...` : headline;
  const finished = typeof run.endedAt === "string" ? ` The run ended ${escapeHtml(when(run.endedAt))}.` : "";
  const answer = ownField(run, "status") === "succeeded" && last !== undefined ? answerOf(last.output)
    : failed !== undefined ? `<p class="err">The run did not finish: ${shortText(String(failed.error))}</p>`
      : `<p class="meta">The run ${escapeHtml(String(ownField(run, "status") ?? "ended")).toLowerCase()} before it gave an answer.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} - shared run</title><style>${STYLE}</style></head>
<body><main>
<header><p class="kicker">Shared run, read only</p><h1>${escapeHtml(title)}</h1>
<p class="meta">Shared on ${escapeHtml(when(input.sharedAt))}. This link expires on ${escapeHtml(when(input.expiresAt))}.${finished}</p></header>
<section aria-labelledby="q"><h2 id="q">Question</h2><div class="card">${question === undefined ? `<p class="meta">Nothing recorded.</p>` : isRecord(question) && typeof question.question === "string" && Object.keys(question).length === 1 ? plain(question.question) : plain(question)}</div></section>
<section aria-labelledby="a"><h2 id="a">Answer</h2><div class="card">${answer}</div></section>
<section aria-labelledby="s"><h2 id="s">Steps</h2>${stepsHtml(nodes)}</section>
<footer><p>This is a read-only copy of a run, taken when it was shared. It does not change. Whoever shared it can turn this link off at any time.</p></footer>
</main></body></html>
`;
}

/** The page for a link that does not work (unknown, expired, revoked, or sharing off): one wording for every cause. */
export function renderGonePage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>Link not available</title><style>${STYLE}</style></head>
<body><main><header><h1>This link has expired or was revoked</h1><p class="meta">Ask the person who sent it for a new one.</p></header></main></body></html>
`;
}

/** The page for too many reads. */
export function renderBusyPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Too many requests</title><style>${STYLE}</style></head>
<body><main><header><h1>Too many requests</h1><p class="meta">Try again in a minute.</p></header></main></body></html>
`;
}
