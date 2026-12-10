import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";

const stopped = { at: "2026-11-27T00:00:00.000Z", by: "operator", cancelInFlight: true };
const instance = "e553a503-45f1-4626-99a1-717b40275f23";
const receiptId = "59ec7e14-699c-4f62-ba88-7088134c1dd8";
const otherId = "723fe47c-667c-4ac8-bbc7-86b02f949f9a";

async function withSnapshot(writeId: string | undefined, pendingId: string | undefined, check: (open: () => StudioDeploymentStop) => Promise<void> | void) {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "stop-r7-parse-"));
  try {
    const location = join(dir, "studio.sqlite"), clock = () => new Date(stopped.at);
    const receipts = await StudioReceiptLog.open(":memory:", clock);
    try {
      await writeFile(`${location}.deployment-stop.json`, JSON.stringify({
        stopped,
        ...(writeId === undefined ? {} : { stopIdentity: { instance, writeId } }),
        ...(pendingId === undefined ? {} : { stopReceipt: { id: pendingId, by: stopped.by, detail: {} } }),
      }));
      await check(() => StudioDeploymentStop.open(location, receipts, clock));
    } finally { await receipts.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("persisted stop identity and receipt", () => {
  it.each([
    ["a composite write ID with a different receipt prefix", `${otherId}:${instance}`, receiptId],
    ["a composite write ID used as its own receipt ID", `${otherId}:${instance}`, `${otherId}:${instance}`],
    ["a standalone write ID with a different receipt ID", otherId, receiptId],
  ])("refuses %s", async (_shape, writeId, pendingId) => {
    await withSnapshot(writeId, pendingId, open => {
      expect(open).toThrow("Invalid persisted deployment stop state");
    });
  });

  it.each([
    ["fresh stop", receiptId, receiptId],
    ["escalation with a pending receipt", `${receiptId}:${instance}`, receiptId],
    ["republication with a legacy receipt ID", `legacy:stop:${instance}`, "legacy:stop"],
    ["republication without a pending receipt", instance, undefined],
    ["fresh stop after receipt settlement", receiptId, undefined],
    ["escalation after receipt settlement", `${receiptId}:${instance}`, undefined],
    ["legacy stop without an identity", undefined, receiptId],
  ])("restores the %s", async (_shape, writeId, pendingId) => {
    await withSnapshot(writeId, pendingId, async open => {
      const stop = open();
      try { expect(stop.state()).toEqual({ stopped }); }
      finally { await stop.close(); }
    });
  });
});
