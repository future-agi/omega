/** What stays of an answer: after Omega was closed, after a no, and behind another card. Nothing is run. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { withFileLock } from "./directory-trust-lock.js";
import type { ChatConfirmRequest } from "./types.js";

const posture = vi.hoisted(() => ({ fenced: true }));
vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => !posture.fenced,
  chatShellConfined: () => posture.fenced,
}));
import { makeChatApproveTool } from "./approval-gate.js";
import {
  approvalRulesPath,
  loadApprovalRules,
  matchApprovalRule,
  revokeApprovalRule,
  saveApprovalRule,
} from "./approval-rules.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { keptFamilies, keptFamily } from "./kept-families.js";
import { askingAsLane, type LaneApprovalScope } from "./lane-approval-origin.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

let base: string;
let root: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
const state = {
  answer: "always" as "always" | "session" | "once" | "no",
  mode: "default" as "default" | "plan",
};

const scripts = (test: string): string =>
  JSON.stringify({ name: "shop", scripts: { test, build: "tsc" } });
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-kept-")));
  root = path.join(base, "shop");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), scripts("vitest run"));
  execFileSync("git", ["init", "-q", root]);
  vi.stubEnv("OMEGA_HOME", path.join(base, "omega"));
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { answer: "always", mode: "default" });
  posture.fenced = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** The gate as the full-screen chat builds it: "always" saves the rules the card names, and only them. */
function gate(confirm?: (request: ChatConfirmRequest) => Promise<boolean>) {
  const answer = async (request: ChatConfirmRequest): Promise<boolean> => {
    cards.push(request);
    if (state.answer === "no") {
      request.reportDecline?.("denied");
      return false;
    }
    if (state.answer === "always" && request.grants?.includes("always") === true)
      for (const pattern of request.keepRules ?? [])
        saveApprovalRule({ workspaceRoot: root, pattern, kind: "command-prefix", sessionId: "s" });
    else if (state.answer === "session" && request.grants?.includes("session") === true)
      void request.onApprovalScope?.("session");
    return true;
  };
  return makeChatApproveTool(
    { stdout: { write: () => true }, sessionToolApprovals: answers, confirm: confirm ?? answer },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    true,
    () => state.mode,
    () => loadApprovalRules(root).rules,
    () => false,
  );
}
const call = (command: string): ToolApprovalRequest =>
  asBuiltInCall({
    id: "r",
    callId: "c",
    toolName: "shell",
    arguments: { command },
    reason: "asks",
  } as unknown as ToolApprovalRequest);
async function asks(command: string, approve = gate()): Promise<boolean> {
  const before = cards.length;
  await approve(call(command));
  return cards.length > before;
}

