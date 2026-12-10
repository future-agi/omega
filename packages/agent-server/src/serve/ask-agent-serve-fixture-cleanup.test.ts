// The ask-agent serve fixture removes its temp dir when its setup fails after making it. TMPDIR points at a dir of this
// test's own, so the check reads only what this fixture made. Deterministic: the setup fails building the app (an
// askAgents limit out of range), before any model is called.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveAsk } from "./ask-agent-serve.fixture.js";

const previous = process.env.TMPDIR;
let own: string | undefined;

afterEach(async () => {
  if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
  if (own !== undefined) await rm(own, { recursive: true, force: true });
  own = undefined;
});

describe("ask-agent serve fixture cleanup", () => {
  it("removes its temp dir when setup throws after the dir is made", async () => {
    own = await mkdtemp(path.join(tmpdir(), "omega-ask-serve-cleanup-"));
    process.env.TMPDIR = own;
    expect(tmpdir()).toBe(own);
    await expect(serveAsk({ script: {}, peers: [{ id: "archivist" }], askAgents: { maxDepth: -1 } })).rejects.toThrow(/maxDepth/);
    expect(await readdir(own)).toEqual([]);
  });
});
