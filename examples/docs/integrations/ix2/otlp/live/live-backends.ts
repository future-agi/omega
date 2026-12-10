// Shared by the live backend tests in this directory: run a page's example against a real tracing
// backend, read the trace back through the backend's own API, and print it as a span tree whose
// ids are replaced by labels, so the captured output is the same on every run.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

/** One span as a backend reports it, reduced to what the tree prints. */
export interface LiveSpan {
  readonly name: string;
  readonly spanId: string;
  readonly parentId: string | undefined;
  readonly traceId: string;
  /** Start and end in any one unit per backend; only their order is used. */
  readonly start: number;
  readonly end: number;
  /** `key=value` pairs worth showing, already chosen by the backend's reader. */
  readonly details: readonly string[];
}

/** True when `url` answers any HTTP status within `timeoutMs`. */
export async function reachable(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a live test runs. The service answering is enough; with `requiredVariable` set to `1`, a
 * service that does not answer fails the test instead of skipping it, so a run that was meant to be
 * live cannot pass by skipping.
 */
export async function liveGate(name: string, url: string, requiredVariable: string): Promise<false | string> {
  if (await reachable(url)) return false;
  if (process.env[requiredVariable] === "1") {
    // A required service gets up to a minute: a server can report healthy before its first request
    // answers (Langfuse's web app compiles its routes on the first one, which can take 15 seconds).
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (await reachable(url, 5000)) return false;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(`${name} is not reachable at ${url} after 60 seconds, and ${requiredVariable}=1`);
  }
  return `${name} is not reachable at ${url}; start it as the file header says`;
}

/** Poll `read` until it returns a value, for backends that store spans asynchronously. */
export async function poll<T>(read: () => Promise<T | undefined>, timeoutMs: number, everyMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`nothing after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

/**
 * The spans as an indented tree, children under their parent in start order. Omega stamps spans in
 * milliseconds, so two steps can start in the same one: a tie goes to the span that ends first,
 * then to the span whose name sorts first. The name decides between the two zero-length steps
 * agent.contract.evaluated and run.checkpointed, which often share a millisecond; alphabetical is
 * also the order Omega emits them in. The backend's own listing order is the last resort only,
 * because Jaeger and Langfuse do not list same-time spans in a stable order. Ids are checked, then
 * left out: the first line says whether every span shares one trace id of 32 hex digits, and parent
 * links are shown by indentation alone.
 */
export function spanTree(spans: readonly LiveSpan[]): string[] {
  assert.ok(spans.length > 0, "no spans");
  const traceIds = new Set(spans.map((span) => span.traceId.toLowerCase()));
  const ids = new Set(spans.map((span) => span.spanId));
  const lines = [
    `trace: ${spans.length} spans, ${traceIds.size === 1 && /^[0-9a-f]{32}$/.test([...traceIds][0]!) ? "one 32-hex-digit trace id" : `${traceIds.size} trace ids`}`
  ];
  const position = new Map(spans.map((span, index) => [span, index]));
  const byName = (a: LiveSpan, b: LiveSpan) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const order = (a: LiveSpan, b: LiveSpan) => a.start - b.start || a.end - b.end || byName(a, b) || position.get(a)! - position.get(b)!;
  const children = (parent: string | undefined) =>
    spans.filter((span) => (parent === undefined ? span.parentId === undefined || !ids.has(span.parentId) : span.parentId === parent)).sort(order);
  const visit = (span: LiveSpan, depth: number) => {
    const details = span.details.length > 0 ? `  (${span.details.join(", ")})` : "";
    lines.push(`${"  ".repeat(depth)}${depth === 0 ? "" : "└─ "}${span.name}${details}`);
    for (const child of children(span.spanId)) visit(child, depth + 1);
  };
  for (const root of children(undefined)) visit(root, 0);
  return lines;
}

/**
 * Compare `lines` with the captured file a page shows. `OMEGA_UPDATE_CAPTURED=1` rewrites the file
 * instead, after a live run whose output you have checked.
 */
export function matchCaptured(file: URL, lines: readonly string[]): void {
  const text = `${lines.join("\n")}\n`;
  if (process.env.OMEGA_UPDATE_CAPTURED === "1") {
    writeFileSync(file, text);
    return;
  }
  assert.equal(text, readFileSync(file, "utf8"), `the live output differs from ${file.pathname}; check it, then rerun with OMEGA_UPDATE_CAPTURED=1`);
}
