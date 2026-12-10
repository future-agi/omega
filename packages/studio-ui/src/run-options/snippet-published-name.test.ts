// Copy as code hands the reader the package they install. The workspace names (@omega/*) are internal only and belong to
// third parties on the public registries; the published name comes from release/distribution.json. A browser bundle that
// holds an @omega/ import specifier also stops the release staging (scripts/release/stage-npm.mjs).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { buildRunSnippets, STUDIO_CLIENT_PUBLISHED_MODULE } from "./snippet-code.js";

const view = {
  runId: "run_1", entryId: "greet", threadId: null, preset: undefined,
  checkpoints: [{ state: { input: { name: "Ada" } } }]
} as unknown as StudioRunView;

interface Distribution { readonly names: { readonly npm: string }; readonly ship: { readonly libraries: readonly string[] } }
const distribution = JSON.parse(readFileSync(new URL("../../../../release/distribution.json", import.meta.url), "utf8")) as Distribution;

describe("Copy as code names the published package", () => {
  it("the client module is studio-protocol's published name, as release/distribution.json publishes it", () => {
    expect(distribution.ship.libraries).toContain("@omega/studio-protocol");
    expect(STUDIO_CLIENT_PUBLISHED_MODULE).toBe(`${distribution.names.npm}-studio-protocol/client`);
  });

  it("no snippet, in any language or shape, carries an internal @omega/ name", () => {
    for (const threadId of [null, "thread_1"]) {
      const snippets = buildRunSnippets({ ...view, threadId } as StudioRunView, "http://127.0.0.1:4191/studio")!;
      for (const code of Object.values(snippets)) expect(code).not.toContain("@omega/");
      expect(snippets.typescript).toContain(`import { StudioClient } from "${STUDIO_CLIENT_PUBLISHED_MODULE}";`);
    }
  });
});
