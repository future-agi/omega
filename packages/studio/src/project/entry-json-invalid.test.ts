// A JSON entry file (an `omega init` project's omega.agent.json) that is not valid JSON: the load error names the file and JSON.parse's
// reason without the excerpt of the file it may quote (as the manifest's own reason, manifest.ts jsonReason), and gives the next step.
// fi-infra's depfail take of the deploy-loop fix: a deploy printed the reason with no "Next step:".
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { loadStudioProject } from "./entry-loader.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("ENTRY-JSON-INVALID: names the file, never quotes it, and says what to fix", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-entry-json-")); roots.push(dir);
  writeFileSync(path.join(dir, "omega.agent.json"), '{"name":"agent","env":{"TOKEN":"synthetic-entry-value"},"x": !}');
  const loaded = (await loadStudioProject(discoverStudioProject(dir), { env: {}, importModule: (url: string) => import(url) })).project;
  const failed = loaded.entries.find((entry) => entry.loadError != null)!;
  expect(failed.loadError).toMatchObject({ code: "module_failed" });
  expect(failed.loadError!.message).toMatch(/omega\.agent\.json is not valid JSON: /);
  expect(JSON.stringify(failed.loadError)).not.toContain("synthetic-entry-value");
  expect(failed.loadError!.hint).toMatch(/^Fix the JSON syntax in .*omega\.agent\.json$/);
});
