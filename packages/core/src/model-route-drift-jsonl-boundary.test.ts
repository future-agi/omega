import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sendModelRoutePolicyDriftAlertDelivery } from "./model-route-drift-alert-send.js";
import type { ModelRoutePolicyDriftAlertDelivery } from "./model-route-drift-worker.js";

function delivery(file: string, outbox: boolean): ModelRoutePolicyDriftAlertDelivery {
  return {
    id: "boundary-delivery", sinkId: "fixture-sink", sinkKind: outbox ? "ticket" : "file",
    ...(outbox ? { metadata: { outboxPath: file } } : { target: file }),
    alertId: "fixture-alert", severity: "critical", status: "rollback_recommended",
    policyRecordId: "fixture-record", policyId: "fixture-policy", routerId: "fixture-router",
    title: "Boundary fixture", message: "Synthetic alert", dedupeKey: "fixture-dedupe", cadence: "manual",
    createdAt: "2026-01-01T00:00:00.000Z"
  };
}
function standalone(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && "id" in value && value.id === "boundary-delivery";
  } catch { return false; }
}
const noHttp = async (): Promise<never> => { throw new Error("Boundary fixtures must not use HTTP."); };

describe("model route drift append boundary", () => {
  for (const outbox of [false, true]) {
    for (const shape of ["torn", "complete-unterminated", "clean", "empty"]) {
      it(`M01 ${outbox ? "outbox" : "file"} ${shape} delivery has its own line`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-model-alert-"));
        const file = join(dir, "alerts.jsonl");
        const prefix = shape === "torn" ? '{"interrupted":' : shape === "complete-unterminated" ? '{"prior":true}' : shape === "clean" ? '{"prior":true}\n' : "";
        try {
          await writeFile(file, prefix);
          const input = delivery(file, outbox);
          const result = await sendModelRoutePolicyDriftAlertDelivery(input, { httpPost: noHttp });
          expect(result.status === "sent", "the file transport acknowledges only after append completion").toBe(true);
          const bytes = await readFile(file, "utf8");
          const separator = prefix !== "" && !prefix.endsWith("\n") ? "\n" : "";
          expect(bytes === prefix + separator + JSON.stringify(input) + "\n", "clean bytes match the original delivery serialization exactly").toBe(true);
          expect(standalone(bytes.split("\n").slice(-2)[0] ?? ""), "a fresh read finds the acknowledged delivery on an independent line").toBe(true);
        } finally { await rm(dir, { recursive: true, force: true }); }
      });
    }
    it(`M02 ${outbox ? "outbox" : "file"} write failure still rejects instead of reporting sent`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-model-alert-failure-"));
      const file = join(dir, "alerts.jsonl");
      try {
        await mkdir(file);
        const rejected = await sendModelRoutePolicyDriftAlertDelivery(delivery(file, outbox), { httpPost: noHttp }).then(() => false, () => true);
        expect(rejected, "the original file append error propagates").toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
});
