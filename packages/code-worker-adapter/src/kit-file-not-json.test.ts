import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { codeWorkerAdapterKitCli } from "./cli.js";

it("a kit file that is not valid JSON is named, and nothing of its text is repeated", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-kit-not-json-"));
  try {
    writeFileSync(path.join(cwd, "kit.json"), `{"note": ${["zqv", "wkx", "jyp"].join("")}}`);
    const run = codeWorkerAdapterKitCli(["run", "kit.json"], { cwd, env: {} });
    await expect(run).rejects.toThrow(/^kit\.json is not valid JSON\.$/u);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("any other error of a kit is passed on as it is", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-kit-errors-"));
  try {
    const run = (file: string) => codeWorkerAdapterKitCli(["run", file], { cwd, env: {} });
    await expect(
      run('data:text/javascript,throw new SyntaxError("of the module itself")'),
    ).rejects.toThrow(/^of the module itself$/u);
    await expect(run("missing.json")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
