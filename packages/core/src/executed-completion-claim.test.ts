import { describe, expect, it } from "vitest";
import type { ContentPart } from "./types.js";
import {
  executedCompletionClaimIssue,
  type ExecutedCompletionToolEvidence
} from "./executed-completion-claim.js";

function proof(command: string): string {
  return `OMEGA_TB_VERIFICATION ${JSON.stringify({
    verificationCommand: command,
    verificationCommandExecuted: true
  })}`;
}

function execution(
  command: string,
  content: unknown = { exitCode: 0, timedOut: false, stdout: "OMEGA_PROBE_PASS" },
  overrides: Partial<ExecutedCompletionToolEvidence> = {}
): ExecutedCompletionToolEvidence {
  return {
    call: { id: "verify-1", name: "terminal.exec", arguments: { cmd: command } },
    result: {
      id: "verify-1",
      name: "terminal.exec",
      ok: true,
      content: content as never
    },
    mutating: true,
    ...overrides
  };
}

describe("executedCompletionClaimIssue", () => {
  it("leaves answers without an executed verification claim unchanged", () => {
    expect(executedCompletionClaimIssue("Done after manual review.", [])).toBeUndefined();
  });

  it("accepts an exact successful terminal execution", () => {
    const command = "bash /tmp/omega_probe.sh --case 'quoted value'";
    expect(executedCompletionClaimIssue(proof(command), [execution(command)])).toBeUndefined();
  });

  it("validates a proof emitted in multipart final content", () => {
    const command = "bash /tmp/omega_probe.sh";
    const content: ContentPart[] = [
      { type: "text", text: "Verification complete." },
      { type: "text", text: proof(command) }
    ];
    expect(executedCompletionClaimIssue(content, [execution(command)])).toBeUndefined();
  });

  it("rejects a claimed command that only appeared inside a larger terminal command", () => {
    const claimed = "/tmp/omega_probe.sh";
    const issue = executedCompletionClaimIssue(
      proof(claimed),
      [execution(`cat > ${claimed} <<'SH'\necho pass\nSH\n${claimed}`)]
    );
    expect(issue?.reason).toContain("exact terminal command was not run");
  });

  it.each([
    { exitCode: 3, timedOut: false },
    { exitCode: 0, timedOut: true },
    { exitCode: 0 },
    { exitCode: 0, timedOut: "false" }
  ])("rejects a non-canonical exact execution result: %j", (result) => {
    const command = "python3 /tmp/omega_probe.py";
    expect(executedCompletionClaimIssue(proof(command), [execution(command, result)])?.reason)
      .toContain("no matching exit-zero, non-timeout terminal result");
  });

  it("rejects mismatched result identity and tool name", () => {
    const command = "python3 /tmp/omega_probe.py";
    const mismatched = execution(command, undefined, {
      result: {
        id: "other-call",
        name: "browser.open",
        ok: true,
        content: { exitCode: 0, timedOut: false }
      }
    });
    expect(executedCompletionClaimIssue(proof(command), [mismatched])?.reason)
      .toContain("no matching exit-zero, non-timeout terminal result");
  });

  it("does not let a reused toolCallId bind a different command", () => {
    const claimed = "bash /tmp/exact.sh";
    const different = execution("bash /tmp/other.sh");
    expect(executedCompletionClaimIssue(proof(claimed), [different])?.reason)
      .toContain("exact terminal command was not run");
  });

  it("rejects duplicate proof fields instead of relying on JSON last-key wins", () => {
    const command = "bash /tmp/exact.sh";
    const ambiguous = `OMEGA_TB_VERIFICATION {"verificationCommand":"${command}","verificationCommand":"bash /tmp/other.sh","verificationCommandExecuted":true}`;
    expect(executedCompletionClaimIssue(ambiguous, [execution(command)])?.reason).toContain("duplicate");
  });

  it("binds Unicode-escaped proof keys and rejects semantic duplicates", () => {
    const command = "bash /tmp/exact.sh";
    const escaped = `OMEGA_TB_VERIFICATION {"\\u0076erificationCommand":"${command}","\\u0076erificationCommandExecuted":true}`;
    expect(executedCompletionClaimIssue(escaped, [execution(command)])).toBeUndefined();

    const duplicate = `OMEGA_TB_VERIFICATION {"verificationCommand":"${command}","\\u0076erificationCommand":"bash /tmp/other.sh","verificationCommandExecuted":true}`;
    expect(executedCompletionClaimIssue(duplicate, [execution(command)])?.reason).toContain("duplicate");
  });

  it("rejects stale proof after a later mutating tool result", () => {
    const command = "bash /tmp/exact.sh";
    const write = execution("ignored", { written: true }, {
      call: { id: "write-1", name: "terminal.write_file", arguments: { path: "/tmp/result", content: "changed" } },
      result: { id: "write-1", name: "terminal.write_file", ok: true, content: { written: true } },
      mutating: true
    });
    expect(executedCompletionClaimIssue(proof(command), [execution(command), write])?.reason).toContain("stale");
  });

  it("allows an explicitly read-only observation after verification", () => {
    const command = "bash /tmp/exact.sh";
    const read = execution("ignored", { value: "ok" }, {
      call: { id: "read-1", name: "terminal.read_file", arguments: { path: "/tmp/result" } },
      result: { id: "read-1", name: "terminal.read_file", ok: true, content: { value: "ok" } },
      mutating: false
    });
    expect(executedCompletionClaimIssue(proof(command), [execution(command), read])).toBeUndefined();
  });

  it("requires every executed-command proof object to have matching evidence", () => {
    const first = "bash /tmp/first.sh";
    const second = "bash /tmp/second.sh";
    const content = `${proof(first)}\n${proof(second)}`;
    expect(executedCompletionClaimIssue(content, [execution(first)])?.command).toBe(second);
  });

  it("fails closed on malformed proof-shaped JSON", () => {
    const malformed = `OMEGA_TB_VERIFICATION {"verificationCommand":"bash /tmp/exact.sh","verificationCommandExecuted":true`;
    expect(executedCompletionClaimIssue(malformed, [])?.reason).toContain("valid JSON proof object");
  });

  it("ignores an escaped proof example inside a JSON string", () => {
    const example = JSON.stringify({ example: { verificationCommandExecuted: true } });
    expect(executedCompletionClaimIssue(JSON.stringify(example), [])).toBeUndefined();
  });

  it("parses an escaped verification command from the proof JSON", () => {
    const command = "node -e \"console.log('ok')\"";
    expect(executedCompletionClaimIssue(proof(command), [execution(command)])).toBeUndefined();
  });
});
