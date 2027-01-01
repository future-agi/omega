import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_READ_TIMEOUT_MS,
  clipboardEmptyMessage,
  clipboardTextCommands,
  handleSelectionCopyKey,
  isBaseLayoutCmdC,
  maybeCopyOnSelect,
  readSystemClipboard,
  removeLeftBehind,
  writeSystemClipboard,
  type ClipboardCommandRunner,
  type ClipboardCommandResult,
} from "./clipboard.js";

/** A runner that answers per command; anything unlisted fails like a missing binary. */
function runner(answers: Readonly<Record<string, ClipboardCommandResult>>): ClipboardCommandRunner & ReturnType<typeof vi.fn> {
  return vi.fn(async (command: string) => answers[command] ?? { ok: false, stdout: "", errorCode: "ENOENT" }) as never;
}

function text(stdout: string, ok = true): ClipboardCommandResult {
  return { ok, stdout };
}

function image(stdout: readonly number[], ok = true): ClipboardCommandResult {
  return { ok, stdout: Buffer.from(stdout) };
}

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-clipboard-test-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, folder);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

describe("readSystemClipboard (I6)", () => {
  it("prefers a clipboard IMAGE (pngpaste succeeds) and returns the temp path", async () => {
    const run = runner({ pngpaste: image([1, 2, 3]), pbpaste: text("ignored") });
    const out = await readSystemClipboard({ run, platform: "darwin", env: {}, imageTargetPath: "/tmp/shot.png" });
    expect(out).toEqual({ kind: "image", path: "/tmp/shot.png" });
    expect(run).toHaveBeenCalledWith("pngpaste", ["/tmp/shot.png"], CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("falls back to osascript when pngpaste is missing", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "ENOENT" },
      osascript: image([1, 2, 3]),
    });
    expect(await readSystemClipboard({
      run,
      platform: "darwin", env: {},
      imageTargetPath: "/tmp/shot.png",
    })).toEqual({ kind: "image", path: "/tmp/shot.png" });
    expect(run).toHaveBeenCalledWith("osascript", expect.any(Array), CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("reports a missing pngpaste helper when macOS has only text", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "ENOENT" },
      osascript: { ok: false, stdout: "", errorCode: "ENOENT" },
      pbpaste: text(""),
    });
    const out = await readSystemClipboard({ run, platform: "darwin", env: {} });
    expect(out).toEqual({ kind: "empty", reason: "missing-pngpaste" });
    expect(clipboardEmptyMessage(out)).toContain("pngpaste");
  });

  it("reports an empty clipboard honestly", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "EFAIL" },
      osascript: { ok: false, stdout: "", errorCode: "EFAIL" },
      pbpaste: text(""),
    });
    expect(await readSystemClipboard({ run, platform: "darwin", env: {} })).toEqual({ kind: "empty" });
  });

  it("does not read the remote host clipboard over SSH", async () => {
    const run = runner({ pbpaste: text("remote clipboard") });
    const out = await readSystemClipboard({ run, platform: "darwin", env: { SSH_CONNECTION: "client 22 server 22" } });
    expect(out).toEqual({ kind: "empty", reason: "ssh_remote_clipboard" });
    expect(clipboardEmptyMessage(out)).toContain("your terminal's paste");
    expect(run).not.toHaveBeenCalled();
  });

  it("reads Linux Wayland image bytes before falling back to text", async () => {
    const calls: string[] = [];
    const imageRun = vi.fn(async (command: string, args: readonly string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
      return command === "wl-paste" && args.includes("image/png")
        ? image([4, 5, 6])
        : text("image/png\ntext/plain\n");
    }) as unknown as ClipboardCommandRunner;
    const writes: Uint8Array[] = [];
    expect(await readSystemClipboard({
      run: imageRun,
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      imageTargetPath: "/tmp/linux.png",
      writeFile: async (_path, data) => { writes.push(data); },
    })).toEqual({ kind: "image", path: "/tmp/linux.png" });
    expect(calls).toEqual(["wl-paste --list-types", "wl-paste --no-newline --type image/png"]);
    expect(writes).toEqual([Buffer.from([4, 5, 6])]);
  });

  it("reads the Linux text clipboard through wl-paste, then xclip, then xsel", async () => {
    const wayland = runner({ "wl-paste": text("from wayland") });
    expect(await readSystemClipboard({ run: wayland, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }))
      .toEqual({ kind: "text", text: "from wayland" });
    const x11 = runner({ xsel: text("from xsel") });
    expect(await readSystemClipboard({ run: x11, platform: "linux", env: {} })).toEqual({ kind: "text", text: "from xsel" });
    expect(x11.mock.calls.map((call) => call[0])).toEqual(["xclip", "xclip", "xsel"]);
  });

  it("reads the Windows clipboard as exact UTF-8 text through PowerShell", async () => {
    const clipboard = "from Windows — 中文 😀\r\nsecond line";
    const powershellOutput = Buffer.from(clipboard, "utf8").toString("base64");
    const run = runner({ powershell: { ok: true, stdout: powershellOutput } });
    expect(await readSystemClipboard({ run, platform: "win32", env: {} })).toEqual({ kind: "text", text: clipboard });
    const command = [
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))"
      ]
    ] as const;
    expect(clipboardTextCommands("win32", {})).toEqual([command]);
    expect(run).toHaveBeenCalledWith("powershell", command[1], CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("explains when an SSH session has no clipboard transport", async () => {
    const out = await readSystemClipboard({ run: runner({}), platform: "linux", env: {} });
    expect(out).toEqual({ kind: "empty", reason: "unavailable" });
    expect(clipboardEmptyMessage(out)).toContain("no system clipboard");
  });

  it("reads a Windows clipboard image through PowerShell", async () => {
    const run = vi.fn(async (command: string) => command === "powershell.exe"
      ? image([7, 8, 9])
      : { ok: false, stdout: "", errorCode: "ENOENT" }) as unknown as ClipboardCommandRunner;
    const writes: Uint8Array[] = [];
    expect(await readSystemClipboard({
      run,
      platform: "win32",
      env: {},
      imageTargetPath: "C:\\Temp\\shot.png",
      writeFile: async (_path, data) => { writes.push(data); },
    })).toEqual({ kind: "image", path: "C:\\Temp\\shot.png" });
    expect(writes).toEqual([Buffer.from([7, 8, 9])]);
  });

  it("never blocks the event loop: a hung helper resolves through the runner's timeout", async () => {
    // The real runner is execFile(..., { timeout }); this stands in for a pasteboard owner that never
    // answers until the timeout fires. The keypress path awaits it instead of freezing on spawnSync.
    let released = false;
    const run: ClipboardCommandRunner = (_command, _args, timeoutMs) =>
      new Promise((resolve) => setTimeout(() => { released = true; resolve({ ok: false, stdout: "" }); }, Math.min(timeoutMs, 20)));
    const pending = readSystemClipboard({ run, platform: "darwin", env: {} });
    // The caller got a promise back immediately — the loop is free while the helper hangs.
    expect(released).toBe(false);
    expect(await pending).toEqual({ kind: "empty" });
  });
});

