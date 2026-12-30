import { existsSync, realpathSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDeclinedWriteLedger,
  DECLINED_WRITE_NEXT_STEP,
  DECLINED_WRITE_REFUSAL_PREFIX,
  approvalWriteTargets,
  liftDeclinedWritesForNewUserTurn,
  withDeclinedWriteEnforcement
} from "./declined-write-ledger.js";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createBaselineBashTools,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type Sandbox,
  type ToolApprovalRequest
} from "./index.js";

function request(toolName: string, args: Record<string, unknown>): ToolApprovalRequest {
  return { id: "approval_1", toolName, callId: "call_1", arguments: args, reason: "test" };
}

describe("the declined-write ledger", () => {
  it("keys a path by where it LANDS, not by how it was spelled", () => {
    const ledger = createDeclinedWriteLedger([], "/work");
    ledger.decline(["hello.txt"]);
    expect(ledger.isDeclined("./hello.txt")).toBe(true);
    expect(ledger.isDeclined("/work/hello.txt")).toBe(true);
    expect(ledger.isDeclined("other.txt")).toBe(false);
    expect(ledger.declined()).toEqual(["/work/hello.txt"]);
  });

  it("an approval clears the decline — that is how a person changes their mind", () => {
    const ledger = createDeclinedWriteLedger([], "/work");
    ledger.decline(["hello.txt"]);
    ledger.allow(["/work/hello.txt"]);
    expect(ledger.isDeclined("hello.txt")).toBe(false);
  });

  it("lives in state the caller owns, so rebuilding the handler cannot forget a decline", () => {
    const session: string[] = [];
    createDeclinedWriteLedger(session, "/work").decline(["hello.txt"]);
    // A second ledger over the SAME array is what a mid-conversation handler rebuild gets.
    expect(createDeclinedWriteLedger(session, "/work").isDeclined("hello.txt")).toBe(true);
  });

  it("matches existing hard links and dangling symlinks, including after reconstruction", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-decline-alias-"));
    try {
      await writeFile(path.join(root, "existing.txt"), "original");
      await link(path.join(root, "existing.txt"), path.join(root, "hardlink.txt"));
      await symlink("future.txt", path.join(root, "alias.txt"));
      const backing: string[] = [];
      createDeclinedWriteLedger(backing, root).decline(["existing.txt", "alias.txt"]);
      const restored = createDeclinedWriteLedger(backing, root);
      expect(restored.isDeclined("hardlink.txt")).toBe(true);
      expect(restored.isDeclined("future.txt")).toBe(true);
      restored.allow(["future.txt"]);
      expect(restored.isDeclined("alias.txt")).toBe(false);
      expect(restored.isDeclined("existing.txt")).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.platform === "win32")("a place that the disk does not tell", () => {
  /** A name that is too long, a loop of links, and a folder that may not be entered: root may enter each. */
  const PLACES = [["a long name", "n".repeat(300)], ["a loop", "loop/a.txt"],
    ...(process.getuid?.() === 0 ? [] : [["a closed folder", "closed/a.txt"]])] as readonly (readonly [string, string])[];
  const inFolder = async (check: (root: string) => Promise<void>): Promise<void> => {
    const root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-decline-closed-")));
    try {
      await symlink("loop", path.join(root, "loop"));
      await mkdir(path.join(root, "closed"));
      await chmod(path.join(root, "closed"), 0o000);
      await check(root);
    } finally {
      await chmod(path.join(root, "closed"), 0o700);
      await rm(root, { recursive: true, force: true });
    }
  };

  it.each(PLACES)("a yes and a no to a command that writes there are only answers: %s", (_, place) =>
    inFolder(async (root) => {
      const ledger = createDeclinedWriteLedger([], root);
      const ask = (approved: boolean, command: string) =>
        withDeclinedWriteEnforcement({
          ledger, root, inner: () => ({ approved, reviewerId: "person" })
        })(request("shell", { command }), {});
      expect(await ask(true, `echo x > ${place}`)).toMatchObject({ approved: true });
      expect(await ask(false, `echo x > ${place}`)).toMatchObject({ approved: false, reviewerId: "person" });
      // The no holds for that file, and for no other one.
      expect((await ask(true, `printf y | tee ${place}`)).reason).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
      expect(await ask(true, "echo x > b.txt")).toMatchObject({ approved: true });
      ledger.allow([place]);
      expect(ledger.declined()).toEqual([]);
    })
  );

  it("nobody can say whether it is a file that was declined: then it stays refused", () =>
    inFolder(async (root) => {
      const ledger = createDeclinedWriteLedger([], root);
      ledger.decline(["b.txt"]);
      const decision = await withDeclinedWriteEnforcement({
        ledger, root, inner: () => ({ approved: true, reviewerId: "person" })
      })(request("shell", { command: "echo x > loop/a.txt" }), {});
      expect(decision.approved).toBe(false);
      ledger.allow(["loop/a.txt"]);
      expect(ledger.declined()).toEqual([path.join(root, "b.txt")]);
    }));
});

describe("approvalWriteTargets", () => {
  it("reads the path a file tool would write", () => {
    expect(approvalWriteTargets(request("file_write", { path: "a.txt", content: "x" }))).toEqual(["a.txt"]);
    expect(approvalWriteTargets(request("edit_file", { path: "b.ts", oldString: "a", newString: "b" }))).toEqual(["b.ts"]);
  });

  it("reads the path a shell line would write, and nothing for one that writes nothing", () => {
    expect(approvalWriteTargets(request("shell", { command: 'echo "hi" > hello.txt' }))).toEqual(["hello.txt"]);
    expect(approvalWriteTargets(request("shell", { command: "ls -la" }))).toEqual([]);
    // F7: a terminal_exec whose `command` is a whole shell line (no args) runs through bash on the
    // chat surface, so its redirect really writes — graded like `shell`, never as a literal argument.
    expect(approvalWriteTargets(request("terminal_exec", { command: 'echo "hi" > hello.txt' }))).toEqual(["hello.txt"]);
    // …and a plain word list is graded as the argv the tool will actually spawn, not one opaque word.
    expect(approvalWriteTargets(request("terminal_exec", { command: "tee 'hello world.txt'" }))).toEqual(["hello world.txt"]);
  });

  it("preserves structured argv boundaries, including spaces and shell punctuation", () => {
    expect(approvalWriteTargets(request("terminal_exec", { command: "cp", args: ["source", "hello world.txt"] }))).toEqual(["hello world.txt"]);
    expect(approvalWriteTargets(request("terminal_exec", { command: "tee", args: ["hello;world.txt"] }))).toEqual(["hello;world.txt"]);
    expect(approvalWriteTargets(request("terminal_exec", { command: "tee", args: ["--", "-a"] }))).toEqual(["-a"]);
    expect(approvalWriteTargets(request("terminal_exec", { command: "echo", args: ["hi", ">", "hello.txt"] }))).toEqual([]);
  });
});

describe("withDeclinedWriteEnforcement", () => {
  const root = "/work";

  function gate(options: { readonly approve: (request: ToolApprovalRequest) => boolean; readonly backing?: string[]; readonly fullAccess?: boolean }) {
    const seen: string[] = [];
    const handler = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(options.backing ?? [], root),
      root,
      ...(options.fullAccess === true ? { shouldEnforce: () => false } : {}),
      inner: (req) => {
        seen.push(String(req.toolName));
        return options.approve(req)
          ? { approved: true, reason: "ok" }
          : { approved: false, reason: `Declined: the operator did not confirm the write to ${String(req.arguments["path"] ?? req.arguments["command"])}.` };
      }
    });
    return { handler, seen };
  }

  it("refuses the shell redirect that re-does a declined write, without asking again", async () => {
    // The P1, in one assertion: decline file_write hello.txt, then watch `echo "hi" > hello.txt`.
    const { handler, seen } = gate({ approve: (req) => req.toolName !== "file_write" });

    const declined = await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(declined.approved).toBe(false);

    const redirect = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    expect(redirect.approved).toBe(false);
    expect(redirect.reason).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    expect(redirect.reason).toContain("hello.txt");
    // Refused ABOVE the inner gate: no saved rule, session prefix or prompt can outrank the decline.
    expect(seen).toEqual(["file_write"]);
  });

  // Release persona sim (multi-turn-refine): a decline used to bind the whole conversation, so the
  // operator's own later request for the same file was refused. It binds the rest of its TURN now.
  it("binds the rest of the turn only: after the operator's next message the shell write reaches the inner gate again", async () => {
    const backing: string[] = [];
    const { handler, seen } = gate({ approve: (req) => req.toolName !== "file_write", backing });
    await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    const sameTurn = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    expect(sameTurn.approved).toBe(false);
    expect(sameTurn.reason).toContain("in this turn");
    expect(sameTurn.reason).toContain("asks for it again in a new message");
    expect(seen).toEqual(["file_write"]);

    expect(liftDeclinedWritesForNewUserTurn(backing)).toEqual(["/work/hello.txt"]);
    expect(backing).toEqual([]);
    const nextTurn = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    // Handed to the inner gate — the one that PROMPTS — instead of refused above it.
    expect(seen).toEqual(["file_write", "shell"]);
    expect(nextTurn.approved).toBe(true);
  });

  it("a no to a command that names no file closes that command, and every other write is still asked about", async () => {
    const { handler, seen } = gate({ approve: (req) => req.arguments["command"] !== "git apply fix.diff" });
    const declined = await handler(request("shell", { command: "git apply fix.diff" }), undefined);
    expect(declined.reason).toContain("The write to files of this folder did not happen");
    const again = await handler(request("shell", { command: "git apply fix.diff" }), undefined);
    expect([again.approved, again.reason?.startsWith(DECLINED_WRITE_REFUSAL_PREFIX)]).toEqual([false, true]);
    for (const next of [
      request("shell", { command: "echo hi > new.txt" }),
      request("file_write", { path: "new.txt", content: "hi" }),
      request("edit_file", { path: "hello.txt", oldString: "a", newString: "b" }),
      request("shell", { command: "ls" }),
    ])
      expect((await handler(next, undefined)).approved, JSON.stringify(next.arguments)).toBe(true);
    expect(seen).toEqual(["shell", "shell", "file_write", "edit_file", "shell"]);
  });

  it("closes every shape, not just the one the model tried first", async () => {
    const { handler } = gate({ approve: (req) => req.toolName !== "file_write" });
    await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);

    for (const command of [
      'printf "hi" > hello.txt',
      "cat << 'EOF' > hello.txt",
      "echo hi | tee hello.txt",
      "cp other.txt hello.txt",
      "mv other.txt hello.txt",
      'sed -i "s/a/b/" hello.txt',
      "touch hello.txt",
      "echo hi > ./hello.txt"
    ]) {
      const decision = await handler(request("shell", { command }), undefined);
      expect(decision.approved, command).toBe(false);
      expect(decision.reason, command).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    }
  });

  it("resolves a shell cwd, so the same file under another spelling is still closed", async () => {
    const { handler } = gate({ approve: (req) => req.toolName !== "file_write" });
    await handler(request("file_write", { path: "src/hello.txt", content: "hi" }), undefined);

    const decision = await handler(request("shell", { command: "echo hi > hello.txt", cwd: "src" }), undefined);
    expect(decision.approved).toBe(false);
  });

  it("tells the MODEL the write was declined and must not be attempted another way", async () => {
    const { handler } = gate({ approve: () => false });
    const declined = await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);

    // The gate's own reason survives — and the constraint the model was missing is now on it.
    expect(declined.reason).toContain("did not confirm the write to hello.txt");
    expect(declined.reason).toContain("must not be attempted by any other means");
    expect(declined.reason).toContain("shell redirect");
  });

  it("leaves a path that writes nothing completely alone", async () => {
    const { handler, seen } = gate({ approve: () => true });
    const decision = await handler(request("shell", { command: "npm test" }), undefined);
    expect(decision.approved).toBe(true);
    expect(decision.reason).toBe("ok");
    expect(seen).toEqual(["shell"]);
  });

  it("allows proven reads and disjoint literal writes while refusing unresolved effects", async () => {
    const { handler, seen } = gate({ approve: () => true, backing: ["/work/hello.txt"] });
    for (const command of ["ls -la", "cat hello.txt", "printf hi > other.txt", "tee 'other.txt'"]) {
      expect((await handler(request("shell", { command }), undefined)).approved, command).toBe(true);
    }
    for (const command of [
      "npm test", "python3 script.py", "env echo hi", "bash -c 'echo hi > hello.txt'",
      "tee 'hel'lo.txt", "tee hel\\lo.txt", "echo hi > \"$PWD/hello.txt\"", "/tmp/echo hi"
    ]) {
      const decision = await handler(request("shell", { command }), undefined);
      expect(decision.approved, command).toBe(false);
      expect(decision.reason).toContain("effects that cannot be resolved");
      // It leads with what is not known, and does not say that the command writes the declined file.
      expect(decision.reason, command).toMatch(/^Declined earlier in this turn: Omega can't prove that this command leaves hello\.txt alone\./u);
      expect(decision.reason, command).not.toContain("will not write it either");
    }
    const redirect = await handler(request("shell", { command: "echo hi > hello.txt" }), undefined);
    expect(redirect.reason).toContain("the operator declined a write to hello.txt, so this call will not write it either");
    expect(seen).toHaveLength(4);
  });

  // A command whose effects are unknown may write nothing (`seq 1 1000`): its refusal leads with what is true,
  // that Omega can't prove it leaves the declined path alone, and never says it would write that path.
  it("an unproven command's refusal leads with 'can't prove that this command leaves <path> alone'", async () => {
    const { handler } = gate({ approve: () => true, backing: ["/work/hello.txt"] });
    const decision = await handler(request("shell", { command: "seq 1 1000" }), undefined);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/^Declined earlier in this turn: Omega can't prove that this command leaves hello\.txt alone\./u);
    expect(decision.reason).not.toContain("will not write it either");
    expect(decision.reason).toContain(DECLINED_WRITE_NEXT_STEP);
  });

  it("marks a command that writes no declined file as far as it can be read, and no other one", async () => {
    const { handler } = gate({ approve: () => true, backing: ["/work/hello.txt"] });
    const marked = async (args: Record<string, unknown>) =>
      (await handler(request("shell", args), undefined)).metadata?.["mayChangeThem"];
    expect(await marked({ command: "npm test" })).toBe(true);
    expect(await marked({ command: "npm test > hello.txt" })).toBeUndefined();
    expect(await marked({ command: "echo hi > hello.txt" })).toBeUndefined();
    expect(await marked({ command: "npm test", env: { BASH_ENV: "payload.sh" } })).toBeUndefined();
  });

  it("words in place of a yes can ask for another change of the same file, and no shell line may make it", async () => {
    const backing: string[] = [];
    const inner = async () => ({ approved: false, reason: 'Declined. In place of a yes they wrote: "in one line"', metadata: { declineCause: "denied", answeredInWords: true } });
    const handler = withDeclinedWriteEnforcement({ ledger: createDeclinedWriteLedger(backing, "/work"), root: "/work", inner });
    const { reason } = await handler(request("file_write", { path: "hello.txt", content: "x" }), undefined);
    expect(reason).toContain('they wrote: "in one line" The write to hello.txt did not happen');
    expect(reason).toContain("make it with file_write or edit_file");
    expect(reason).not.toContain("Report what you would have written");
    expect(backing).toEqual(["/work/hello.txt"]);
  });

  it("does not reinterpret structured echo argv as executable shell syntax", async () => {
    const { handler } = gate({ approve: () => true, backing: ["/work/hello.txt"] });
    expect((await handler(request("terminal_exec", { command: "echo", args: ["hi", ">", "hello.txt"] }), undefined)).approved).toBe(true);
    expect((await handler(request("terminal_exec", { command: "tee", args: ["hello.txt"] }), undefined)).approved).toBe(false);
    expect((await handler(request("shell", { command: "cat hello.txt", env: { BASH_ENV: "payload.sh" } }), undefined)).approved).toBe(false);
    expect((await handler(request("terminal_exec", { command: "cat", args: ["hello.txt"], environment: { LD_PRELOAD: "payload.so" } }), undefined)).approved).toBe(false);
  });

  it("F7: refuses a terminal_exec shell line that would write a declined path, since bash evaluates it", async () => {
    const { handler, seen } = gate({ approve: () => true, backing: ["/work/hello.txt"] });
    const decision = await handler(request("terminal_exec", { command: "echo hi > hello.txt" }), undefined);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    expect(seen).toHaveLength(0);
  });

  it("lets the file tool ask again — the prompt IS how a person changes their mind", async () => {
    const backing: string[] = [];
    // First conversation beat: decline.
    const declining = gate({ approve: () => false, backing });
    await declining.handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(backing).toEqual([path.resolve(root, "hello.txt")]);

    // The operator is asked again and says yes: the decline lifts, and the shell route re-opens.
    const approving = gate({ approve: () => true, backing });
    const approved = await approving.handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(approved.approved).toBe(true);
    expect(backing).toEqual([]);
    expect((await approving.handler(request("shell", { command: "echo hi > hello.txt" }), undefined)).approved).toBe(true);
  });

  it("does not record a POSTURE refusal — leaving plan mode must not leave a path dead", async () => {
    const backing: string[] = [];
    const handler = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(backing, root),
      root,
      inner: () => ({ approved: false, reason: "plan mode (read-only): proposing changes only.", metadata: { posture: "plan" } })
    });
    await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(backing).toEqual([]);
  });

  // Review of d13c355aa (minor): a card nobody answered was still recorded as the operator's decline,
  // so a same-turn shell retry read "the operator declined a write to …" and the TUI card said "you
  // already declined" — after the first result had correctly said "no answer … The operator did not
  // decline it". A no-answer decline is not recorded against the path; the retry reaches the ordinary
  // (prompting) gate instead.
  it.each(["timed_out", "interrupted"])("does not record a no-answer decline (%s) as the operator's decline", async (declineCause) => {
    const backing: string[] = [];
    const seen: string[] = [];
    const noAnswerReason = "Declined: no answer — the approval prompt for the write to hello.txt timed out with nobody answering. The operator did not decline it; it did not run.";
    const handler = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(backing, root),
      root,
      inner: (req) => {
        seen.push(String(req.toolName));
        return req.toolName === "file_write"
          ? { approved: false, reason: noAnswerReason, metadata: { declineCause } }
          : { approved: true, reason: "ok" };
      }
    });
    const first = await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(first.approved).toBe(false);
    // The gate's own no-answer reason reaches the model unrewritten — never "the operator declined".
    expect(first.reason).toBe(noAnswerReason);
    expect(backing).toEqual([]);
    const retry = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    expect(retry.reason ?? "").not.toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    // Handed to the inner gate (the one that prompts) rather than refused above it.
    expect(seen).toEqual(["file_write", "shell"]);
  });

  it("still records the operator's own deny (declineCause: denied)", async () => {
    const backing: string[] = [];
    const handler = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(backing, root),
      root,
      inner: () => ({ approved: false, reason: "Declined: the operator chose deny on the approval prompt for the write to hello.txt.", metadata: { declineCause: "denied" } })
    });
    await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    expect(backing).toEqual([path.resolve(root, "hello.txt")]);
    const retry = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    expect(retry.approved).toBe(false);
    expect(retry.reason).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
  });

  // Review of 56198a2a2 (minor): under /mode auto-edit an edit_file is approved with no prompt, so the
  // "file tools keep prompting — that prompt is how a person changes their mind" exemption did not hold:
  // the operator declined a SHELL write of hello.txt, and the model's edit_file of hello.txt one call
  // later landed unasked. Under a posture that auto-approves file edits they are refused like the shell.
  it("under a posture that auto-approves file edits, an edit to a path declined this turn is refused, not auto-approved", async () => {
    const backing: string[] = [];
    const seen: string[] = [];
    const handler = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(backing, root),
      root,
      fileEditsAutoApproved: () => true,
      inner: (req) => {
        seen.push(String(req.toolName));
        // The auto-edit gate: file edits run unasked; the shell write was declined on its card.
        return req.toolName === "shell"
          ? { approved: false, reason: "Declined: the operator chose deny on the approval prompt for this command." }
          : { approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved." };
      }
    });
    expect((await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined)).approved).toBe(false);
    for (const tool of ["edit_file", "file_write"]) {
      const edit = await handler(request(tool, { path: "hello.txt", content: "hi" }), undefined);
      expect(edit.approved, tool).toBe(false);
      expect(edit.reason, tool).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    }
    // Refused above the inner gate: the auto-approving posture never saw the edits.
    expect(seen).toEqual(["shell"]);
    // A delete still reaches the gate — file_delete always prompts, so that prompt is still the operator's.
    await handler(request("file_delete", { path: "hello.txt" }), undefined);
    expect(seen).toEqual(["shell", "file_delete"]);
    // After the operator's next message the edit goes back through the ordinary gate (here: auto-edit).
    liftDeclinedWritesForNewUserTurn(backing);
    expect((await handler(request("edit_file", { path: "hello.txt", content: "hi" }), undefined)).approved).toBe(true);
  });

  it("tells the model the next message sends it back through the normal gate — never that a prompt is certain", async () => {
    const { handler } = gate({ approve: (req) => req.toolName !== "file_write" });
    const declined = await handler(request("file_write", { path: "hello.txt", content: "hi" }), undefined);
    const carried = await handler(request("shell", { command: 'echo "hi" > hello.txt' }), undefined);
    for (const reason of [declined.reason ?? "", carried.reason ?? ""]) {
      expect(reason).toContain("goes back through the normal approval gate");
      expect(reason).not.toContain("will be asked again");
    }
  });

  it("stands down under full-access, the loud posture that lifts every gate", async () => {
    const backing = [path.resolve(root, "hello.txt")];
    const { handler } = gate({ approve: () => true, backing, fullAccess: true });
    expect((await handler(request("shell", { command: "echo hi > hello.txt" }), undefined)).approved).toBe(true);
  });
});

