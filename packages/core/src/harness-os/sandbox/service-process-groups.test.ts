// What has to end with the process, and who else listens for the signal that ends it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { holdUntilProcessEnds } from "./service-process-groups.js";

it("leaves the process to a host whose listener is there for one signal only, and listens again after it", async () => {
  const before = process.listenerCount("SIGHUP");
  let heard = 0,
    ended = 0;
  process.once("SIGHUP", () => {
    heard += 1;
  });
  const release = holdUntilProcessEnds(() => {
    ended += 1;
  });
  process.emit("SIGHUP", "SIGHUP");
  await Promise.resolve();
  expect([heard, ended]).toEqual([1, 0]);
  expect(process.listenerCount("SIGHUP")).toBe(before + 1);
  release();
  expect(process.listenerCount("SIGHUP")).toBe(before);
});

const BUILT = new URL(
  "../../../dist/harness-os/sandbox/service-process-groups.js",
  import.meta.url,
);
/** What a program does about SIGTERM, and what is seen when one comes while something is held. */
const PROGRAMS: Record<string, [listens: string, printed: string, exit: number | null]> = {
  nothing: ["", "ended\n", null],
  "ends by it when it is alone, as signal-exit 3 does": [
    `const emitter = (process.__signal_exit_emitter__ = { count: 1 });
     const listener = () => { if (process.listeners("SIGTERM").length !== emitter.count) return; say("alone"); process.removeListener("SIGTERM", listener); process.kill(process.pid, "SIGTERM"); };
     process.on("SIGTERM", listener);`,
    "ended\nalone\n",
    null,
  ],
  "ends by it when it is alone, as signal-exit 4 does": [
    `const emitter = (globalThis[Symbol.for("signal-exit emitter")] = { count: 1 });
     const listener = () => { if (process.listeners("SIGTERM").length !== emitter.count) return; say("alone"); process.removeListener("SIGTERM", listener); process.kill(process.pid, "SIGTERM"); };
     process.on("SIGTERM", listener);`,
    "ended\nalone\n",
    null,
  ],
  "ends by it when it is alone, and carries the field": [
    `const listener = () => { if (process.listenerCount("SIGTERM") > 1) return; say("alone"); process.removeListener("SIGTERM", listener); process.kill(process.pid, "SIGTERM"); };
     process.on("SIGTERM", Object.assign(listener, { [Symbol.for("omega.signal.ends-when-alone")]: true }));`,
    "ended\nalone\n",
    null,
  ],
  "exits when nobody else listens": [
    `process.once("SIGTERM", () => { say("host"); if (process.listenerCount("SIGTERM") === 0) process.exit(9); });`,
    "host\nended\n",
    9,
  ],
  "goes on": [`process.on("SIGTERM", () => say("host"));`, "host\ngoes on\nended\n", 7],
  "goes on, with signal-exit beside it": [
    `const emitter = (process.__signal_exit_emitter__ = { count: 1 });
     process.on("SIGTERM", () => { if (process.listeners("SIGTERM").length === emitter.count) process.exit(5); });
     process.on("SIGTERM", () => say("host"));`,
    "host\ngoes on\nended\n",
    7,
  ],
};

/** Runs a program that listens like that and gets SIGTERM while something is held whose end takes `endMs`. */
function run(listens: string, endMs = 0, before = ""): [printed: string, exit: number | null] {
  const program = `
        import { spawn } from "node:child_process";
        import { writeSync } from "node:fs";
        import { holdUntilProcessEnds } from ${JSON.stringify(BUILT.href)};
        const say = (text) => writeSync(1, text + "\\n");
        ${listens}
        holdUntilProcessEnds(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${endMs}); say("ended"); });
        ${before}
        setTimeout(() => { say("goes on"); process.exit(7); }, 1_000);
        process.kill(process.pid, "SIGTERM");
      `;
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    encoding: "utf8",
  });
  expect(done.stderr).toBe("");
  return [done.stdout, done.status];
}

describe.skipIf(process.platform === "win32" || !existsSync(BUILT))(
  "a program that gets SIGTERM and",
  () => {
    for (const [name, [listens, printed, exit]] of Object.entries(PROGRAMS))
      it(name, () => {
        expect(run(listens)).toEqual([printed, exit]);
      });

    // The second one comes while the first is being worked on.
    for (const name of ["nothing", "exits when nobody else listens"])
      it(`${name}, and gets it once more`, () => {
        const [listens, printed, exit] = PROGRAMS[name]!;
        const again = `spawn("sh", ["-c", "sleep 0.3; kill -TERM " + process.pid], { stdio: "ignore" });`;
        expect(run(listens, 900, again)).toEqual([printed, exit]);
      });
  },
);
