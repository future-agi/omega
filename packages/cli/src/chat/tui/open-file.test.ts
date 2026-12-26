/** A file of the chat opens with the program of the computer: which one, with what words, and when not at all. */
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startForPerson } from "../../open-browser.js";
import { type FileOfChat, fileNow, filesOfChat } from "./answer-files.js";
import {
  commandFor,
  type FileChoiceSeams,
  fileChoices,
  hasScreen,
  withoutScreen,
} from "./open-file.js";
import { FileWork } from "./run-state.js";

const MAC = { TERM_PROGRAM: "iTerm.app" };
const REPORT: FileOfChat = { name: "report.csv", path: "/work/shop/report.csv", showsItself: true };

describe("the program that opens a file", () => {
  it("gets the whole path as one word, on every system", () => {
    const odd = "/work/a b; rm -rf ~/$(id).csv";
    expect(commandFor(odd, "open", {}, "darwin")).toEqual({ command: "open", args: [odd] });
    expect(commandFor(odd, "folder", {}, "darwin")).toEqual({ command: "open", args: ["-R", odd] });
    expect(commandFor(odd, "open", {}, "linux")).toEqual({ command: "xdg-open", args: [odd] });
    expect(commandFor(REPORT.path, "folder", {}, "linux").args).toEqual(["/work/shop"]);
    const onWindows = (how: "open" | "folder") =>
      commandFor("C:\\work\\a b\\r.csv", how, { SystemRoot: "C:\\Windows" }, "win32");
    expect(onWindows("open")).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["shell32.dll,ShellExec_RunDLL", "C:\\work\\a b\\r.csv"],
    });
    // Never the same for a folder: with `tool.cmd` beside the folder `tool` that program would start.
    expect(onWindows("folder")).toEqual({
      command: "C:\\Windows\\explorer.exe",
      args: ["C:\\work\\a b"],
    });
  });

  it("is only started where the person sees it", () => {
    expect(hasScreen({}, "darwin")).toBe(true);
    expect(hasScreen({}, "win32")).toBe(true);
    expect(hasScreen({}, "linux")).toBe(false);
    expect(hasScreen({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(hasScreen({ DISPLAY: ":0", WSL_DISTRO_NAME: "Ubuntu" }, "linux")).toBe(false);
    for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])
      expect(hasScreen({ ...MAC, [name]: "1" }, "darwin"), name).toBe(false);
  });
});

