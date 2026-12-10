import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { createDissentRegister } from "./harness-os/society/dissent.js";

const roots: string[] = [];
const societyId = "soc-tail";
const nowIso = () => "2026-10-31T00:00:00.000Z";
const torn = '{"type":"dissent.raised","record":{"id":"interrupted"';
const input = (id: string) => ({
  id,
  raisedBy: { id: "reviewer", kind: "worker" as const },
  targetClaim: "The release can proceed",
  grounds: "The rollback check has not completed",
  severity: "veto-request" as const
});

function scratchFile(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-dissent-tail-"));
  roots.push(root);
  return path.join(root, "dissent.jsonl");
}

const open = (filePath: string) => createDissentRegister({ societyId, filePath, nowIso });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("dissent append boundaries", () => {
  it.each([false, true])("keeps an acknowledged raise after a torn tail (reopen=%s)", (reopen) => {
    const filePath = scratchFile();
    const original = open(filePath);
    const seed = original.raise(input("seed"));
    appendFileSync(filePath, torn);
    const before = readFileSync(filePath, "utf8");
    const register = reopen ? open(filePath) : original;
    const writes: string[] = [];
    const accepted = runWithPersistenceSyncIoForTest({
      writeSync(fd, data, offset, length) {
        writes.push(data.subarray(offset, offset + length).toString("utf8"));
        return writeSync(fd, data, offset, length);
      }
    }, () => register.raise(input("accepted")));

    const reloaded = open(filePath);
    // This survival assertion is red on RC1: the accepted raise is glued to the fragment.
    expect(reloaded.get(accepted.id)).toEqual(accepted);
    expect(reloaded.get(seed.id)).toEqual(seed);
    expect(reloaded.openVetoRequests().map((record) => record.id)).toEqual(["seed", "accepted"]);
    const appended = `\n${JSON.stringify({ type: "dissent.raised", record: accepted })}\n`;
    expect(readFileSync(filePath, "utf8")).toBe(before + appended);
    expect(writes).toEqual([appended]);
  });

  it("writes RC1-identical bytes for a new file and a newline-terminated file", () => {
    const filePath = scratchFile();
    const register = open(filePath);
    const seed = register.raise(input("seed"));
    const seedLine = `${JSON.stringify({ type: "dissent.raised", record: seed })}\n`;
    expect(readFileSync(filePath, "utf8")).toBe(seedLine);
    const accepted = register.raise(input("accepted"));
    expect(readFileSync(filePath, "utf8")).toBe(
      seedLine + `${JSON.stringify({ type: "dissent.raised", record: accepted })}\n`
    );
  });

  it("leaves a torn file byte-for-byte unchanged on reload without an append", () => {
    const filePath = scratchFile();
    const seed = open(filePath).raise(input("seed"));
    appendFileSync(filePath, torn);
    const before = readFileSync(filePath);
    const reloaded = open(filePath);
    expect(reloaded.get(seed.id)).toEqual(seed);
    expect(reloaded.listOpen()).toEqual([seed]);
    expect(readFileSync(filePath)).toEqual(before);
  });

  it("preserves a complete final record missing only its newline", () => {
    const filePath = scratchFile();
    const seed = createDissentRegister({ societyId, nowIso }).raise(input("seed"));
    const before = JSON.stringify({ type: "dissent.raised", record: seed });
    writeFileSync(filePath, before);
    const register = open(filePath);
    expect(register.get(seed.id)).toEqual(seed);
    expect(readFileSync(filePath, "utf8")).toBe(before);
    const accepted = register.raise(input("accepted"));
    expect(open(filePath).listOpen()).toEqual([seed, accepted]);
  });
});
