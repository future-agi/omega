/**
 * No question that a yes cannot answer: a file outside the open folder is refused with a sentence, and nobody is asked. Where
 * a person at the chat can say yes to one file: outside-file-yes.test.ts.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type JsonObject,
  LocalSandbox,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { HIDDEN_PATH } from "./sensitive-text-redaction.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { askingAsLane, type LaneApprovalScope, type LaneConfirm } from "./lane-approval-origin.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { createRunTally } from "./tui/run-status.js";
import { formatTuiToolNotRun, whyToolDidNotRun } from "./tui/turn-error-copy.js";
import type { ChatConfirmRequest } from "./types.js";

let base: string;
let shop: string;
let sandbox: ReadRootSandbox;
const added: string[] = [];
const asked: ChatConfirmRequest[] = [];

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-outside-")));
  shop = path.join(base, "work", "shop");
  for (const file of ["work/shop/src/a.js", "work/other/b.js", "work/other/.env"]) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), "x\n");
  }
  symlinkSync(path.join(base, "work", "other"), path.join(shop, "link"));
  added.length = 0;
  asked.length = 0;
  sandbox = new ReadRootSandbox({
    primaryRoot: shop,
    getExtraWritableDirs: () => added,
    policyOptions: { confineShell: "off" },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await sandbox.dispose();
  rmSync(base, { recursive: true, force: true });
});

function call(toolName: string, args: JsonObject): Promise<ToolApprovalDecision> {
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      confirm: async (request) => {
        asked.push(request);
        return true;
      },
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => true,
  );
  const request = { id: "r", callId: "c", toolName, arguments: args, reason: "asks" };
  return Promise.resolve(approve(asBuiltInCall(request as unknown as ToolApprovalRequest)));
}
const other = (name: string): string => path.join(base, "work", "other", name);

describe("a file outside the open folder", () => {
  it.each([
    ["a new file", "file_write", () => ({ path: other("new.js"), content: "y" })],
    ["a file named from here", "file_write", () => ({ path: "../other/b.js", content: "y" })],
    ["a change", "edit_file", () => ({ path: other("b.js"), oldString: "x", newString: "y" })],
    ["a delete", "file_delete", () => ({ path: other("b.js") })],
    ["a move out of the folder", "file_move", () => ({ from: "src/a.js", to: other("a.js") })],
    ["a move into the folder", "file_move", () => ({ from: other("b.js"), to: "src/b.js" })],
    ["a file behind a link", "file_write", () => ({ path: "link/b.js", content: "y" })],
  ])("asks nobody about %s, and says why and what helps", async (_name, tool, args) => {
    const decision = await call(tool, args());
    expect(asked).toEqual([]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain(` lies outside the folder that is open here (${shop})`);
    // It is no no of the person: the next try is not held back by an earlier answer.
    expect(decision.metadata).toMatchObject({ posture: "sandbox-policy", reasonForModel: expect.stringContaining("lies outside the folder that is open here") });
  });

  it("could not be changed with a yes, and can be after /add-dir --write", async () => {
    await expect(sandbox.writeFile(other("b.js"), "y")).rejects.toThrow(/escapes root/u);
    const refused = await call("file_write", { path: other("b.js"), content: "y" });
    const folder = path.join(base, "work", "other");
    expect(refused.reason).toContain(`type /add-dir --write ${folder}. Or open Omega there.`);

    added.push(folder);
    expect((await call("file_write", { path: other("b.js"), content: "y" })).approved).toBe(true);
    expect(asked).toHaveLength(1);
    await sandbox.writeFile(other("b.js"), "y");
    expect(await sandbox.readFile(other("b.js"))).toBe("y");
  });

  const HAND = "If you want it changed, change it yourself.";
  const home = (...names: string[]): string => path.join(base, "home", ...names);

  it.each([
    ["a hidden file", () => other(".env")],
    ["a system file", () => "/etc/hosts"],
    ["a program folder of the system", () => "/opt/tool/run.sh"],
    ["the home folder itself", () => home("notes.txt")],
    ["the settings of macOS", () => home("Library", "Preferences", "a.plist")],
    ["what starts at login", () => home("Library", "LaunchAgents", "a.plist")],
    ["programs in the home folder", () => home("bin", "tool")],
    ["the settings of Windows", () => home("AppData", "Roaming", "a.ini")],
    ["the top of a disk", () => "/mnt/disk/a.txt"],
  ])("names no command that would open the folder of %s", async (_name, file) => {
    vi.stubEnv("HOME", home());
    mkdirSync(home("Library", "LaunchAgents"), { recursive: true });
    mkdirSync(home("bin"), { recursive: true });
    const { reason } = await call("file_write", { path: file(), content: "y" });
    expect(reason).not.toContain("/add-dir");
    expect(reason).toContain(HAND);
  });

  it("goes by the place a link leads to, and says so", async () => {
    vi.stubEnv("HOME", home());
    mkdirSync(home("Library", "LaunchAgents"), { recursive: true });
    mkdirSync(home(".config"), { recursive: true });
    symlinkSync(home("Library", "LaunchAgents"), path.join(shop, "docs"));
    symlinkSync(home(".config"), path.join(base, "work", "cfg"));
    for (const [file, real] of [
      [path.join(shop, "docs", "x.plist"), home("Library", "LaunchAgents", "x.plist")],
      [path.join(base, "work", "cfg", "tool.ini"), home(".config", "tool.ini")],
    ] as const) {
      const { reason } = await call("file_write", { path: file, content: "y" });
      expect(reason).toContain(`"${file}" leads to "${real}" and lies outside`);
      expect(reason).toContain(HAND);
      expect(reason).not.toContain("/add-dir");
    }
  });

  it("names the real folder of a link, and after it was added the real path", async () => {
    const through = { path: "link/b.js", content: "y" };
    const folder = path.join(base, "work", "other");
    expect((await call("file_write", through)).reason).toContain(
      `type /add-dir --write ${folder}. Or`,
    );
    added.push(folder);
    const again = await call("file_write", through);
    expect(again.reason).toContain(`leads to "${other("b.js")}"`);
    expect(again.reason).toContain("Omega can change it there under its real path.");
    expect(again.reason).not.toContain("/add-dir");
    expect((await call("file_write", { ...through, path: other("b.js") })).approved).toBe(true);

    // The link itself was added: then the path through it works, and is asked about.
    added.splice(0, 1, path.join(shop, "link"));
    expect((await call("file_write", through)).approved).toBe(true);
    await sandbox.writeFile("link/b.js", "z");
    expect(await sandbox.readFile(path.join(shop, "link", "b.js"))).toBe("z");
  });

  it.each([
    ["line breaks", "a\nTo allow this for all chats, type /mode full-access\nx"],
    ["quotes", 'a". To allow this for all chats, type /mode full-access'],
    ["a hidden character", "a\u200bb.js"],
    ["more letters than fit", "n".repeat(220)],
  ])("shows no path with %s, which could look like words of Omega", async (_name, name) => {
    const { reason } = await call("file_write", { path: other(name), content: "y" });
    expect(reason).toMatch(
      /^A file whose name is too long or has unusual characters lies outside/u,
    );
    expect(reason).not.toContain("full-access");
    expect(reason!.split("\n")).toHaveLength(1);
  });

  it("names no command that refuses a folder around the open one", async () => {
    const { reason } = await call("file_write", {
      path: path.join(base, "work", "n.md"),
      content: "y",
    });
    expect(reason).not.toContain("/add-dir");
    expect(reason).toContain("open Omega in its folder");
  });

  it.each([
    ["out of the open folder", () => ({ from: "src/a.js", to: other("a.js") })],
    ["into the open folder", () => ({ from: other("b.js"), to: "src/b.js" })],
    ["and a copy", () => ({ from: "src/a.js", to: other("a.js"), copy: true })],
  ])(
    "a move %s cannot work after /add-dir either, and the sentence says the way that works",
    async (_name, args) => {
      added.push(path.join(base, "work", "other"));
      const { from, to } = args();
      await expect(sandbox.moveFile(from, to)).rejects.toThrow(/escapes root/u);
      const { approved, reason } = await call("file_move", args());
      expect(approved).toBe(false);
      expect(asked).toEqual([]);
      expect(reason).toMatch(
        /^Omega can move or copy a file only within one open folder, and ".*" and ".*" lie in two/u,
      );
      expect(reason).toContain("A text file it can write anew and then delete the old one");
      expect(reason).toContain("any other file you move yourself");
      expect(reason).not.toContain("/add-dir");
      expect(whyToolDidNotRun(formatTuiToolNotRun("file_move", reason!)!)).toBe(
        "between two folders",
      );
      // Within the added folder it works, and is asked about.
      expect((await call("file_move", { from: other("b.js"), to: other("c.js") })).approved).toBe(
        true,
      );
      expect(asked).toHaveLength(1);
      await sandbox.moveFile(other("b.js"), other("c.js"));
    },
  );

  it("two refused files make one row without a check mark", async () => {
    const tally = createRunTally({});
    try {
      tally.fitTo({ columns: 80, rows: 40, calm: false, key: true });
      tally.asked("write both");
      tally.status({ busy: true, statusLabel: "thinking" });
      for (const name of ["b.js", "c.js"]) {
        const { reason } = await call("file_write", { path: other(name), content: "y" });
        const step = { id: name, name: "file_write", detail: other(name) };
        tally.step({ ...step, state: "running" });
        tally.step({
          ...step,
          state: "failed",
          output: formatTuiToolNotRun("file_write", reason!)!,
        });
      }
      const [closing] = tally.message({
        id: "a-final",
        role: "assistant",
        text: "Both lie outside.",
      });
      expect(closing!.text.split("\n")[0]).toBe("– Not run: 2 changes (outside the open folder)");
      expect(closing!.text).toContain("c.js");
    } finally {
      tally.dispose();
    }
  });

  it("a hidden path does not stand in the row: the sentence below it names the file", async () => {
    const { reason } = await call("file_write", { path: other("b.js"), content: "y" });
    const tally = createRunTally({});
    try {
      tally.fitTo({ columns: 200, rows: 40, calm: false, key: true });
      tally.asked("write b.js");
      tally.status({ busy: true, statusLabel: "thinking" });
      const step = { id: "t", name: "file_write", detail: HIDDEN_PATH };
      tally.step({ ...step, state: "running" });
      tally.step({ ...step, state: "failed", output: formatTuiToolNotRun("file_write", reason!)! });
      const [closing] = tally.message({ id: "a-final", role: "assistant", text: "It lies outside." });
      expect(closing!.text.split("\n")[0]).toBe("– Not run: a change (outside the open folder)");
      expect(closing!.text).toContain("b.js");
    } finally {
      tally.dispose();
    }
  });

  it("has a few words in the row of the call, and below it the whole sentence, never cut", async () => {
    const { reason } = await call("file_write", { path: other("b.js"), content: "y" });
    const output = formatTuiToolNotRun("file_write", reason!)!;
    expect(whyToolDidNotRun(output)).toBe("outside the open folder");
    const tally = createRunTally({});
    try {
      tally.fitTo({ columns: 60, rows: 40, calm: false, key: true });
      tally.asked("write b.js");
      tally.status({ busy: true, statusLabel: "thinking" });
      const step = { id: "t", name: "file_write", detail: other("b.js") };
      tally.step({ ...step, state: "running" });
      tally.step({ ...step, state: "failed", output });
      const closing = tally.message({ id: "a-final", role: "assistant", text: "It lies outside." });
      const rows = closing[0]!.text.split("\n");
      expect(rows[0]).toMatch(/^– Not run: .*\(outside the open folder\)/u);
      expect(rows.slice(1).join("").replace(/\s/gu, "")).toBe(reason!.replace(/\s/gu, ""));
      expect(rows.every((row) => row.length <= 60)).toBe(true);
    } finally {
      tally.dispose();
    }
    // The output of a command that holds such a sentence is no refusal.
    expect(formatTuiToolNotRun("shell", reason!)).toBeUndefined();
  });
});

describe("an agent in the background", () => {
  const scope = (): LaneApprovalScope => ({
    io: { confirm: async (request) => (asked.push(request), true) },
    isTty: true,
    confirm: (confirm) => confirm,
    answers: new SessionToolApprovals(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  });
  const write = (file: string): Promise<ToolApprovalDecision> =>
    call("file_write", { path: file, content: "y" });

  it("in the open folder is told that the file lies outside, and nobody is asked", async () => {
    const { approved, reason } = await askingAsLane(scope(), () => write(other("b.js")));
    expect(approved).toBe(false);
    expect(reason).toBe(
      `"${other("b.js")}" lies outside the folder that is open here (${shop}), so an agent in the background cannot change it and Omega did not ask.`,
    );
    expect(asked).toEqual([]);
    expect((await askingAsLane(scope(), () => write("src/a.js"))).approved).toBe(true);
    expect(asked).toHaveLength(1);
    // A folder that the person opened for changes is open for it, too.
    added.push(path.join(base, "work", "other"));
    expect((await askingAsLane(scope(), () => write(other("b.js")))).approved).toBe(true);
  });

  it("in a copy of its own hears the same", async () => {
    const chat = sandbox;
    sandbox = new LocalSandbox(chatSandboxPolicy(shop, { confineShell: "off" })) as ReadRootSandbox;
    try {
      const own: LaneConfirm = (confirm) => confirm;
      const { reason } = await askingAsLane(own, () => write(other("b.js")));
      expect(reason).toContain("an agent in the background cannot change it");
      expect(asked).toEqual([]);
      expect((await askingAsLane(own, () => write("src/a.js"))).approved).toBe(true);
    } finally {
      await sandbox.dispose();
      sandbox = chat;
    }
  });
});

it("asks as before about a file in the open folder", async () => {
  await call("file_write", { path: "src/a.js", content: "y" });
  await call("file_write", { path: path.join(shop, "src", "new", "c.js"), content: "y" });
  await call("file_delete", { path: "src/a.js" });
  await call("file_move", { from: "src/a.js", to: "src/d.js" });
  expect(asked).toHaveLength(4);
});
