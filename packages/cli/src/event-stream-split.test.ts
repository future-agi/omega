import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStream } from "./event-stream.js";

// Reassemble what a consumer sees, including any held delta emitted at termination.
function project(pieces: string[]): string {
  const deltas: string[] = [];
  const stream = createEventStream(line => {
    const row = JSON.parse(line);
    if (row.type === "model.delta") deltas.push(row.text);
  });
  try {
    stream.trace({ id: "start", kind: "run.started", runId: "run-1", traceId: "trace-1",
      timestamp: "2026-01-01T00:00:00Z", data: {} });
    for (const content of pieces) stream.model({ kind: "model.stream.delta", content });
    stream.finish("completed");
    return deltas.join("");
  } finally {
    stream.close();
  }
}

describe("split credential projection", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-split-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["assignment", "password: "],
    ["Bearer", "Bearer "]
  ])("keeps a %s context across trailing whitespace", (_, context) => {
    const value = "fictional-" + "x".repeat(12);
    const text = project(["Before " + context, value + " more"]);
    expect(text).not.toContain(value);
    expect(text).toMatch(/^Before .*redacted.* more$/i);
  });

  // A bare separator word between the credential name and its value keeps the hold open.
  // Core masks `api_key = <value>` only for a high-entropy value with a digit.
  it.each([
    ["spaced assignment", "Before api_key = ", "Fq7xK9mPz2Lw8RtY4nBv"],
    ["quoted spaced assignment", 'Before api_key = "', "Fq7xK9mPz2Lw8RtY4nBv"],
    ["spaced colon", "Before password : ", "value"],
    ["spaced colon with a high-entropy value", "Before password : ", "Fq7xK9mPz2Lw8RtY4nBv"]
  ])("holds a %s across a bare separator word", (_, first, secret) => {
    const text = project([first, secret + (first.endsWith('"') ? '" more' : " more")]);
    expect(text).not.toContain(secret);
    expect(text).toMatch(/^Before .*redacted.* more$/i);
  });

  it("discards a PEM body across split header, body and footer", () => {
    const first = "a".repeat(24), second = "b".repeat(24);
    const text = project(["Before -----BEGIN RSA ", "PRIVATE KEY-----\n", first,
      second + "\n", "-----END RSA PRI", "VATE KEY----- more"]);
    expect(text).not.toContain(first);
    expect(text).not.toContain(second);
    expect(text).toMatch(/^Before .*redacted.* more$/i);
  });

  it("screens an AWS ID and an unlabeled secret in a later delta", () => {
    const id = "AKIA" + "A".repeat(16), value = "b".repeat(40);
    const text = project(["Before " + id + "\n", value + " more"]);
    expect(text).not.toContain(id);
    expect(text).not.toContain(value);
    expect(text).toMatch(/^Before .*redacted.*\n.*redacted.* more$/i);
  });

  it("fails closed for the rest of the response when pending text overflows", () => {
    const text = project(["Before ", "x".repeat(64 * 1024), "xxxxxxxx", " continuation more"]);
    expect(text).toBe("Before [redacted]");
  });

  /** A reply cut at the output limit and the one that goes on with it, as the runtime sends them. */
  function projectParts(parts: readonly (readonly string[])[], resendLast = false): { text: string; types: string[]; deltas: string[] } {
    let text = "";
    const deltas: string[] = [];
    const types: string[] = [];
    let kept = "";
    const stream = createEventStream(line => {
      const row = JSON.parse(line);
      types.push(row.type);
      if (row.type === "model.delta") { text += row.text; deltas.push(row.text); }
      if (row.type === "model.completed") kept = text;
      if (row.type === "model.retracted") text = kept;
    });
    const at = { runId: "run-1", traceId: "trace-1", timestamp: "2026-01-01T00:00:00Z" };
    stream.trace({ id: "start", kind: "run.started", ...at, data: {} });
    parts.forEach((pieces, index) => {
      stream.trace({ id: `ask-${index}`, kind: "model.requested", ...at, data: {} });
      if (resendLast && index === parts.length - 1) {
        stream.model({ kind: "model.stream.delta", content: pieces[0]! });
        stream.model({ kind: "model.stream.retracted" });
      }
      for (const content of pieces) stream.model({ kind: "model.stream.delta", content });
      stream.model({ kind: "model.stream.completed", response: { content: pieces.join("") } });
      stream.trace({ id: `reply-${index}`, kind: "model.responded", ...at, data: { hasToolCalls: false, ...(index < parts.length - 1 && pieces.length > 0 ? { outputTruncated: true } : {}) } });
    });
    stream.finish("completed");
    return { text, types, deltas };
  }

  it.each([
    ["an assignment", "Before api_key=Fq7xK9mPz", ["2Lw8RtY4nBv more"], ["Fq7xK9mPz", "2Lw8RtY4nBv"]],
    ["a password", "Before password: fictional-", ["xxxxxxxxxxxx", " more"], ["fictional-", "xxxxxxxxxxxx"]],
    ["a password that starts in the next reply", "Before password: ", ["hunter2hunter2 more"], ["hunter2hunter2"]],
    ["a Bearer token", "Before Authorization: Bearer Fq7xK9mPz", ["2Lw8RtY4nBv more"], ["Fq7xK9mPz", "2Lw8RtY4nBv"]],
    ["an AWS secret after its ID", "Before " + "AKIA" + "A".repeat(16) + "\nand ", ["b".repeat(40) + " more"], ["AKIAA", "bbbb"]],
    ["a private key", "Before -----BEGIN PRIVATE" + " KEY-----\n" + "a".repeat(24), ["b".repeat(24) + "\n-----END PRIVATE", " KEY----- more"], ["aaaa", "bbbb"]],
    ["a value of the environment", "Before known-", ["value-Fq7xK9mPz more"], ["known-", "value-Fq7xK9mPz"]]
  ] as const)("masks %s that is split between a cut reply and the one that goes on with it, also when that one is sent again", (_, first, second, hidden) => {
    vi.stubEnv("SPLIT_TEST_API_KEY", "known-value-Fq7xK9mPz");
    const once = projectParts([[first], second]);
    const again = projectParts([[first], second], true);
    const afterEmpty = projectParts([[first], [], second], true);
    expect(once.text).toMatch(/^Before [^]*redacted[^]* more$/i);
    expect(again.text).toBe(once.text);
    expect(afterEmpty.text).toBe(once.text);
    for (const part of hidden) for (const row of [...once.deltas, ...again.deltas, ...afterEmpty.deltas]) expect(row).not.toContain(part);
  });

  it("gives every piece of a cut and continued answer once, also when the next call is sent again", () => {
    const parts = [["Chapter one. ", "The kee"], ["per lit ", "the lamp."]];
    for (const resend of [false, true]) {
      const { text, types } = projectParts(parts, resend);
      expect(text).toBe("Chapter one. The keeper lit the lamp.");
      expect(types.filter((type) => type === "model.completed")).toHaveLength(2);
    }
    expect(projectParts([["The kee"], []]).text).toBe("The kee");
  });

  it.each([
    ["the cut one", ['{"title":"The kee', '{"title":"A kee', '{"title":"One"}']],
    ["the cut one and an empty reply", ['{"title":"The kee', "", '{"title":"One"}']]
  ])("gives a JSON answer that was written again alone after %s", (_, replies) => {
    const rows: string[] = [];
    const stream = createEventStream(line => { const row = JSON.parse(line); rows.push(row.text ?? row.type); });
    const at = { runId: "run-1", traceId: "trace-1", timestamp: "2026-01-01T00:00:00Z" };
    stream.trace({ id: "start", kind: "run.started", ...at, data: {} });
    for (const [index, content] of replies.entries()) {
      stream.trace({ id: `ask-${index}`, kind: "model.requested", ...at, data: {} });
      if (content !== "") stream.model({ kind: "model.stream.delta", content });
      stream.model({ kind: "model.stream.completed", response: { content } });
      if (index === 2) for (const turn of [0, 1]) stream.model({ kind: "model.stream.retracted", metadata: { turn, reason: "output_truncation", verdict: "replaced" } });
      stream.trace({ id: `reply-${index}`, kind: "model.responded", ...at, data: { hasToolCalls: false, ...(index < 2 && content !== "" ? { outputTruncated: true } : {}) } });
    }
    stream.finish("completed");
    const last = rows.lastIndexOf("model.retracted");
    expect(rows.filter(row => row === "model.retracted")).toHaveLength(1);
    expect(rows.slice(last + 1)).toEqual(['{"title":"One"}', "model.completed", "run.finished"]);
  });
});
