// A load error as the project holds it: without the values of the project's env, for every place that shows it.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { loadStudioProject } from "./entry-loader.js";
import { withMaskedLoadErrors } from "./load-error-mask.js";

const VALUE = "made-up-value-7f3a";
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-load-error-mask-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("masks the message and the hint, and leaves an entry without an error as it is", () => {
  const good = { id: "good" };
  const mask = (text: string) => text.replaceAll(VALUE, "***");
  const [kept, failed, plain] = withMaskedLoadErrors(
    [
      good,
      {
        id: "bad",
        loadError: { code: "module_failed", message: `no ${VALUE}`, hint: `not ${VALUE}` },
      },
      { id: "plain", loadError: { code: "module_failed", message: "no", hint: null } },
    ],
    mask,
  );
  expect(kept).toBe(good);
  expect(failed).toEqual({
    id: "bad",
    loadError: { code: "module_failed", message: "no ***", hint: "not ***" },
  });
  expect(plain).toEqual({
    id: "plain",
    loadError: { code: "module_failed", message: "no", hint: null },
  });
});

it("holds for a project loaded in this process: an entry's own error that names a value of its env", async () => {
  writeFileSync(path.join(root, "package.json"), '{ "type": "module" }');
  writeFileSync(
    path.join(root, "desk.mjs"),
    "throw new Error(`no such account: ${process.env.DESK_ACCOUNT}`);\n",
  );
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "desk",
      env: { DESK_ACCOUNT: VALUE },
      entries: [{ id: "desk", kind: "workflow", module: "./desk.mjs", export: "workflow" }],
    }),
  );
  const env: Record<string, string | undefined> = {};
  const { project } = await loadStudioProject(discoverStudioProject(root), {
    env,
    importModule: async () => {
      throw new Error(`no such account: ${env.DESK_ACCOUNT}`);
    },
  });
  expect(env.DESK_ACCOUNT).toBe(VALUE);
  expect(project.entries[0]!.loadError!.message).toMatch(
    /^Entry "desk": importing .* failed: Error: no such account: /,
  );
  expect(JSON.stringify(project.entries)).not.toContain(VALUE);
});
