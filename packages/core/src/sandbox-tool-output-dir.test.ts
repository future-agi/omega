import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

let base: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega-output-dir-"));
  mkdirSync(path.join(base, "project"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

it("a policy names the folder of the session: long output is saved and read there, and the project stays clean", async () => {
  const session = path.join(base, "session-1");
  const sandbox = new LocalSandbox({
    mode: "local",
    root: path.join(base, "project"),
    toolOutputDir: session,
  });
  const call = async (name: string, input: JsonObject): Promise<JsonObject> =>
    (await createCoreAgentToolkit()
      .find((tool) => tool.name === name)
      ?.execute(input, { sandbox } as ToolExecutionContext)) as JsonObject;
  const file = String(
    ((await call("shell", { command: "seq 1 9000" }))["evidence"] as JsonObject)["stdoutFile"],
  );
  expect(path.dirname(file)).toBe(session);
  expect(readFileSync(file, "utf8").split("\n")).toHaveLength(9_001);
  expect((await call("file_read", { path: file, offset: 8_999 }))["content"]).toContain("9000");
  expect(readdirSync(path.join(base, "project"))).toEqual([]);
  await expect(sandbox.writeFile(path.join(session, "x"), "x")).rejects.toThrow("escapes root");
});

it("refuses a folder that is not absolute, and has none unless it is given", () => {
  expect(() => new LocalSandbox({ mode: "local", root: base, toolOutputDir: "out" })).toThrow(
    "absolute path",
  );
  expect("toolOutputDir" in new LocalSandbox(base)).toBe(false);
});
