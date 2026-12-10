import { resolve } from "node:path";
import {
  readXtermTimelineArtifact,
  reconstructXtermTimelineFrame,
} from "./xterm-timeline.mjs";

const args = process.argv.slice(2);
const file = args[0];
if (file === undefined || args.includes("--help") || args.includes("-h")) {
  console.error("usage: node xterm-timeline-inspect.mjs <timeline.json[.gz]> [--list | --frame n|last]");
  process.exit(2);
}

const timeline = readXtermTimelineArtifact(resolve(file));
if (args.includes("--list")) {
  console.log(JSON.stringify({
    protocol: timeline.protocol,
    ok: timeline.ok,
    frameCount: timeline.frames.length,
    capture: timeline.capture,
    actions: timeline.actions,
    frames: timeline.frames.map((frame) => ({
      index: frame.index,
      rawByteOffset: frame.rawByteOffset,
      actions: frame.triggers.map((trigger) => ({
        sequence: trigger.sequence,
        type: trigger.type,
        step: trigger.step,
        phase: trigger.phase,
      })),
      changedRows: frame.changedRows.length,
      activeBuffer: frame.activeBuffer,
      cursor: frame.cursor,
      viewportSha256: frame.viewportSha256,
    })),
  }, null, 2));
} else {
  const frameArgIndex = args.indexOf("--frame");
  const requested = frameArgIndex >= 0 ? args[frameArgIndex + 1] : "last";
  const frameIndex = requested === undefined || requested === "last"
    ? timeline.frames.length - 1
    : Number(requested);
  const reconstructed = reconstructXtermTimelineFrame(timeline, frameIndex);
  const frame = timeline.frames[frameIndex];
  console.log(JSON.stringify({
    index: frame.index,
    rawByteOffset: frame.rawByteOffset,
    actions: frame.triggers,
    activeBuffer: frame.activeBuffer,
    cursor: frame.cursor,
    viewportSha256: frame.viewportSha256,
  }));
  console.log(reconstructed.viewport.map((row) => row.text).join("\n"));
}
