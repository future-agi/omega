/**
 * P-POLL B2 close-out (3), sweep run 3 again (value-enumerable, traced, at 706c56c75): the one product read in a gate
 * file it found that no earlier entry closed. `assertOmegaDurableTaskEpochOneTenancy` (durable-task-epoch-tenancy.ts)
 * grouped an epoch's entries by plain tenancy objects, so an entry naming no owner or workspace read
 * `Object.prototype.ownerId` / `.workspaceId`: an epoch whose entries are one tenancy (acme's ada, and acme with no
 * owner) was refused as "mixed" and its replay, recovery plan or compensation never ran. A refusal only (an inherited
 * id adds a value and can never merge two tenancies), and fixed here: the tenancies have no prototype, and the refusal's
 * message reads its groups' own ids.
 *
 * The case runs on a clean prototype first (the control), then under the pollution (value, JSON merge and accessor), and
 * expects the clean outcome. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 */
import { describe, expect, it } from "vitest";
import { withPollution } from "../../../../scripts/lib/pollution-harness.mjs";
import { assertOmegaDurableTaskEpochOneTenancy } from "../durable-task-epoch-tenancy.js";
import type { OmegaDurableTaskJournalRecord } from "../durable-task-journal-store.js";

const CONTROL = "control, clean prototype";
const entry = (stepId: string, tenancy: Record<string, string>): OmegaDurableTaskJournalRecord => ({
  taskId: "nightly", epochId: "e1", stepId, idempotencyKey: `nightly:e1:${stepId}`, stepKind: "activity", status: "completed",
  input: {}, result: {}, metadata: { tenancy }, startedAt: "2026-10-23T00:00:00.000Z", completedAt: "2026-10-23T00:00:01.000Z", attempt: 1
}) as unknown as OmegaDurableTaskJournalRecord;

describe("sweep run 3: one tenancy's epoch is one tenancy whatever Object.prototype holds", () => {
  for (const field of ["ownerId", "workspaceId"] as const) {
    it(`an entry naming no ${field} beside one that names it is not "mixed" under Object.prototype.${field}`, async () => {
      const entries = [entry("a", { orgId: "acme", [field]: "named" }), entry("b", { orgId: "acme" })];
      const check = (): unknown => {
        try {
          return assertOmegaDurableTaskEpochOneTenancy("replay", "nightly", "e1", entries).map((item) => item.stepId);
        } catch (error) {
          return (error as Error).message;
        }
      };
      const clean = check();
      expect(clean, CONTROL).toEqual(["a", "b"]);
      for (const shape of [{ mode: "value" }, { mode: "value", enumerable: true }, { mode: "accessor" }] as const) {
        expect(await withPollution({ ...shape, fields: [field], values: { [field]: "mallory" } }, check), JSON.stringify(shape)).toEqual(clean);
      }
    });
  }
});
