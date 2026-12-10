import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { modelCommand } from "./model-command.js";

// `omega model kit <module> --api-key-env <the key itself>` handed the key to the kit module, and
// the provider packages' kits write the raw --api-key-env value as credentialRef. A value that is not shaped like a
// variable name is now refused at the CLI boundary, unshown, before the kit module is loaded or run.

// Built at runtime: a credential-shaped value (not a variable name) without a credential-shaped literal in source.
const KEY = ["sk", "proj", "Zq3v".repeat(8)].join("-");

/** A kit module file inside the workspace (vitest does not load modules from os.tmpdir()); loading it writes `ranMarker`, so the test can tell. */
async function kitModule(dir: string): Promise<{ readonly modulePath: string; readonly ranMarker: string }> {
  const ranMarker = path.join(dir, "kit-ran");
  const source = [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(ranMarker)}, "loaded");`,
    "export default async function kit(input) {",
    `  writeFileSync(${JSON.stringify(ranMarker)}, JSON.stringify(input.args));`,
    '  return { ok: true, report: {}, releaseEvidence: {} };',
    "}",
    ""
  ].join("\n");
  const moduleDir = await mkdtemp(path.join(fileURLToPath(new URL("../", import.meta.url)), ".omega-kit-module-"));
  onTestFinished(() => rm(moduleDir, { recursive: true, force: true }));
  const modulePath = path.join(moduleDir, "kit.mjs");
  await writeFile(modulePath, source);
  return { modulePath, ranMarker };
}

async function run(args: readonly string[]): Promise<{ readonly message: string; readonly output: string }> {
  let output = "";
  let message = "";
  try {
    await modelCommand(args, { stdout: { write(chunk: string) { output += chunk; } }, env: {} });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  return { message, output };
}

describe("omega model kit --api-key-env", () => {
  it("refuses a key passed where the variable name belongs, before the kit module is loaded, and writes nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-kit-key-"));
    try {
      const { modulePath, ranMarker } = await kitModule(dir);
      const out = path.join(dir, "kit.json");
      const result = await run(["kit", modulePath, "--api-key-env", KEY, "--out", out, "--json"]);
      expect(result.message).toBe(
        "omega model kit: --api-key-env takes the name of the variable that holds the key. 1 value fails the variable-name checks (not shown), so no checks run and nothing is written."
      );
      expect(`${result.message}${result.output}`).not.toContain(KEY);
      expect(existsSync(ranMarker)).toBe(false);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes a variable name through to the kit module as before", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-kit-key-"));
    try {
      const { modulePath, ranMarker } = await kitModule(dir);
      await run(["kit", modulePath, "--api-key-env", "OMEGA_KIT_TEST_KEY_UNSET", "--json"]);
      expect(existsSync(ranMarker)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
