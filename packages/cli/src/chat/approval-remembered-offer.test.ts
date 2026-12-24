/**
 * A card offers only the choices the gate will honor: a call that is asked about again must not offer `session`, and
 * `always` only where the saved command covers all of what the card showed.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** The chat gate with an operator who answers every card with "session", and what each card offered. */
function sessionAnswers(trusted = true): {
  readonly workspace: string;
  readonly cards: ChatConfirmRequest[];
  readonly approve: ReturnType<typeof makeChatApproveTool>;
} {
  const workspace = tempDir("omega-offer-ws-");
  const cards: ChatConfirmRequest[] = [];
  const prefixes: string[] = [];
  const sandbox = new LocalSandbox(chatSandboxPolicy(workspace, { confineShell: "off" }));
  // Whether this host can confine a shell decides about remembered approvals too, and is not what these tests are about.
  Object.defineProperty(sandbox, "describeConfinement", { value: undefined });
  const approve = makeChatApproveTool(
    {
      confirm: async (card) => {
        cards.push(card);
        void card.onApprovalScope?.("session");
        return true;
      },
      workspace,
    },
    true,
    sandbox,
    false,
    () => prefixes,
    undefined,
    (prefix) => {
      prefixes.push(prefix);
    },
    undefined,
    undefined,
    () => trusted,
  );
  return { workspace, cards, approve };
}
function exec(args: ToolApprovalRequest["arguments"]): ToolApprovalRequest {
  return asBuiltInCall({
    id: "a",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    callId: "c",
    arguments: args,
    reason: "test approval",
  });
}

