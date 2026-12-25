/** Each kind of yes has a switch of its own: off means that no card offers it, that it covers nothing, and that the others stay. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";

const held = vi.hoisted(() => ({
  edits: true,
  scripts: true,
  git: true,
  sameLine: true,
  looking: true,
  pages: true,
}));
vi.mock("./held-kinds.js", () => ({ HELD: held }));
vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

type Kind = keyof typeof held;
let root = "";
let cards: ChatConfirmRequest[] = [];
let answers = new SessionToolApprovals();

beforeEach(() => {
  for (const kind of Object.keys(held) as Kind[]) held[kind] = true;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-held-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.js"), "one\n");
  writeFileSync(path.join(root, "notes.txt"), "x\n");
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "shop", scripts: { test: "vitest run" } }),
  );
  execFileSync("git", ["init", "-q", root]);
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  cards = [];
  answers = new SessionToolApprovals();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** The card of a call, or undefined when nobody was asked. Every card is answered with the widest yes it offers for the chat. */
async function cardOf(
  tool: string,
  args: JsonObject,
  trusted = false,
): Promise<ChatConfirmRequest | undefined> {
  const before = cards.length;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (card) => {
        cards.push(card);
        void card.onApprovalScope?.("session");
        return true;
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off", gitWork: true })),
    false,
    () => [],
    undefined,
    true,
    undefined,
    () => [],
    () => trusted,
  );
  const request = { id: "r", callId: "c", toolName: tool, arguments: args, reason: "asks" };
  await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return cards[before];
}

const line = (command: string) => cardOf("shell", { command });
const write = (name: string) => cardOf("file_write", { path: name, content: "y\n" });
const search = (query: string) => cardOf("web_search", { query });

/** For each kind: two calls, of which the first yes covers the second while the kind is on. */
const COVERED: Readonly<
  Record<
    Exclude<Kind, "looking">,
    readonly [() => ReturnType<typeof cardOf>, () => ReturnType<typeof cardOf>]
  >
> = {
  edits: [() => write("src/new.js"), () => write("src/other.js")],
  scripts: [() => line("npm test"), () => line("npm t")],
  git: [() => line("git add notes.txt"), () => line("git commit -m x")],
  sameLine: [() => line("go mod tidy"), () => line("go mod tidy")],
  pages: [() => search("cart totals"), () => search("cart rounding")],
};

describe("the switch of each kind of yes", () => {
  it.each(Object.entries(COVERED))(
    "%s: on, the second call needs no card",
    async (_kind, [first, second]) => {
      expect((await first())?.yes?.again).toBeDefined();
      expect(await second()).toBeUndefined();
    },
  );

  it.each(Object.entries(COVERED))(
    "%s: off, no card offers it and every call asks",
    async (kind, [first, second]) => {
      held[kind as Kind] = false;
      for (const call of [first, second, first, second]) {
        const card = await call();
        expect(card).toBeDefined();
        expect(card?.yes?.again).toBeUndefined();
        expect(card?.keepRules).toBeUndefined();
        expect(card?.onApprovalScope).toBeUndefined();
      }
    },
  );

  it("looking: on, a line that only looks needs no card; off, it asks in a folder that is not trusted", async () => {
    expect(await line("cat notes.txt")).toBeUndefined();
    held.looking = false;
    for (const command of ["cat notes.txt", "ls -la", "git diff"])
      expect(await line(command), command).toBeDefined();
  });

  it("git: covers no file that holds secrets, and nothing beside git that shows one", async () => {
    await line("git add notes.txt");
    expect(await line("git commit -m x")).toBeUndefined();
    writeFileSync(path.join(root, "prod.env"), "made up\n");
    for (const command of [
      "git add -A",
      "git add .",
      "git add prod.env",
      "git add '*' && git commit -m y",
    ])
      expect((await line(command))?.yes?.always, command).toBe("this takes prod.env into git");
    for (const command of ["git add notes.txt && cat prod.env", "git add notes.txt && git push"])
      expect(await line(command), command).toBeDefined();
  });

  it("off, one kind takes nothing from the others", async () => {
    held.scripts = false;
    held.sameLine = false;
    held.looking = false;
    expect((await line("git add notes.txt"))?.yes?.again).toBeDefined();
    expect(await line("git commit -m x")).toBeUndefined();
    expect(await line("git commit -m x && npm test")).toBeDefined();
    expect((await write("src/new.js"))?.yes?.again).toBeDefined();
    expect(await write("src/other.js")).toBeUndefined();
    expect(await line("touch src/third.js")).toBeUndefined();
    await search("cart totals");
    expect(await search("cart rounding")).toBeUndefined();
    expect(await line("touch src/fourth.js && npm test")).toBeDefined();
  });

  it("all off, a trusted folder still keeps exactly the same program and arguments, as before", async () => {
    for (const kind of Object.keys(held) as Kind[]) held[kind] = false;
    const same = () => cardOf("terminal_exec", { command: "chmod", args: ["777", "src"] }, true);
    expect((await same())?.onApprovalScope).toBeDefined();
    expect(await same()).toBeUndefined();
  });
});
