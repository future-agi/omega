import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditChainAnchorPath,
  authorizeOmegaOperation,
  FileOmegaAuditLogStore,
  type OmegaAccessPolicy,
} from "./index.js";
import { recordAuditChainAnchorWitnessAt } from "./audit-chain-anchor-witness.js";

/**
 * #630 — on Windows, opening a directory for fsync throws EPERM ("EPERM: operation not permitted,
 * open"). The anchor, witness and ledger each fsync their directory after rename, so every record()
 * rejected before the anchor was written and verifyChain() then reported `length_anchor_mismatch`.
 * The test simulates that rule: while platform is win32, any open() of a directory fails with EPERM.
 */

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { statSync } = await import("node:fs");
  return {
    ...actual,
    open: async (file: Parameters<typeof actual.open>[0], ...rest: [string?, number?]) => {
      if (process.platform === "win32" && typeof file === "string") {
        try {
          if (statSync(file).isDirectory()) {
            throw Object.assign(new Error(`EPERM: operation not permitted, open '${file}'`), {
              code: "EPERM",
            });
          }
        } catch (error) {
          if ((error as { code?: string }).code === "EPERM") throw error;
        }
      }
      return actual.open(file, ...rest);
    },
  };
});

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform") ?? {};
const KEY = Buffer.from(`${"c0ffee".repeat(10)}ab`, "hex");
const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny",
};

function allow() {
  return authorizeOmegaOperation(
    { id: "admin-1", roles: ["admin"] },
    { action: "promote", resource: "release" },
    policy,
  );
}

describe("audit writes on win32 — directory fsync is skipped, not fatal", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-audit-win32-"));
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", platformDescriptor);
    await rm(dir, { recursive: true, force: true });
  });

  it("record() resolves, the anchor lands, and verifyChain() is ok", async () => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    const file = path.join(dir, "os-control-audit.json");
    const store = new FileOmegaAuditLogStore(file, KEY);

    await store.record(allow(), { recordedAt: "2026-12-20T00:00:00.000Z" });

    const anchor = auditChainAnchorPath(file);
    expect((await import("node:fs")).existsSync(anchor)).toBe(true);
    expect((await store.verifyChain()).ok).toBe(true);
  });

  it("recordAuditChainAnchorWitnessAt() resolves on win32", async () => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    const witnessPath = path.join(dir, "os-control-audit.json.witness");

    await expect(
      recordAuditChainAnchorWitnessAt(witnessPath, KEY, { length: 1, headEntryId: "entry-1" }),
    ).resolves.toBeDefined();
  });
});