describe("a yes that is kept", () => {
  it("holds in the next chat, also in a folder answered with ask me, until the script changes or it is taken back", async () => {
    expect(await asks("npm test")).toBe(true);
    expect(cards[0]!.grants).toEqual(["session", "always"]);
    answers = new SessionToolApprovals(); // Omega was closed and started again
    expect(await asks("npm test -- --watch=false")).toBe(false);
    writeFileSync(path.join(root, "package.json"), scripts("node src/a.js"));
    expect(await asks("npm test")).toBe(true);
    answers = new SessionToolApprovals();
    expect(await asks("npm test")).toBe(false);
    for (const { id } of loadApprovalRules(root).rules) revokeApprovalRule(root, id);
    expect(await asks("npm test")).toBe(true);
  });

  it("is not offered and does not count without a fence", async () => {
    await asks("npm test");
    posture.fenced = false;
    expect(await asks("npm test")).toBe(true);
    expect(cards.at(-1)!.grants).toEqual(["session"]);
    expect(cards.at(-1)!.yes!.beware).toEqual([
      "It can read and change files outside this folder too.",
    ]);
  });

  it("is a rule that an earlier release reads as one exact line, and an exact rule never becomes more", async () => {
    await asks("npm test");
    const [rule] = loadApprovalRules(root).rules;
    expect(rule).toMatchObject({
      kind: "command-prefix",
      pattern: expect.stringMatching(/^npm test \* @\/.* #[0-9a-f]{64}$/u),
    });
    expect(keptFamily(rule!)).toMatchObject({ name: "npm test", place: root });
    for (const line of ["npm test", "npm test -- a"])
      expect(matchApprovalRule([rule!], line)).toBeUndefined();
    saveApprovalRule({ workspaceRoot: root, pattern: "npm run build *", sessionId: "s" });
    expect(keptFamilies(loadApprovalRules(root).rules)).toHaveLength(1);
    expect(await asks("npm run build")).toBe(true);
  });

  it("waits for another window that saves at the same moment", () => {
    saveApprovalRule({ workspaceRoot: root, pattern: "one", sessionId: "s" });
    const lock = `${approvalRulesPath(root)}.lock`;
    withFileLock(lock, () => expect(existsSync(lock)).toBe(true));
    saveApprovalRule({ workspaceRoot: root, pattern: "two", sessionId: "s" });
    expect(loadApprovalRules(root)).toMatchObject({
      chainOk: true,
      rules: [{ pattern: "one" }, { pattern: "two" }],
    });
    expect(existsSync(lock)).toBe(false);
    expect(readFileSync(approvalRulesPath(root), "utf8")).toContain("omega-approval-rules/v3");
  });
});

describe("a no", () => {
  beforeEach(() => {
    state.answer = "no";
  });

  it("holds until the person's next message, and after a second no for the chat", async () => {
    expect(await asks("npm test")).toBe(true);
    expect(await gate()(call("npm test -- --watch=false"))).toMatchObject({
      approved: false,
      reason: expect.stringContaining("the person said no to npm test before"),
    });
    expect(cards).toHaveLength(1);
    answers.nextMessage("go on");
    expect(await asks("npm test")).toBe(true);
    answers.nextMessage("go on");
    expect(await asks("npm test")).toBe(false);
    answers.nextMessage("please run npm test now");
    expect(await asks("npm test")).toBe(true);
  });

  it("is about that command only, and ends with a yes", async () => {
    await asks("npm test");
    expect(await asks("npm run build")).toBe(true);
    expect(answers.noes).toEqual(["npm test", "npm run build"]);
    answers.nextMessage("go on");
    state.answer = "session";
    expect(await asks("npm test")).toBe(true);
    expect(await asks("npm test")).toBe(false);
    expect(answers.noes).toEqual(["npm run build"]);
  });

  /** The person types this on the card in place of a yes. */
  const writes = (words: string) =>
    gate(async (request) => {
      cards.push(request);
      request.reportDecline?.("denied", words);
      return false;
    });

  it("with words is about that line only: another call of its kind is asked about", async () => {
    const decision = await writes("run only the cart test please")(call("npm test"));
    expect(decision).toMatchObject({
      approved: false,
      reason: expect.stringContaining('they wrote: "run only the cart test please"'),
      metadata: { declineCause: "denied", answeredInWords: true },
    });
    expect(await asks("npm test")).toBe(false);
    expect(await asks("npm test -- test/cart.test.js")).toBe(true);
    expect(answers.noes).toContain("npm test");
    answers.nextMessage("go on");
    expect(await asks("npm test")).toBe(true);
  });

  it("with words that name the line lets it be asked about again", async () => {
    await writes("first the build, then npm test")(call("npm test"));
    expect(await asks("npm run build")).toBe(true);
    expect(await asks("npm test")).toBe(true);
  });

  it.each([
    ["never run npm test again", false],
    ["Don't run npm test, it takes an hour", false],
    ["please do not ever run npm test", false],
    ["npm test never again", false],
    ["not `npm test`, only the cart", false],
    ["bitte nicht npm test", false],
    ["nie wieder npm test", false],
    ["no, first run the build and then npm test", true],
    ["do not build, just npm test", true],
    ["never npm test alone: npm run build, then npm test", true],
  ])("with the words %s: asked about again %s", async (words, again) => {
    await writes(words)(call("npm test"));
    expect(await asks("npm test")).toBe(again);
  });

  it("is not a card that nobody answered", async () => {
    const approve = gate(async (request) => {
      cards.push(request);
      request.reportDecline?.("timed_out");
      return false;
    });
    expect(await asks("npm test", approve)).toBe(true);
    expect(await asks("npm test", approve)).toBe(true);
  });
});

describe("a call that waited behind another card", () => {
  /** Asks for `later` while the card of `first` is open; `meanwhile` is what happens before the second card would come up. */
  async function second(
    first: string,
    later: string,
    meanwhile: () => void,
  ): Promise<boolean | undefined> {
    let settled: boolean | undefined;
    const approve = gate(async (request) => {
      cards.push(request);
      settled = await request.settledMeanwhile?.();
      return settled ?? true;
    });
    state.answer = "session";
    await asks(first);
    meanwhile();
    const decision = await approve(call(later));
    if (settled !== undefined) expect(decision.approved).toBe(settled);
    return settled;
  }

  it("runs without a card when the answer to the first one covers it", async () => {
    answers.clear();
    const given = new SessionToolApprovals();
    const approve = gate(async (request) => {
      // The person answers the first card with "2" while this call waits.
      answers.familiesOnCard(given.families({ trustedFolder: false, fenced: true }), {
        trustedFolder: false,
        fenced: true,
      })();
      return (await request.settledMeanwhile?.()) ?? false;
    });
    const first = answers;
    answers = given;
    state.answer = "session";
    await asks("npm test");
    answers = first;
    expect(await approve(call("npm test -- a"))).toMatchObject({
      approved: true,
      reason: expect.stringContaining("Session approval matched"),
    });
  });

  it("of a helper is judged as the helper's, also when the queue of cards looks again", async () => {
    let again: ChatConfirmRequest["settledMeanwhile"];
    const io = {
      confirm: async (request: ChatConfirmRequest) => {
        again = request.settledMeanwhile;
        return false;
      },
    };
    const lane = {
      io,
      isTty: true,
      confirm: (confirm) => confirm,
      answers: new SessionToolApprovals(),
      orchestration: { approved: false },
      grants: new WeakSet(),
    } as LaneApprovalScope;
    const approve = gate();
    state.answer = "session";
    await asks("npm test", approve);
    await askingAsLane(lane, () => approve(call("npm test")));
    expect(await again!()).toBeUndefined(); // the chat's yes is not the helper's
  });

  it("is still asked when nothing covers it, and refused when plan mode came on", async () => {
    expect(await second("npm test", "npm run build", () => undefined)).toBeUndefined();
    const approve = gate(async (request) => {
      state.mode = "plan";
      return (await request.settledMeanwhile?.()) ?? true;
    });
    expect(await approve(call("npm run build"))).toMatchObject({
      approved: false,
      metadata: { posture: "plan" },
    });
  });
});
