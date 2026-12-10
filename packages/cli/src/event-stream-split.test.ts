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
});
