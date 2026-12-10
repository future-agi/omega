// "Computer use": a live view from desktop.frames. Needs a desktop that streams frames.
import type { ComputerDesktop } from "@omega/computer-use-provider";

declare const desktop: ComputerDesktop;
declare function show(bytes: Uint8Array, width: number, height: number): void;

const stop = new AbortController();
for await (const frame of desktop.frames!({ signal: stop.signal, fps: 25, format: "jpeg" })) {
  show(frame.bytes, frame.width, frame.height);
}