describe("what an approval card offers", () => {
  it("a command inside the workspace offers every choice, and `session` is not asked again", async () => {
    const { cards, approve } = sessionAnswers();
    const call = exec({ command: "chmod", args: ["777", "build"] });
    await approve(call);
    expect((await approve(call)).approved).toBe(true);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.grants).toBeUndefined();
  });

  it("a path outside the workspace is asked about each time, so `session` is not offered", async () => {
    const { cards, approve } = sessionAnswers();
    const call = exec({
      command: "chmod",
      args: ["777", path.join(tempDir("omega-offer-out-"), "probe")],
    });
    await approve(call);
    await approve(call);
    expect(cards.map((card) => [card.factor, card.grants, card.onApprovalScope])).toEqual([
      ["world_writable_chmod", ["always"], undefined],
      ["world_writable_chmod", ["always"], undefined],
    ]);
  });

  it("a path outside the workspace keeps `always` only while no link leads to it", async () => {
    const { workspace, cards, approve } = sessionAnswers();
    const outside = tempDir("omega-offer-out-");
    writeFileSync(path.join(outside, "file"), "one");
    writeFileSync(path.join(outside, "other"), "two");
    mkdirSync(path.join(outside, "dir"));
    symlinkSync(outside, path.join(workspace, "link"));
    const offers = async (...args: string[]) => {
      await approve(exec({ command: "chmod", args: ["777", ...args] }));
      return cards.at(-1)!.grants;
    };
    const file = path.join(outside, "file");
    expect(await offers(file)).toEqual(["always"]);
    expect(await offers(path.join(outside, "dir", "new"))).toEqual(["always"]);
    expect(await offers(file, "link/other")).toEqual([]); // every path counts, not only the first
    rmSync(file);
    symlinkSync(path.join(outside, "other"), file);
    expect(await offers(file)).toEqual([]);
    rmSync(path.join(outside, "dir"), { recursive: true });
    symlinkSync(tempDir("omega-offer-else-"), path.join(outside, "dir"));
    expect(await offers(path.join(outside, "dir", "new"))).toEqual([]);
  });

  it("a link counts however the path is written, also when `..` stands after it", async () => {
    const { cards, approve } = sessionAnswers();
    const outside = tempDir("omega-offer-out-");
    const elsewhere = path.join(tempDir("omega-offer-else-"), "sub");
    mkdirSync(elsewhere);
    writeFileSync(path.join(outside, "file"), "one");
    const near = `../${path.basename(outside)}`; // beside the workspace
    const home = process.env["HOME"];
    process.env["HOME"] = outside;
    try {
      const written = [
        `${outside}/dir/../file`,
        `${outside}//dir/./../file`,
        `${outside}/dir/..`,
        `${near}/dir/../file`,
        `--reference=${outside}/dir/../file`,
        "~/dir/../file",
        "$HOME/dir/../file",
      ];
      const offers = async () => {
        const all: (readonly [string, ChatConfirmRequest["grants"]])[] = [];
        for (const text of written) {
          await approve(exec({ command: "chmod", args: ["777", text] }));
          all.push([text, cards.at(-1)!.grants]);
        }
        return all;
      };
      mkdirSync(path.join(outside, "dir"));
      expect(await offers()).toEqual(written.map((text) => [text, ["always"]]));
      rmSync(path.join(outside, "dir"), { recursive: true });
      symlinkSync(elsewhere, path.join(outside, "dir"));
      expect(await offers()).toEqual(written.map((text) => [text, []]));
    } finally {
      if (home === undefined) delete process.env["HOME"];
      else process.env["HOME"] = home;
    }
  });

  it("a path that leaves the workspace through a link is outside, also with `..` after the link or a new name under it", async () => {
    const { workspace, cards, approve } = sessionAnswers();
    const outside = path.join(tempDir("omega-offer-out-"), "sub");
    mkdirSync(outside);
    mkdirSync(path.join(workspace, "real", "deep"), { recursive: true });
    symlinkSync(outside, path.join(workspace, "link"));
    symlinkSync(path.join("real", "deep"), path.join(workspace, "near"));
    const leaves = async (text: string) => {
      const before = cards.length;
      await approve(exec({ command: "chmod", args: ["777", text] }));
      const card = cards[before]; // none: a `session` answer above still covers this command
      return card?.detail?.includes("outside workspace: ") === true && card.grants?.length === 0;
    };
    for (const text of [
      "link/../file",
      `${workspace}/link/../file`,
      "link/new",
      `${workspace}/link/new`,
      "near/../../link/new",
    ]) {
      expect([text, await leaves(text)]).toEqual([text, true]);
    }
    for (const text of ["real/../file", "near/../file", "near/new", `${workspace}/near/../file`]) {
      expect([text, await leaves(text), cards.at(-1)!.grants]).toEqual([text, false, undefined]);
    }
    await leaves("/dev/fd/../../etc"); // a device folder with `..` after it is a path like any other
    expect(cards.at(-1)!.detail).toContain("outside workspace: /dev/fd/../../etc");
  });

  it("a folder the shell enters by its written path is outside when that path is, also where a program reads it otherwise", async () => {
    const { workspace, cards, approve } = sessionAnswers();
    const outside = tempDir("omega-offer-out-");
    writeFileSync(path.join(outside, "f"), "one");
    mkdirSync(path.join(workspace, "a", "b"), { recursive: true });
    mkdirSync(path.join(workspace, "a", "out"));
    symlinkSync(path.join("a", "b"), path.join(workspace, "link"));
    symlinkSync(outside, path.join(workspace, "out"));
    await approve(exec({ command: "cd link/../out && cat f" }));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.detail).toContain("outside workspace: link/../out -> ");
    expect(cards[0]!.grants).toEqual([]);
    await approve(exec({ command: "cd link/../a && ls" })); // both ways of reading it stay inside
    expect(cards).toHaveLength(1);
  });

  it("once or deny only where the saved command would leave out something the card shows", async () => {
    const { workspace, cards, approve } = sessionAnswers();
    const outside = tempDir("omega-offer-out-");
    mkdirSync(path.join(workspace, "sub"));
    symlinkSync(outside, path.join(workspace, "link"));
    const calls = [
      { command: "ls", args: ["link"] }, // the link can point elsewhere next time
      { command: "chmod", args: ["777", path.join(outside, "probe")], cwd: "sub" },
      { command: "bash", args: [], stdin: "echo one" }, // the input is not part of the command
      { command: "chmod", args: ["777", "a\u200bb"] }, // characters nobody can see
    ];
    for (const args of calls) {
      await approve(exec(args));
      expect([cards.at(-1)!.grants, cards.at(-1)!.onApprovalScope], JSON.stringify(args)).toEqual([
        [],
        undefined,
      ]);
    }
    expect(cards).toHaveLength(calls.length);
  });

  it("once or deny only in a directory that is not trusted, where nothing is remembered", async () => {
    const { cards, approve } = sessionAnswers(false);
    const call = exec({ command: "chmod", args: ["777", "build"] });
    await approve(call);
    await approve(call);
    expect(cards.map((card) => [card.grants, card.onApprovalScope])).toEqual([
      [[], undefined],
      [[], undefined],
    ]);
  });

  it("a destructive call of an MCP tool keeps `session` for the same call, so its card offers it", async () => {
    const { cards, approve } = sessionAnswers();
    const annotations = { destructive: true, provenance: { kind: "mcp", source: "tickets" } };
    const call = (id: number) =>
      ({
        id: "a",
        toolName: "tickets_delete",
        callId: "c",
        arguments: { id },
        reason: "test approval",
        annotations,
      }) as unknown as ToolApprovalRequest;
    await approve(call(7));
    expect((await approve(call(7))).approved).toBe(true);
    expect(cards.map((card) => [card.factor, card.grants])).toEqual([
      ["destructive_tool", undefined],
    ]);
    await approve(call(8));
    expect(cards).toHaveLength(2);
  });
});
