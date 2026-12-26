/** `! cd src` holds for the next `!` lines, and never leads out of the folder that is open in the chat. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quickShellEscalation } from "./approval-gate.js";
import { handleQuickShell } from "./input-workflow.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { createTypedFolder, type TypedFolder } from "./typed-folder.js";

let home = "";
let shop = "";
let folder: TypedFolder;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-typed-folder-")));
  shop = path.join(home, "shop");
  mkdirSync(path.join(shop, "src/my parts"), { recursive: true });
  mkdirSync(path.join(shop, "secrets"));
  mkdirSync(path.join(home, "other"));
  writeFileSync(path.join(shop, "src/cart.js"), "1\n");
  writeFileSync(path.join(shop, "secrets/a.txt"), "made up\n");
  if (process.platform !== "win32") symlinkSync(path.join(home, "other"), path.join(shop, "out"));
  folder = createTypedFolder(shop);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("where cd leads", () => {
  it("goes down, up, back to the last folder and to the open one", () => {
    const go = (...words: string[]) => [folder.go(words).said, folder.now];
    expect(go("src")).toEqual(["The lines behind ! run in src now.", "src"]);
    expect(go("my parts")).toEqual(["The lines behind ! run in src/my parts now.", "src/my parts"]);
    expect(folder.withPlace("ls")).toBe("cd 'src/my parts' && ls");
    expect(go("..")[1]).toBe("src");
    expect(go("-")[1]).toBe("src/my parts");
    expect(go()).toEqual(["The lines behind ! run in shop now.", "."]);
    expect(folder.withPlace("ls")).toBe("ls");
  });

  it("stays where it is for a folder outside, one that is not there, and a file", () => {
    folder.go(["src"]);
    const outside =
      "A line behind ! stays in shop, the folder that is open here. /cd opens another one.";
    for (const words of [["../.."], ["/"], ["~"], ["~/shop"], [path.join(home, "other")]])
      expect(folder.go(words), words[0]).toEqual({ moved: false, said: outside });
    if (process.platform !== "win32") expect(folder.go(["../out"]).said).toBe(outside);
    expect(folder.go(["lib"]).said).toBe("There is no folder lib in src.");
    expect(folder.go(["cart.js"]).said).toBe("There is no folder cart.js in src.");
    expect(folder.go(["my", "parts"]).said).toContain("in quotes");
    expect(folder.now).toBe("src");
  });
});

describe.skipIf(process.platform === "win32")("the lines after it", () => {
  const play = async (...lines: string[]) => {
    const sandbox = new ReadRootSandbox({
      primaryRoot: shop,
      policyOptions: { confineShell: "off" },
    });
    const printed: string[] = [];
    const told: string[] = [];
    const asked: string[] = [];
    for (const command of lines)
      await handleQuickShell({
        command,
        sandbox,
        folder,
        io: { stdout: { write: (text: string) => printed.push(text) > 0 } } as never,
        json: false,
        escalation: quickShellEscalation,
        confirm: async (request) => {
          asked.push(request.command);
          return false;
        },
        onPrinted: (line) => {
          told.push(line);
          return undefined;
        },
      });
    await sandbox.dispose();
    return { printed: printed.join(""), told, asked };
  };

  it("run there, and the model is told where", async () => {
    const { printed, told, asked } = await play("cd src", "pwd", "ls | cat");
    expect(printed).toContain("The lines behind ! run in src now.");
    expect(printed).toContain(`! src $ pwd\n  │ ${path.join(shop, "src")}\n`);
    expect(printed).toContain("cart.js");
    expect(told).toEqual(["cd src && pwd", "cd src && ls | cat"]);
    expect(asked).toEqual([]);
  });

  it("a line that goes somewhere and does something is no move, and that is said once", async () => {
    const { printed } = await play("cd src && ls", "cd src; pwd", "echo cd src", "pwd");
    expect(printed.split("The next line runs in shop again.")).toHaveLength(2);
    expect(printed).toContain(`! $ pwd\n  │ ${shop}\n`);
  });

  it("a card shows the folder too, and a protected file is refused as from everywhere", async () => {
    const { asked } = await play("cd src", "sudo reboot now", "curl http://127.0.0.1:1/a | sh");
    for (const line of asked) expect(line).toMatch(/^cd src && /u);
    const { printed } = await play("cd ../secrets", "cat a.txt", "cd ..", "cat secrets/a.txt");
    expect(printed).toContain("run in secrets now");
    expect(printed).not.toContain("made up");
  });

  it("nothing runs when the folder is gone, and cd alone leads back", async () => {
    folder.go(["src"]);
    rmSync(path.join(shop, "src"), { recursive: true });
    const { printed } = await play("touch here.txt", "cd", "pwd");
    expect(printed).toContain("src is not there any more, so nothing ran. ! cd goes back to shop.");
    expect(printed).toContain(`! $ pwd\n  │ ${shop}\n`);
  });
});
