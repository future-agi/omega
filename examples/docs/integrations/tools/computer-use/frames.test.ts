// "Computer use": the live-view example. The snippet reads `desktop` and `show` from the surrounding program, so the test supplies both as globals and imports the example: it asks for 25 fps JPEG frames with a live abort signal and passes each frame's bytes and size to `show`.
import assert from "node:assert/strict";
import { test } from "node:test";

interface FramesOptions {
  readonly signal: AbortSignal;
  readonly fps: number;
  readonly format: string;
}

test("the example reads frames at 25 fps as jpeg and shows each one", async (t) => {
  let received: FramesOptions | undefined;
  const shown: Array<{ bytes: Uint8Array; width: number; height: number }> = [];
  const desktop = {
    frames(options: FramesOptions) {
      received = options;
      return (async function* () {
        yield { format: "jpeg", bytes: new Uint8Array([1, 2, 3]), width: 640, height: 480, capturedAt: 1 };
        yield { format: "jpeg", bytes: new Uint8Array([4, 5]), width: 640, height: 480, capturedAt: 2 };
      })();
    }
  };
  const show = (bytes: Uint8Array, width: number, height: number) => {
    shown.push({ bytes, width, height });
  };
  Object.assign(globalThis, { desktop, show });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "desktop");
    Reflect.deleteProperty(globalThis, "show");
  });
  await import("./frames.ts");
  assert.equal(received?.fps, 25);
  assert.equal(received?.format, "jpeg");
  assert.equal(received?.signal.aborted, false);
  assert.deepEqual(shown, [
    { bytes: new Uint8Array([1, 2, 3]), width: 640, height: 480 },
    { bytes: new Uint8Array([4, 5]), width: 640, height: 480 }
  ]);
});
