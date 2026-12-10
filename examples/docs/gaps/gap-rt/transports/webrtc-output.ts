// The command behind the WebRTC output block: it runs both ends of the call over two in-memory
// peers (webrtc-fakes.ts) that stand in for RTCPeerConnection. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/transports/webrtc-output.ts
import { createFakePeerPair } from "./webrtc-fakes.ts";
import { main as call } from "./webrtc.ts";

export async function main() {
  return call(createFakePeerPair());
}

if (process.argv[1] === import.meta.filename) await main();
