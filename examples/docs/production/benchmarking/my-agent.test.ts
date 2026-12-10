// The agent resolves, never throws: a model error becomes a failed result the bench can grade.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { createMyAgent } from "./my-agent.ts";

test("a vendor error is reported as a failed attempt with its message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "omega-docs-bench-agent-"));
  try {
    const exchange = {
      request: { method: "POST", url: "https://api.openai.com/v1/responses" },
      response: { status: 500, json: { error: { message: "upstream error" } } }
    };
    const { result } = await withReplay({ exchanges: [exchange] }, () =>
      createMyAgent()({ taskId: "t1", goal: "Reply with the word PONG.", workdir })
    );
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /^Model provider openai:gpt-4o-mini failed: 500 /);
    assert.equal(result.output, "");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});
