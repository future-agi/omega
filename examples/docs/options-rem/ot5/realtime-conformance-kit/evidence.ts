// The kit's `releaseEvidence` and `proofReceipt` options: the labels on the two records a release
// gate reads. Neither changes a gate; both change what the records say.
import { runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export async function main() {
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  const run = {
    provider: provider.adapter,
    stats: false,
    interrupt: false,
    checkedAt: "2026-09-25T09:00:00.000Z"
  } as const;

  const byDefault = await runOmegaRealtimeProviderConformanceKit(run); // (1)
  const labelled = await runOmegaRealtimeProviderConformanceKit({
    ...run,
    releaseEvidence: {
      id: "desk-room-kit-2026-09-25", // (2)
      uri: "s3://release-evidence/desk-room/kit.json",
      fingerprint: "sha256:9f2c41", // (3)
      metadata: { build: "1482" } // (4)
    },
    proofReceipt: {
      surface: "desk-room-release", // (5)
      generatedAt: "2026-09-25T09:05:00.000Z",
      metadata: { build: "1482" },
      evidenceRefs: { ci: ["runs/1482", "runs/1482"], logs: ["logs/kit.txt", " "] } // (6)
    }
  });

  for (const [label, result] of Object.entries({ byDefault, labelled })) {
    const { releaseEvidence: evidence, proofReceipt: receipt } = result;
    console.log(`${label}:`);
    console.log(`  evidence ${evidence.id}, fingerprint ${/^[0-9a-f]{64}$/.test(evidence.fingerprint ?? "") ? "a sha256 of the report" : evidence.fingerprint}`);
    const build = evidence.metadata?.build ?? "none";
    console.log(`  evidence uri ${evidence.uri ?? "none"}, build ${build}`);
    console.log(`  receipt ${receipt.surface} at ${receipt.generatedAt}`);
    console.log(`  receipt refs ${JSON.stringify(receipt.evidenceRefs ?? {})}`);
  }
  return { byDefault, labelled };
}

if (process.argv[1] === import.meta.filename) await main();
