/** A file on another computer is not looked at before a yes: neither the sandbox nor the system is asked about it. Which paths lead to another computer is played here; on Windows the real ones are tried in the list of outside paths. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ToolApprovalRequest } from "@omega/core";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { protectedFileRefusal } from "./refused-anyway.js";

const seen = vi.hoisted(() => ({ elsewhere: [] as string[], looked: [] as string[] }));
vi.mock("./outside-folder-refusal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outside-folder-refusal.js")>();
  return {
    ...actual,
    isOnAnotherComputer: (file: string) =>
      seen.elsewhere.some((place) => file === place || file.startsWith(`${place}${path.sep}`)),
    realFolder: (folder: string) => {
      seen.looked.push(folder);
      return actual.realFolder(folder);
    },
  };
});

let home = "";
let shop = "";
let sandbox: ReadRootSandbox;
const inspected: string[] = [];
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-elsewhere-")));
  shop = path.join(home, "shop");
  mkdirSync(path.join(shop, "share"), { recursive: true });
  writeFileSync(path.join(shop, ".env"), "KEY=made-up\n");
  vi.stubEnv("OMEGA_HOME", path.join(home, "omega-home"));
  sandbox = new ReadRootSandbox({ primaryRoot: shop, policyOptions: { confineShell: "off" } });
  const inspect = sandbox.inspectCommand.bind(sandbox);
  sandbox.inspectCommand = (command) => {
    inspected.push(JSON.stringify(command));
    return inspect(command);
  };
});
afterEach(async () => {
  seen.elsewhere.length = 0;
  seen.looked.length = 0;
  inspected.length = 0;
  await sandbox.dispose();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const refusal = (tool: string, args: JsonObject) =>
  protectedFileRefusal({ arguments: args } as unknown as ToolApprovalRequest, tool, sandbox);

describe("a file on another computer", () => {
  it.each([
    ["file_write", { path: "share/x.txt", content: "x" }],
    ["edit_file", { path: "share/.env", oldString: "a", newString: "b" }],
    ["file_delete", { path: "share/.git/config" }],
    ["file_move", { from: "share/x.txt", to: "share/.env" }],
  ])("%s %j: nothing looks at it", async (tool, args) => {
    seen.elsewhere.push(path.join(shop, "share"));
    expect(await refusal(tool, args)).toBeUndefined();
    expect(inspected).toEqual([]);
    expect(seen.looked).toEqual([]);
  });

  it.each([".env", "secrets", ".git"])(
    "%s is a link that leads there: no file of the folder is looked at",
    async (place) => {
      seen.elsewhere.push(path.join(shop, place));
      expect(await refusal("file_write", { path: "a.txt", content: "x" })).toBeUndefined();
      expect(inspected).toEqual([]);
      expect(seen.looked).toEqual([]);
    },
  );

  it("the other file of a move is still looked at, and refused", async () => {
    seen.elsewhere.push(path.join(shop, "share"));
    expect(await refusal("file_move", { from: "share/x.txt", to: ".env" })).toContain(".env");
  });
});

it("a protected file here is refused as before", async () => {
  expect(await refusal("file_write", { path: ".env", content: "x" })).toBe(
    "Sandbox anti-leak policy forbids write of protected path: .env",
  );
});
