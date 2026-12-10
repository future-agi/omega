// The kit CLI on a room provider's kit with no audio source: it exits 1 before it serves anything and its
// text output names the missing source; with the microphone the same kit passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./kit-cli-no-audio.ts";
import { served } from "./room-kit.ts";

async function run(exportName: string) {
  Object.assign(served, { frames: 0, stats: 0, interrupts: 0 });
  let out = "";
  const code = await main(exportName, { write(chunk: string) { out += chunk; } });
  return { code, lines: out.trimEnd().split("\n") };
}

test("camera only: exit 1, the failed gate, the missing audio source, the stop, and nothing served", async () => {
  const { code, lines } = await run("cameraOnly");
  assert.equal(code, 1);
  assert.deepEqual(lines, [
    "Realtime provider kit: failed",
    "Adapter: desk-room",
    "Provider: example-rooms",
    "Ready: no",
    "Failed: media_sources: Audio media source count 0 is below required count 1 (1 media source(s) of any kind). Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.",
    "Missing media source 1 of 1: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track.",
    "Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.",
    "Not verified: capability_probe:audio, capability_probe:data, capability_probe:interruptionSignals, protocol_probe:data-channel",
    "exit code 1; served: audio frames 0, stats samples 0, interrupts 0"
  ]);
});

test("with the microphone the same kit passes, exits 0, and every step ran (control)", async () => {
  const { code, lines } = await run("withMicrophone");
  assert.equal(code, 0);
  assert.deepEqual(lines, [
    "Realtime provider kit: passed",
    "Adapter: desk-room",
    "Provider: example-rooms",
    "Ready: yes",
    "exit code 0; served: audio frames 1, stats samples 1, interrupts 1"
  ]);
});
