import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { LocalSandbox } from "../sandbox.js";
import type { JsonObject, ToolExecutionContext } from "../types.js";
import { EditMisses } from "./edit-ergonomics.js";

const SOURCE = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
let root = "";
let file = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-edit-ergonomics-"));
  file = path.join(root, "a.ts");
  writeFileSync(file, SOURCE);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function editor(runId = "run") {
  const tool = createBaselineBashTools({}).find(({ name }) => name === "edit_file")!;
  const context = { sandbox: new LocalSandbox(root), runId } as unknown as ToolExecutionContext;
  return async (...edits: (readonly [string, string])[]): Promise<JsonObject> => {
    const batch = edits.map(([oldString, newString]) => ({ oldString, newString }));
    return (await tool.execute({ path: "a.ts", edits: batch }, context)) as JsonObject;
  };
}
const miss = ["const twoo = 2;", "const two = 22;"] as const;

describe("a batch of edits that does not match", () => {
  it("changes nothing, names every edit that missed and shows the closest lines", async () => {
    const result = await editor()(["const one = 1;", "const one = 11;"], miss, [
      "const three = 33;",
      "const three = 4;",
    ]);
    expect(result).toMatchObject({ ok: false, failedEdits: [2, 3], consecutiveMisses: 1 });
    expect(result.error).toContain("line 2");
    expect(result.error).toContain("const two = 2;");
    expect(result).not.toHaveProperty("hint");
    expect(readFileSync(file, "utf8")).toBe(SOURCE);
  });

  it("asks to read or rewrite the file from the second miss in a row on", async () => {
    const edit = editor();
    await edit(miss);
    const second = await edit(miss);
    expect(second.consecutiveMisses).toBe(2);
    expect(second.hint).toMatch(/file_read.*file_write/u);
  });

  it("counts from one again after the file changed, whoever changed it", async () => {
    const edit = editor();
    await edit(miss);
    expect(await edit(["const one = 1;", "const one = 11;"])).toMatchObject({ ok: true });
    expect((await edit(miss)).consecutiveMisses).toBe(1);
    writeFileSync(file, `${SOURCE}// more\n`);
    expect((await edit(miss)).consecutiveMisses).toBe(1);
  });

  it("does not count the misses of another run", async () => {
    await editor("first")(miss);
    expect((await editor("second")(miss)).consecutiveMisses).toBe(1);
  });
});

it("remembers a bounded number of files", () => {
  const misses = new EditMisses();
  misses.miss("first", "x");
  for (let at = 0; at < 300; at += 1) misses.miss(`f${at}`, "x");
  expect(misses.miss("first", "x")).toBe(1);
  expect(misses.miss("f299", "x")).toBe(2);
});
