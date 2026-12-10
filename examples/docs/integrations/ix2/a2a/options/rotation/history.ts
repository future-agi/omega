// Rotation history: record each signature check as a snapshot, and keep a history that raises
// alerts when the publisher's key rotation stops being ready or keeps failing.
import {
  createA2AAgentCardTrustProviderRotationHistory,
  createA2AAgentCardTrustProviderRotationSnapshot,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type A2AAgentCardTrustProviderRotationHistoryOptions as HistoryOptions,
  type A2AAgentCardTrustProviderRotationSnapshot as Snapshot,
  type JsonObject
} from "@omega/core";

/** One daily check: the card as it was served that day, and the key set its publisher served. */
export interface Check {
  readonly observedAt: string;
  readonly card: JsonObject;
  readonly jwks: JsonObject;
}

export async function takeSnapshots(checks: readonly Check[]): Promise<Snapshot[]> {
  const snapshots: Snapshot[] = [];
  for (const { observedAt, card, jwks } of checks) {
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      trustProviders: [{ id: "fx-keys", jwks }],
      trustProviderRotationPolicy: { minActiveKeys: 2 } // (1)
    });
    snapshots.push(createA2AAgentCardTrustProviderRotationSnapshot({
      report,
      observedAt, // (2)
      peerId: "fx-desk"
    }));
  }
  return snapshots;
}

export async function main(checks: readonly Check[]) {
  const [monday, tuesday, wednesday] = await takeSnapshots(checks);
  const all = [monday!, tuesday!, wednesday!];
  const cases: [string, Snapshot[], HistoryOptions][] = [
    ["Mon, Tue", [tuesday!, monday!], {}], // (3)
    ["Mon to Wed", all, {}],
    ["threshold 3", all, { persistentFailureThreshold: 3 }], // (4)
    ["last 1 kept", all, { maxSnapshots: 1 }] // (5)
  ];
  for (const [label, snapshots, options] of cases) {
    const history = createA2AAgentCardTrustProviderRotationHistory(snapshots, options);
    const counts = `${history.consecutiveFailureCount} failing, ${history.snapshots.length} kept`;
    console.log(`${label.padEnd(12)} ${history.status}, ${counts}`);
    for (const alert of history.alerts) console.log(`  ${alert.severity.padEnd(9)}${alert.code}`);
  }
  return createA2AAgentCardTrustProviderRotationHistory([monday!, tuesday!]);
}
