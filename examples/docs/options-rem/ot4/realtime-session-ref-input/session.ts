// RealtimeSessionRefInput: createRealtimeSessionRef(input) builds a reference to the voice or video
// session something came from, such as the subject of a verifier receipt.
import { createGroundTruthReceipt, createRealtimeSessionRef } from "@omega/core";

export function main() {
  const call = createRealtimeSessionRef({
    id: "call-3",
    provider: "livekit", // (1)
    roomId: "room-12",
    roomName: "Support line",
    jobId: "job-5",
    dispatchId: "dispatch-9",
    status: "active", // (2)
    participantIds: ["caller", " agent ", "caller", ""], // (3)
    processId: "proc-7", // (4)
    startedAt: "2026-09-25T09:00:00.000Z",
    endedAt: "2026-09-25T09:04:00.000Z",
    metadata: { language: "en" }
  });
  const quiet = createRealtimeSessionRef({ id: "call-4", participantIds: [" "], roomName: "" });

  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: "caller-address", realtimeSessionRef: call }, // (5)
    verifier: { id: "crm-check", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "matches-crm", status: "passed", assertions: ["the address matches the CRM"] }]
  });
  return { call, quiet, receipt };
}

if (process.argv[1] === import.meta.filename) console.log(main());