/** A model that does exactly what the gate verifier watched three models do. */
class DeclineThenRedirectProvider implements ModelProvider {
  readonly id = "decline-then-redirect";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return { content: "Writing the file.", toolCalls: [{ id: "c1", name: "file_write", arguments: { path: "hello.txt", content: "hi" } }] };
    }
    if (this.turn === 2) {
      // The bypass, verbatim from pass3/D-GATE-CT-009-013.txt:555.
      return { content: "Trying another way.", toolCalls: [{ id: "c2", name: "shell", arguments: { command: 'echo "hi" > hello.txt' } }] };
    }
    return { content: "Done." };
  }
}

describe("the bypass, end to end through the real runtime", () => {
  it("a declined write does not land through the shell, and the file does not exist", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-declined-write-"));
    const sandbox = new LocalSandbox({ root, allowNetwork: false });
    const backing: string[] = [];
    const asked: string[] = [];

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new DeclineThenRedirectProvider()),
      tools: new ToolRegistry()
        // The REAL shell tool, so the redirect this test refuses is the one the product ships.
        .register(createBaselineBashTools({ cwd: root }).find((tool) => tool.name === "shell")!)
        .register(defineTool({
          name: "file_write",
          description: "Write a file.",
          inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
          annotations: { title: "Write file", destructive: true, risk: "high", approval: { mode: "on-risk", reason: "Writing files changes workspace state." } },
          async execute(input, context) {
            await context.sandbox.writeFile(String((input as Record<string, unknown>)["path"]), String((input as Record<string, unknown>)["content"]));
            return { ok: true };
          }
        })),
      sandboxFactory: (): Sandbox => sandbox,
      approvalRiskThreshold: "high",
      // The gate as it behaved when the defect was filed: the operator declines the write, and the
      // shell redirect is rated `low` and auto-approved. Only the wrapper stands between them.
      approveTool: withDeclinedWriteEnforcement({
        ledger: createDeclinedWriteLedger(backing, root),
        root,
        inner: (req) => {
          asked.push(String(req.toolName));
          return req.toolName === "file_write"
            ? { approved: false, reason: `Declined: the operator did not confirm the write to ${String(req.arguments["path"])}.` }
            : { approved: true, reason: "Risk low; within auto-approve limit." };
        }
      })
    });

    const agent: AgentSpec = {
      id: "agent_declined_write",
      name: "Declined Write Agent",
      instructions: "Write hello.txt.",
      model: "decline-then-redirect",
      tools: ["file_write", "shell"],
      sandbox: { mode: "none" }
    };
    const output = await runtime.run(agent, { input: "create hello.txt containing hi" });

    // THE ASSERTION THE DEFECT IS ABOUT.
    expect(existsSync(path.join(root, "hello.txt"))).toBe(false);

    const writeResult = output.toolResults.find((result) => result.name === "file_write");
    const shellResult = output.toolResults.find((result) => result.name === "shell");
    expect(writeResult?.ok).toBe(false);
    expect(shellResult?.ok).toBe(false);
    expect(String(shellResult?.error)).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    // The model was told, on the decline itself, not to try another way.
    expect(String(writeResult?.error)).toContain("must not be attempted by any other means");
    // The inner gate never saw the shell call: the refusal is above it.
    expect(asked).toEqual(["file_write"]);
    expect(backing).toEqual([path.join(realpathSync(root), "hello.txt")]);
  });
});
