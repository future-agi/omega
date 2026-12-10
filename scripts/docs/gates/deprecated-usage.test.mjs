import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, fence, found, tree, warned } from "./_fixture.mjs";

const PAGE = "docs/public-docs/how-to/retry.md";
const only = ["--only", "deprecated-usage"];
const sort = (rows) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const including = (files) => (page) => `${page}\n${files.map((file) => `<!-- include: ${file} -->\n${fence("ts", ["// shown"])}\n`).join("\n")}`;
const page = (title, files) => including(files)(`# ${title}\n<!-- page: type=reference status=ready -->\n\nShows old code.\n`);

/** A package with a deprecated function and a deprecated option field, and examples that use them. */
const LEGACY = {
  "packages/demo/src/legacy.ts": [
    "/** @deprecated Use `retryModel` instead. */",
    "export function oldRetry(times: number): string {",
    "  return `retried ${times}`;",
    "}",
    "export interface RetryOptions {",
    "  /** @deprecated Use `attempts`. */",
    "  times?: number;",
    "  attempts?: number;",
    "}",
    "export function retry(options: RetryOptions): number {",
    "  return options.attempts ?? 1;",
    "}",
    ""
  ].join("\n"),
  "examples/docs/how-to/legacy.ts": [
    'import { oldRetry, retry, type RetryOptions } from "../../../packages/demo/src/legacy.ts";',
    "export function main(options: RetryOptions): unknown {",
    "  return [oldRetry(2), retry(options), options.times, escape(\"lib deprecations are out of scope\")];",
    "}",
    ""
  ].join("\n"),
  "examples/cookbook/01-demo/legacy.mjs": 'import { oldRetry } from "../../../packages/demo/src/legacy.ts";\nexport const value = oldRetry(1);\n',
  "examples/docs/how-to/current.ts": 'import { retry } from "../../../packages/demo/src/legacy.ts";\nexport const value = retry({ attempts: 2 });\n'
};

test("deprecated-usage: the clean fixture passes, with no warnings", (t) => {
  const result = assertClean(t, "deprecated-usage");
  assert.deepEqual(warned(result, "deprecated-usage"), []);
});

test("deprecated-usage: an included file that uses a @deprecated function or field warns, and fails --release (known positive)", (t) => {
  const root = tree(t, {
    ...LEGACY,
    [PAGE]: including(["examples/docs/how-to/legacy.ts", "examples/cookbook/01-demo/legacy.mjs", "examples/docs/how-to/current.ts"])
  });
  const expected = [
    [PAGE, "deprecated-call", "examples/docs/how-to/legacy.ts#oldRetry"],
    [PAGE, "deprecated-call", "examples/docs/how-to/legacy.ts#times"],
    [PAGE, "deprecated-call", "examples/cookbook/01-demo/legacy.mjs#oldRetry"]
  ];
  const development = check(root, only);
  assert.equal(development.status, 0);
  assert.deepEqual(found(development, "deprecated-usage"), []);
  assert.deepEqual(sort(warned(development, "deprecated-usage")), sort(expected));
  const message = development.json.warnings.find((warning) => warning.detail.key === "examples/docs/how-to/legacy.ts#oldRetry").message;
  assert.match(message, /deprecated in packages\/demo\/src\/legacy\.ts \("Use `retryModel` instead\."\)/);
  const release = check(root, [...only, "--release"]);
  assert.equal(release.status, 1);
  assert.deepEqual(sort(found(release, "deprecated-usage")), sort(expected));
});

test("deprecated-usage: help/deprecations and help/upgrading may show deprecated code; migration Before code is skipped", (t) => {
  const root = tree(t, {
    ...LEGACY,
    "examples/docs/migrate/demo/before/agent.ts": LEGACY["examples/docs/how-to/legacy.ts"],
    "docs/public-docs/help/deprecations.md": page("Deprecations", ["examples/docs/how-to/legacy.ts"]),
    "docs/public-docs/help/upgrading.md": page("Upgrading", ["examples/cookbook/01-demo/legacy.mjs"]),
    [PAGE]: including(["examples/docs/migrate/demo/before/agent.ts"])
  });
  assert.deepEqual(warned(check(root, only), "deprecated-usage"), []);
});
