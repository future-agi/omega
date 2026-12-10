// The kit CLI on a room provider's kit module that requires no media source: it says so
// in words, with "this module did not set requiredMediaSources" when the module left the option out, and
// --json carries the same words; the kit stops the binding it built, so no listener stays on the tracks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./kit-cli-media-default.ts";

async function run(exportName: string, args: readonly string[] = []) {
  let out = "";
  const code = await main(exportName, { write(chunk: string) { out += chunk; } }, args);
  return { code, out };
}

test("no requiredMediaSources: the camera-only run passes, says no source was required, and leaves no listener", async () => {
  const { code, out } = await run("cameraNoRequirement");
  assert.equal(code, 0);
  assert.deepEqual(out.trimEnd().split("\n"), [
    "Realtime provider kit: passed",
    "Adapter: desk-room",
    "Provider: example-rooms",
    "Ready: yes",
    "media sources: none required; this module did not set requiredMediaSources",
    "exit code 0; listeners left on the caller's tracks: 0"
  ]);
  const payload = JSON.parse((await run("cameraNoRequirement", ["--json"])).out) as Record<string, unknown>;
  assert.equal(payload.mediaSources, "none required; this module did not set requiredMediaSources");
});

test("requiredMediaSources: 0 set by the module: the plain line", async () => {
  const { code, out } = await run("cameraNoMedia");
  assert.equal(code, 0);
  assert.match(out, /^media sources: none required$/m);
  assert.doesNotMatch(out, /did not set/);
  const payload = JSON.parse((await run("cameraNoMedia", ["--json"])).out) as Record<string, unknown>;
  assert.equal(payload.mediaSources, "none required");
});

test("the module that requires the microphone prints no media sources line, and leaves no listener either", async () => {
  const { code, out } = await run("withMicrophone");
  assert.equal(code, 0);
  assert.doesNotMatch(out, /^media sources:/m);
  assert.match(out, /listeners left on the caller's tracks: 0$/m);
});
