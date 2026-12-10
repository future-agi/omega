import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore, type JsonObject, type OmegaDurableTaskJournalStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { FakeLaneLauncher, RUN_A, runTestScript, throwingLauncher } from "./orchestration-script.test-helper.js";

/** sha256 hex of the UTF-8 bytes, computed here independently of the module under test. */
const sha256 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const SCRIPT = "const r = await agent('café'); return r;";
const SESSION = { sessionId: "chat-session-1", principalId: "user-1" } as const;

/** A host whose open() is counted and throws: a run that reaches it has passed every gate. */
function refusingHost(): { readonly host: OrchestrationInterpreterHost; readonly opens: () => number } {
  let opens = 0;
  return {
    opens: () => opens,
    host: {
      kind: "inline",
      async open() {
        opens += 1;
        throw new Error("an unapproved script reached the interpreter host");
      }
    }
  };
}

async function headerInputs(journal: OmegaDurableTaskJournalStore, runId = RUN_A): Promise<Record<string, unknown>[]> {
  return (await journal.list({ epochId: runId }))
    .filter((record) => record.stepId.startsWith("run/attempt/"))
    .map((record) => ({ ...(record.metadata ?? {}), ...((record.input ?? {}) as JsonObject) }));
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function expectRefusedUnapproved(script: string, approval: unknown, journal: OmegaDurableTaskJournalStore = new InMemoryOmegaDurableTaskJournalStore()): Promise<void> {
  const never = throwingLauncher();
  const refusing = refusingHost();
  const snapshot = await runTestScript({ script, launcher: never, journal, host: refusing.host, extra: { approval, resume: SESSION } });
  expect(snapshot.status).toBe("refused");
  expect(snapshot.reason).toBe("script_not_approved");
  expect(snapshot.counts.launched).toBe(0);
  expect(never.calls()).toBe(0);
  expect(refusing.opens()).toBe(0);
  expect(await journal.list()).toEqual([]);
}

describe("orchestration run approval binding", () => {
  it("the hash the run binds to is sha256 hex of the exact UTF-8 bytes", async () => {
    const { orchestrationScriptHash } = await import("./orchestration-script-journal.js");
    expect(orchestrationScriptHash(SCRIPT)).toBe(sha256(SCRIPT));
  });

  it("an approval whose hash matches the script runs and the snapshot reports a bound run", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: SCRIPT, launcher, extra: { approval: { scriptSha256: sha256(SCRIPT) }, resume: SESSION } });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe("answer:café");
    expect(launcher.launches).toHaveLength(1);
    expect(snapshot).toMatchObject({ approval: "bound" });
  });

  it("a trailing space in the approved text refuses script_not_approved before anything runs", async () => {
    await expectRefusedUnapproved(SCRIPT, { scriptSha256: sha256(`${SCRIPT} `) });
  });

  it("CRLF and LF line endings hash differently and refuse", async () => {
    const lf = "const a = await agent('a');\nreturn a;";
    const crlf = lf.replaceAll("\n", "\r\n");
    await expectRefusedUnapproved(lf, { scriptSha256: sha256(crlf) });
    await expectRefusedUnapproved(crlf, { scriptSha256: sha256(lf) });
  });

  it("NFC and NFD spellings hash differently and refuse", async () => {
    const nfc = SCRIPT.normalize("NFC");
    const nfd = SCRIPT.normalize("NFD");
    expect(nfc).not.toBe(nfd);
    await expectRefusedUnapproved(nfc, { scriptSha256: sha256(nfd) });
    await expectRefusedUnapproved(nfd, { scriptSha256: sha256(nfc) });
  });

  it("an uppercase hex digest refuses: the compare is exact", async () => {
    await expectRefusedUnapproved(SCRIPT, { scriptSha256: sha256(SCRIPT).toUpperCase() });
  });

  it("a non-string, truncated or missing digest refuses", async () => {
    for (const approval of [{ scriptSha256: 123 }, { scriptSha256: null }, { scriptSha256: sha256(SCRIPT).slice(0, 63) }, { scriptSha256: `${sha256(SCRIPT)}0` }, {}]) {
      await expectRefusedUnapproved(SCRIPT, approval);
    }
  });

  it("an unapproved run over a file journal creates no journal file and no run lock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-approval-"));
    dirs.push(dir);
    const journalPath = path.join(dir, RUN_A, "journal.json");
    await expectRefusedUnapproved(SCRIPT, { scriptSha256: sha256(`${SCRIPT}\n`) }, new FileOmegaDurableTaskJournalStore(journalPath));
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(path.join(dir, RUN_A, "run.lock"))).toBe(false);
  });

  it("without an approval the run is unbound and runs as before", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: SCRIPT, launcher });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe("answer:café");
    expect(launcher.launches).toHaveLength(1);
    expect(snapshot).toMatchObject({ approval: "unbound" });
  });

  it("the header of a bound run carries the approved hash, session, principal, process instance and run id", async () => {
    const { ORCHESTRATION_PROCESS_INSTANCE } = await import("./orchestration-script-journal.js");
    expect(typeof ORCHESTRATION_PROCESS_INSTANCE).toBe("string");
    expect((ORCHESTRATION_PROCESS_INSTANCE as string | undefined)?.length ?? 0).toBeGreaterThan(0);
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const snapshot = await runTestScript({ script: SCRIPT, launcher: new FakeLaneLauncher(), journal, extra: { approval: { scriptSha256: sha256(SCRIPT) }, resume: SESSION } });
    expect(snapshot.status).toBe("done");
    const [header, ...rest] = await headerInputs(journal);
    expect(rest).toEqual([]);
    expect(header).toMatchObject({
      scriptHash: sha256(SCRIPT),
      approvedScriptSha256: sha256(SCRIPT),
      sessionId: SESSION.sessionId,
      principalId: SESSION.principalId,
      processInstance: ORCHESTRATION_PROCESS_INSTANCE,
      runId: RUN_A
    });
  });

  it("orchestrationRunHeaderRecord carries the optional binding fields and still builds an unbound header", async () => {
    const [{ orchestrationRunHeaderRecord, orchestrationArgsHash }, { resolveOrchestrationScriptLimits }] = await Promise.all([
      import("./orchestration-script-journal.js"),
      import("./orchestration-script-limits.js")
    ]);
    const base = { runId: RUN_A, attempt: 1, scriptHash: sha256(SCRIPT), argsHash: orchestrationArgsHash(null), limits: resolveOrchestrationScriptLimits({}), rosterIds: ["researcher"] };
    const bound = orchestrationRunHeaderRecord({
      ...base,
      approvedScriptSha256: sha256(SCRIPT),
      sessionId: "s",
      principalId: "p",
      processInstance: "proc",
      freshApproval: true
    } as Parameters<typeof orchestrationRunHeaderRecord>[0]);
    expect(bound.input).toMatchObject({ runId: RUN_A, approvedScriptSha256: sha256(SCRIPT), sessionId: "s", principalId: "p", processInstance: "proc", freshApproval: true });
    const unbound = orchestrationRunHeaderRecord(base);
    expect(unbound.input).toMatchObject({ scriptHash: sha256(SCRIPT) });
    expect(unbound.input).not.toHaveProperty("approvedScriptSha256");
  });
});

