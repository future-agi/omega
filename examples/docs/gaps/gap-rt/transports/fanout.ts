// Transports: one stream of media frames, read by two consumers at once. A recorder keeps every
// frame while a level meter reads the same frames, and each consumer reads at its own pace.
import { createRealtimeMediaFrameFanout, type RealtimeRoomMediaFrame } from "@omega/core";

async function* microphone(): AsyncGenerator<RealtimeRoomMediaFrame> {
  for (let sequence = 1; sequence <= 6; sequence += 1) {
    const level = sequence <= 4 ? 0.8 : 0.05;
    const data = new Uint8Array(320).fill(level * 100);
    yield { kind: "audio", data, sequence, final: sequence === 6 };
  }
}

export async function main() {
  const fanout = createRealtimeMediaFrameFanout({
    frames: microphone(), // (1)
    branchCount: 2,
    maxBufferedFramesPerBranch: 8 // (2)
  });
  const [toRecorder, toMeter] = fanout.branches;

  const record = async () => {
    let bytes = 0;
    for await (const frame of toRecorder!) bytes += (frame.data as Uint8Array).byteLength;
    return bytes;
  };
  const meter = async () => {
    const levels: number[] = [];
    for await (const frame of toMeter!) levels.push((frame.data as Uint8Array)[0]! / 100);
    return levels;
  };
  const [recorded, levels] = await Promise.all([record(), meter()]); // (3)
  console.log(`recorder kept ${recorded} bytes`);
  console.log(`meter read levels ${levels.join(", ")}`);
  return { recorded, levels };
}

if (process.argv[1] === import.meta.filename) await main();
