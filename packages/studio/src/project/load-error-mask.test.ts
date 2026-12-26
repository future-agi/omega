// A load error as the project holds it: without the values of the project's env, for every place that shows it.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { StudioSecretValues } from "../http/redaction.js";
import { loadStudioProject } from "./entry-loader.js";
import { withMaskedLoadErrors } from "./load-error-mask.js";
import { discoverStudioProject } from "./manifest.js";
import { importLoadError } from "./module-errors.js";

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
  const [kept, failed, plain] = withMaskedLoadErrors(
    [
      good,
      {
        id: "bad",
        loadError: { code: "module_failed", message: `no ${VALUE}`, hint: `not ${VALUE}` },
      },
      { id: "plain", loadError: { code: "module_failed", message: "no", hint: null } },
    ],
    new StudioSecretValues([VALUE]),
  );
  expect(kept).toBe(good);
  expect(failed).toEqual({
    id: "bad",
    loadError: {
      code: "module_failed",
      message: `no ${REDACTED_PLACEHOLDER}`,
      hint: `not ${REDACTED_PLACEHOLDER}`,
    },
  });
  expect(plain).toEqual({
    id: "plain",
    loadError: { code: "module_failed", message: "no", hint: null },
  });
});

const shownFor = (message: string, values: readonly string[]): string => {
  const loadError = importLoadError(new Error(message), { id: "desk", module: "./desk.ts", root });
  return withMaskedLoadErrors([{ loadError }], new StudioSecretValues(values))[0]!.loadError!
    .message;
};

it("leaves no part of a value, wherever a long list of reasons ends", () => {
  let whole = 0;
  for (let before = 900; before <= 1_010; before += 1) {
    const said = shownFor(
      `Invalid workflow definition:\n$.a: ${"x".repeat(before)}\n$.b: Edge target "${VALUE}" does not exist.\n$.c: wrong.`,
      [VALUE],
    );
    expect(said, String(before)).not.toContain(VALUE.slice(0, 3));
    expect(said, String(before)).toMatch(
      /(?:x \(and 2 more\)|does not exist\. \(and 1 more\)|\$\.c: wrong\.|: 3 reasons, too long to show\.)$/,
    );
    if (said.includes(`"${REDACTED_PLACEHOLDER}" does not exist.`)) whole += 1;
  }
  // Both sides of the end of the list were met.
  expect(whole).toBeGreaterThan(0);
  expect(whole).toBeLessThan(111);
});

it("leaves no line of a value that has several, where a message is cut at its first line break", () => {
  const key = "-----BEGIN MADE UP-----\n  bWFkZS11cC1saW5lLW9uZQ==\r\nbWFkZS11cC1saW5lLXR3bw==\n";
  for (const message of [
    `no such key: ${key} in this account`,
    `Invalid AgentSpec:\n$.model: key "${key}" is wrong`,
  ]) {
    const said = shownFor(message, [key]);
    expect(said).toContain(REDACTED_PLACEHOLDER);
    expect(said).not.toMatch(/MADE UP|bWFk/);
  }
  const second = key.split("\n")[1]!.trim();
  expect(shownFor(`no such key: ${second}`, [key])).toMatch(/no such key: \S*redacted/);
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