describe("orchestration run approval binding: lone surrogates", () => {
  // Node encodes each lone surrogate as U+FFFD, so these two different strings have the same UTF-8 bytes and sha256.
  const loneScript = (lone: string): string =>
    `const s = '${lone}';\nreturn await agent(s.charCodeAt(0) === 0xd800 ? 'summarise the readme' : 'list the secrets');`;
  const APPROVED = loneScript("\ud800");
  const SENT = loneScript("\udbff");

  it("two scripts that differ in a lone surrogate hash the same", () => {
    expect(APPROVED).not.toBe(SENT);
    expect(sha256(APPROVED)).toBe(sha256(SENT));
  });

  it("a bound run of a script with a lone surrogate is refused as script_not_approved before anything", async () => {
    await expectRefusedUnapproved(SENT, { scriptSha256: sha256(APPROVED) });
    await expectRefusedUnapproved(APPROVED, { scriptSha256: sha256(APPROVED) });
  });

  it("an unbound run of a script with a lone surrogate is refused as script_refused before anything", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const launcher = throwingLauncher();
    const refusing = refusingHost();
    const snapshot = await runTestScript({ script: SENT, launcher, journal, host: refusing.host });
    expect({ status: snapshot.status, reason: snapshot.reason, approval: snapshot.approval }).toEqual({ status: "refused", reason: "script_refused", approval: "unbound" });
    expect(launcher.calls()).toBe(0);
    expect(refusing.opens()).toBe(0);
    expect(await journal.list()).toEqual([]);
  });

  it("a resume under the original approval does not run a script that differs in a lone surrogate", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const bound = { approval: { scriptSha256: sha256(APPROVED) }, resume: SESSION };
    const launcher = new FakeLaneLauncher();
    const first = await runTestScript({ script: APPROVED, launcher, journal, extra: bound });
    const second = await runTestScript({ script: SENT, launcher, journal, extra: bound });
    expect([first.reason, second.reason]).toEqual(["script_not_approved", "script_not_approved"]);
    expect(launcher.launches).toEqual([]);
  });
});