describe("the choices for a file", () => {
  const play = (file: FileOfChat, more: Partial<FileChoiceSeams> = {}) => {
    const started: string[] = [];
    const said: string[] = [];
    const copied: string[] = [];
    const choices = fileChoices(file, {
      env: MAC,
      platform: "darwin",
      copy: (text) => {
        copied.push(text);
        return "clipboard";
      },
      say: (text) => said.push(text),
      start: async (command, args) => {
        started.push([command, ...args].join(" "));
        return { opened: true };
      },
      now: (one) => one,
      ...more,
    });
    const choose = async (text: string): Promise<void> => {
      choices.find((choice) => choice.text === text)!.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { texts: choices.map(({ text }) => text), choose, started, said, copied };
  };

  it("opens it, or shows it in its folder", async () => {
    const one = play(REPORT);
    expect(one.texts).toEqual(["Open the file", "Show in folder", "Copy the path"]);
    await one.choose("Open the file");
    await one.choose("Show in folder");
    expect(one.started).toEqual([`open ${REPORT.path}`, `open -R ${REPORT.path}`]);
    expect(one.said).toEqual(["Opened report.csv."]);
  });

  it("what a person wants to see opens with the first line, and a page only when it opens as it lies there", async () => {
    const page = { name: "index.html", path: "/work/shop/index.html", showsItself: true };
    const first = play({ ...page, isToLookAt: true });
    expect(first.texts).toEqual(["Open it", "Show in folder", "Copy the path"]);
    await first.choose("Open it");
    expect([first.started, first.said]).toEqual([[`open ${page.path}`], ["Opened index.html."]]);
    // It leads out of the folder now, to a file that would open by itself.
    const swapped = play(
      { ...page, isToLookAt: true },
      { now: (file) => ({ ...file, isToLookAt: false }) },
    );
    await swapped.choose("Open it");
    expect([swapped.started, swapped.said]).toEqual([
      [],
      ["index.html is another file now, so Omega did not open it."],
    ]);
    const built = play({ ...page, isToLookAt: true }, { opensAsItIs: () => false });
    expect(built.texts[0]).toBe("Open the file");
  });

  it("without a screen it says why, and gives the path as it works for the person", async () => {
    expect(withoutScreen({ DISPLAY: ":0" }, "linux")).toBeUndefined();
    expect(withoutScreen({}, "linux")?.why).toContain("This computer has no screen");
    const far = withoutScreen({ ...MAC, SSH_CONNECTION: "1" }, "darwin")!;
    expect(far.why).toContain("over SSH");
    expect(far.pathOf("/work/a.html")).toBe("/work/a.html");
    const inside = withoutScreen({ WSL_DISTRO_NAME: "Ubuntu", DISPLAY: ":0" }, "linux")!;
    expect(inside.why).toContain("inside Windows");
    expect(inside.pathOf("/work/a b/c.html")).toBe("\\\\wsl$\\Ubuntu\\work\\a b\\c.html");
    expect(inside.pathOf("/mnt/c/shop/c.html")).toBe("C:\\shop\\c.html");
    const copy = play(
      { ...REPORT, isToLookAt: true },
      { env: { WSL_DISTRO_NAME: "Ubuntu" }, platform: "linux" },
    );
    await copy.choose("Copy the path");
    expect([copy.copied, copy.started]).toEqual([["\\\\wsl$\\Ubuntu\\work\\shop\\report.csv"], []]);
  });

  it("shows a script only in its folder", () => {
    expect(play({ ...REPORT, name: "run.sh", showsItself: false }).texts).toEqual([
      "Show in folder",
      "Copy the path",
    ]);
  });

  it("over SSH the path is copied, nothing is started", async () => {
    const far = play(REPORT, { env: { ...MAC, SSH_TTY: "/dev/ttys001" } });
    expect(far.texts).toEqual(["Copy the path"]);
    await far.choose("Copy the path");
    expect([far.copied, far.said, far.started]).toEqual([[REPORT.path], ["Copied."], []]);
  });

  it("looks once more: a file that is gone, or a program now, is not opened", async () => {
    const gone = play(REPORT, { now: () => undefined });
    await gone.choose("Open the file");
    expect([gone.started, gone.said]).toEqual([[], ["report.csv is not there any more."]]);
    const other = play(REPORT, { now: (file) => ({ ...file, showsItself: false }) });
    await other.choose("Open the file");
    expect(other.started).toEqual([]);
    expect(other.said).toEqual(["report.csv is another file now, so Omega did not open it."]);
  });

  it("says so when there is no program for it", async () => {
    const none = play(REPORT, { start: async () => ({ opened: false, errorCode: "ENOENT" }) });
    await none.choose("Open the file");
    expect(none.said).toEqual([`Omega found no program that opens ${REPORT.path}`]);
  });
});

describe.skipIf(process.platform === "win32")("the files of a chat", () => {
  let shop: string;
  beforeEach(() => {
    shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-chat-files-")));
  });
  afterEach(() => rmSync(shop, { recursive: true, force: true }));
  const put = (name: string): string => {
    writeFileSync(path.join(shop, name), "x\n");
    return path.join(shop, name);
  };

  it("are those that rows and answers name and that are there, the newest first and each once", () => {
    for (const name of ["old.ts", "sheet.csv", "run.sh", "my notes.md"]) put(name);
    const { files } = filesOfChat(
      [
        { role: "user", text: "look at old.ts and secret.ts" },
        { role: "assistant", text: "I read old.ts:12 and none.ts." },
        {
          role: "system",
          text: "✓ Changed sheet.csv",
          files: [{ name: "sheet.csv", path: path.join(shop, "sheet.csv") }],
        },
        {
          role: "assistant",
          text: "[Get it](sandbox:sheet.csv), `my notes.md` and run.sh. https://example.com/x.md",
        },
      ],
      { folders: () => [shop], home: shop, env: MAC },
    );
    expect(files.map(({ name, showsItself }) => [name, showsItself])).toEqual([
      ["sheet.csv", true],
      ["my notes.md", true],
      ["run.sh", false],
      ["old.ts", true],
    ]);
    expect(filesOfChat([{ role: "assistant", text: "old.ts" }], undefined).files).toEqual([]);
  });

  it("a file that became a program, or went away, is seen when it is opened", () => {
    const places = { folders: () => [shop], home: shop, env: MAC };
    const target = put("sheet.csv");
    const [file] = filesOfChat([{ role: "assistant", text: "sheet.csv" }], places).files;
    expect(fileNow(file!, places)).toEqual(file);
    unlinkSync(target);
    expect(fileNow(file!, places)).toBeUndefined();
    symlinkSync(put("start.command"), target);
    expect(fileNow(file!, places)?.showsItself).toBe(false);
  });

  it("a very long chat does not hold the screen, whatever stands in it", () => {
    const places = { folders: () => [shop], home: shop, env: MAC };
    const plain = "Nothing here names a file, and there is a lot of it. ".repeat(900);
    const names = Array.from({ length: 5_000 }, (_, at) => `none-${at}.ts`).join(" ");
    const links = "](".repeat(20_000);
    for (const text of [plain, names, links]) {
      const messages = Array.from({ length: 5_000 }, () => ({ role: "assistant", text }));
      const start = performance.now();
      expect(filesOfChat(messages, places).files).toEqual([]);
      expect(performance.now() - start).toBeLessThan(1_500);
    }
  });

  it("files of old answers are found behind many that name none", () => {
    put("old.ts");
    const said = (text: string) => ({ role: "assistant", text });
    const messages = [said("Look at old.ts."), ...Array.from({ length: 300 }, () => said("Done."))];
    const list = filesOfChat(messages, { folders: () => [shop], home: shop, env: MAC });
    expect(list.files.map(({ name }) => name)).toEqual(["old.ts"]);
    expect(list.isCut).toBe(false);
  });

  it("a message that wrote very many files: the newest first, and it is said that there can be more", () => {
    const places = { folders: () => [shop], home: shop, env: MAC };
    const wrote = (many: number) => {
      const work = new FileWork();
      for (let at = 1; at <= many; at += 1) work.change(put(`part-${at}.ts`));
      return filesOfChat([{ role: "system", text: "✓", files: work.shown() }], places);
    };
    const some = wrote(45);
    expect(some.files).toHaveLength(45);
    expect(some.files[0]?.path).toBe(path.join(shop, "part-45.ts"));
    expect(some.isCut).toBe(false);
    const many = wrote(130);
    expect(many.files).toHaveLength(100);
    expect(many.files[0]?.path).toBe(path.join(shop, "part-130.ts"));
    expect(many.isCut).toBe(true);
  });
});

describe("a program that is started for the person", () => {
  const run = (script: string, failsWithinMs?: number) =>
    startForPerson(process.execPath, ["-e", script], failsWithinMs);

  it("has opened nothing when it ends with an error in that time", async () => {
    expect(await run("process.exit(3)", 20_000)).toEqual({ opened: false, errorCode: "exit 3" });
    expect(await run("", 20_000)).toEqual({ opened: true });
    // Nobody waits for the end of one that goes on, nor where its end says nothing.
    expect(await run("setTimeout(() => process.exit(3), 1500)", 300)).toEqual({ opened: true });
    expect(await run("process.exit(3)")).toEqual({ opened: true });
    expect((await startForPerson("/no/such/program", [], 20_000)).opened).toBe(false);
  });
});