const DAY = 24 * 60 * 60 * 1000;
/** Above the highest number that Linux gives a program. */
const GONE = 2 ** 22 + 12_345;

describe("the file of a picture from the clipboard", () => {
  /** An X11 desktop with a picture on its clipboard, or with a text. */
  const desktop = (has: "picture" | "text"): ClipboardCommandRunner =>
    async (_command, args) =>
      args.includes("TARGETS")
        ? text(has === "picture" ? "image/png" : "UTF8_STRING")
        : args.includes("image/png")
          ? image([1, 2, 3])
          : text("a text");
  /** The clipboard as a program that has just started reads it. */
  async function newProgram() {
    vi.resetModules();
    const { readSystemClipboard: read } = await import("./clipboard.js");
    return async (has: "picture" | "text") =>
      await read({ run: desktop(has), platform: "linux", env: {} });
  }
  const place = (content: Awaited<ReturnType<typeof readSystemClipboard>>): string =>
    content.kind === "image" ? content.path : "";
  const rights = (file: string): number => statSync(file).mode & 0o777;

  it("can be opened by its owner only, and pictures of one chat are told apart", async () => {
    const paste = await newProgram();
    const [one, , two] = [await paste("picture"), await paste("text"), await paste("picture")];
    expect([one, two].map((content) => path.basename(place(content)))).toEqual([
      "picture-1.png",
      "picture-2.png",
    ]);
    expect(path.dirname(place(one))).toBe(path.dirname(place(two)));
    if (process.platform !== "win32") {
      expect(rights(path.dirname(place(one)))).toBe(0o700);
      expect(rights(place(one))).toBe(0o600);
    }
  });

  it("is only its owner's too when a program of the Mac wrote it", async () => {
    const run: ClipboardCommandRunner = async (_command, args) => {
      writeFileSync(args[0]!, "picture", { mode: 0o644 });
      return { ok: true, stdout: "" };
    };
    const content = await readSystemClipboard({ run, platform: "darwin", env: {} });
    if (process.platform !== "win32") expect(rights(place(content))).toBe(0o600);
  });

  it("a text makes no folder and no file", async () => {
    const paste = await newProgram();
    expect(await paste("text")).toEqual({ kind: "text", text: "a text" });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("stays for a day after its chat: what was not sent, what waits and what Up brings back names it", async () => {
    const atEnd: (() => void)[] = [];
    vi.spyOn(process, "once").mockImplementation((event, act) => {
      if (event === "exit") atEnd.push(act as () => void);
      return process;
    });
    const paste = await newProgram();
    const file = place(await paste("picture"));
    const own = path.dirname(file);
    const [long, day] = [new Date(Date.now() - 3 * DAY), Date.now() + DAY];
    utimesSync(own, long, long); // the picture was pasted at the start of a job of three days
    expect(atEnd).toHaveLength(1);
    atEnd[0]!();
    expect(readdirSync(own)).toEqual(["picture-1.png"]);
    // A later chat, when this program does not run any more.
    const { removeLeftBehind } = await import("./clipboard.js");
    const ended = path.join(folder, `omega-paste-${GONE}-AbCd12`);
    renameSync(own, ended);
    await removeLeftBehind(folder, day - 60_000);
    expect(existsSync(ended)).toBe(true);
    await removeLeftBehind(folder, day + 60_000);
    expect(existsSync(ended)).toBe(false);
  });

  it("of version 1.14 is only its owner's from the next chat on, and goes after a day too", async () => {
    const { removeLeftBehind } = await import("./clipboard.js");
    const file = (nth: number): string =>
      path.join(folder, `omega-paste-0000000${nth}-1111-4222-8333-444444444444.png`);
    for (const nth of [1, 2]) writeFileSync(file(nth), "picture", { mode: 0o644 });
    writeFileSync(path.join(folder, "omega-paste-notes.png"), "mine");
    const long = new Date(Date.now() - 2 * DAY);
    utimesSync(file(1), long, long);
    utimesSync(path.join(folder, "omega-paste-notes.png"), long, long);
    await removeLeftBehind(folder);
    expect(readdirSync(folder).sort()).toEqual([path.basename(file(2)), "omega-paste-notes.png"]);
    if (process.platform !== "win32") expect(rights(file(2))).toBe(0o600);
  });

  it("of a chat that was killed goes with a later one; what runs, is new or belongs to nobody of ours stays", async () => {
    const long = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const made = (name: string, when = long): string => {
      const at = path.join(folder, name);
      mkdirSync(at);
      writeFileSync(path.join(at, "picture-1.png"), "x");
      utimesSync(at, when, when);
      return name;
    };
    const gone = GONE;
    made(`omega-paste-${gone}-AbCd12`);
    const stay = [
      made(`omega-paste-${process.pid}-AbCd12`),
      made(`omega-paste-${gone}-New123`, new Date()),
      made(`omega-paste-again-XyZ123`),
      made("somebody"),
    ];
    if (process.platform !== "win32") {
      symlinkSync(path.join(folder, "somebody"), path.join(folder, `omega-paste-${gone}-Link12`));
      stay.push(`omega-paste-${gone}-Link12`);
    }
    await removeLeftBehind(folder);
    expect(readdirSync(folder).sort()).toEqual([...stay].sort());
    expect(readdirSync(path.join(folder, "somebody"))).toEqual(["picture-1.png"]);
  });
});

describe("copy_on_select & base-layout Cmd+C helpers", () => {
  it("detects base-layout Cmd+C across Kitty CSI u (incl. non-Latin base layout) and Ink key flags", () => {
    expect(isBaseLayoutCmdC("\u001B[99;9u")).toBe(true);
    expect(isBaseLayoutCmdC("[99;9u")).toBe(true);
    expect(isBaseLayoutCmdC("\u001B[1089::99;9u")).toBe(true); // Cyrillic key with base layout 'c' (99) + Super
    expect(isBaseLayoutCmdC("\u001B[67;10u")).toBe(true); // Super+Shift+C
    expect(isBaseLayoutCmdC("c", { super: true }, "linux")).toBe(true);
    expect(isBaseLayoutCmdC("c", { meta: true }, "darwin")).toBe(true);
    expect(isBaseLayoutCmdC("c", { meta: true }, "linux")).toBe(false);
    expect(isBaseLayoutCmdC("c", { ctrl: true }, "darwin")).toBe(false);
    expect(isBaseLayoutCmdC("\u001B[99;5u")).toBe(false); // Ctrl+C, not Super+C
  });

  it("respects copyOnSelect=false and preserves truthful clipboard | osc52 | none delivery when enabled", () => {
    const disabled = maybeCopyOnSelect("hello", { copyOnSelect: false });
    expect(disabled).toEqual({ attempted: false, landed: false, delivery: "none" });

    const escapes: string[] = [];
    const oscOnly = maybeCopyOnSelect("hello", {
      copyOnSelect: true,
      env: { SSH_CONNECTION: "1 2 3 4" },
      writeEscape: (seq) => escapes.push(seq),
    });
    expect(oscOnly).toEqual({ attempted: true, landed: true, delivery: "osc52" });
    expect(escapes[0]).toContain("\u001B]52;c;");

    const noneRoute = writeSystemClipboard("hello", {
      env: { SSH_CONNECTION: "1 2 3 4" },
    });
    expect(noneRoute).toBe("none");

    const osBridge = writeSystemClipboard("hello", {
      platform: "darwin",
      env: {},
      spawn: (() => ({ status: 0, error: undefined })) as never,
    });
    expect(osBridge).toBe("clipboard");
  });

  it("handles Cmd+C only when text is selected and returns truthful delivery", () => {
    const ignored = handleSelectionCopyKey("c", { super: true }, () => "");
    expect(ignored).toEqual({ handled: false, landed: false, delivery: "none" });

    const escapes: string[] = [];
    const copied = handleSelectionCopyKey(
      "\u001B[99;9u",
      undefined,
      () => "selected markdown",
      { env: { SSH_CONNECTION: "1 2 3 4" }, writeEscape: (seq) => escapes.push(seq) },
    );
    expect(copied).toEqual({
      handled: true,
      landed: true,
      delivery: "osc52",
      text: "selected markdown",
    });
    expect(escapes).toHaveLength(1);
  });
});
