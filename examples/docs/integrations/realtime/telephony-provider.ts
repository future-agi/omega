// The telephony provider: a room provider for phone calls over SIP, with trunks and one binding
// per call.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";
import { createOmegaTelephonyRealtimeProvider } from "@omega/realtime-telephony-provider";

export function answerCall(room: RealtimeRoomLike, trunkId = "eu-inbound") {
  const phone = createOmegaTelephonyRealtimeProvider({
    id: "phone-desk",
    trunks: [ // (1)
      {
        id: "eu-inbound",
        name: "Amsterdam main line",
        direction: "inbound",
        numbers: ["+31201234567"],
        domain: "sip.example.eu",
        region: "eu",
        credentialIds: ["sip-username", "sip-password"], // (2)
        metadata: { carrier: "example-carrier" }
      },
      { id: "us-outbound", direction: "outbound", numbers: ["+14155550100"], region: "us" }
    ]
  });
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["+31612345678"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  const binding = phone.createCallBinding({ // (3)
    adapter,
    trunkId,
    call: {
      id: "call-555",
      direction: "inbound",
      from: "+31612345678", // (4)
      to: "+31201234567",
      state: "answered", // (5)
      startedAt: "2026-09-25T10:00:00.000Z",
      metadata: { crmCase: "C-9" }
    }
  });
  return { descriptor: phone.roomProvider.adapter.descriptor, binding };
}
