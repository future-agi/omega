// The two sandboxes that start a confined Node need only the module-scope of @omega/studio. All of @omega/studio is
// hundreds of modules, the Postgres driver among them, and whatever imports a sandbox would load them too. Each case
// loads the BUILT file in a process of its own, with a hook that records every module it loads.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RECORD = `import { registerHooks } from "node:module";
const seen = new Set();
registerHooks({ load(url, context, next) { seen.add(url); return next(url, context); } });
await import(process.argv[1]);
process.stdout.write(JSON.stringify([...seen]));
`;

/** What a sandbox may not load, by name. */
const UNWANTED: readonly (readonly [string, RegExp])[] = [
  ["the whole of Studio", /\/studio\/dist\/index\.js$/],
  ["the Postgres driver", /\/node_modules\/pg(-[a-z-]+)?\//],
  ["esbuild", /\/node_modules\/esbuild\//],
];

/** The URL of every module that loading a built file of this package loads. */
function loadedBy(file: string): readonly string[] {
  const built = new URL(`../../dist/${file}`, import.meta.url);
  expect(existsSync(built), `build @omega/cli first: ${fileURLToPath(built)}`).toBe(true);
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", RECORD, built.href], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as string[];
}

describe("what the confined Node sandboxes load of @omega/studio", () => {
  it.each(["society/share-tools-sandbox.js", "chat/team-tool-sandbox.js"])(
    "%s loads the module-scope of Studio and nothing heavy with it",
    (file) => {
      const loaded = loadedBy(file);
      expect(loaded.filter((url) => url.endsWith("/studio/dist/module-scope.js"))).toHaveLength(1);
      const heavy = UNWANTED.filter(([, pattern]) => loaded.some((url) => pattern.test(url)));
      expect(heavy.map(([name]) => name).join(", ")).toBe("");
    },
    90_000,
  );
});
