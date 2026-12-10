import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { INPUT_SESSION_READER, InputSession, spawnInputSession } from "./input-session.js";

/** Runs the real in-desktop reader on this host with a stub `xdotool` that records its argv, one NUL-ended argument at a time. */
const HAS_PERL = spawnSync("perl", ["-e", "1"]).status === 0;
const dir = mkdtempSync(join(tmpdir(), "omega-input-reader-"));
const log = join(dir, "argv.log");
const stub = join(dir, "xdotool");
writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> ${log}; done\nprintf '\\n--\\n' >> ${log}\nif [ "$1" = fail ]; then echo "stub failure" >&2; exit 3; fi\n`);
chmodSync(stub, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The reader runs the image's absolute xdotool; the tests point that one path at the recording stub. */
const READER = INPUT_SESSION_READER.replace("/usr/bin/xdotool", stub);
const open = () => new InputSession(["env", `PATH=${dir}:${process.env.PATH ?? ""}`, "perl", "-e", READER], spawnInputSession);

describe.skipIf(!HAS_PERL)("the in-desktop input reader", () => {
  it("hands xdotool text with shell metacharacters, newlines and quotes verbatim", async () => {
    const session = open();
    const texts = ["a'b\"c", "$(touch /tmp/pwned) `id` ; | & > x", "line1\nline2\n", "-- --delay 0", "", "trailing space ", "ünï ✓"];
    try {
      for (const text of texts) {
        const result = await session.run(["type", "--delay", "12", "--", text], 10_000);
        expect(result).toMatchObject({ code: 0, timedOut: false });
      }
    } finally {
      session.close();
    }
    const runs = readFileSync(log, "utf8").split("\n--\n").filter((chunk) => chunk.length > 0).map((chunk) => chunk.split("\0").slice(0, -1));
    expect(runs).toEqual(texts.map((text) => ["type", "--delay", "12", "--", text]));
  });

  it("reports an exit status and stderr per command, then keeps working", async () => {
    const session = open();
    try {
      expect(await session.run(["fail"], 10_000)).toMatchObject({ code: 3, stderr: expect.stringContaining("stub failure") });
      expect(await session.run(["ok"], 10_000)).toMatchObject({ code: 0 });
    } finally {
      session.close();
    }
  });

  it("runs only xdotool, and refuses a line that is not a request", async () => {
    const result = spawnSync("perl", ["-e", READER], {
      input: `1 =${Buffer.from("x").toString("hex")}; touch ${dir}/shell\n2 plain words\n3\n`,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      encoding: "utf8"
    });
    const acks = result.stdout.split("\n").filter((line) => line.startsWith("A "));
    expect(acks.map((line) => line.split(" ")[2])).toEqual(["125", "125", "125"]);
    expect(() => readFileSync(join(dir, "shell"))).toThrow();
  });

  it("runs only newline-terminated lines: a request cut before its newline is not executed", () => {
    const hex = (text: string) => `=${Buffer.from(text).toString("hex")}`;
    const before = existsSync(log) ? readFileSync(log, "utf8") : "";
    const result = spawnSync("perl", ["-e", READER], { input: `1 ${hex("type")} ${hex("--")} ${hex("hel")}`, encoding: "utf8" });
    expect(result.stdout).toBe("READY\n");
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(before);
  });

  it("names the image's absolute xdotool as the only program it runs", () => {
    expect(INPUT_SESSION_READER).toContain('exec { "/usr/bin/xdotool" }');
    expect(INPUT_SESSION_READER).not.toMatch(/\bsystem\b|`|\beval\b|\bopen\(\s*[A-Z$]+\s*,\s*"\|/);
  });
});

describe("the session process and the event loop", () => {
  it("keeps the event loop alive only while it starts or runs a command", async () => {
    const refs = () => process.getActiveResourcesInfo().filter((name) => name === "ProcessWrap").length;
    const before = refs();
    const session = new InputSession(["sh", "-c", 'echo READY; while read line; do sleep 0.05; echo "A 1 0 ="; done'], spawnInputSession);
    try {
      expect(refs() - before).toBe(1); // starting
      await session.whenReady();
      expect(refs() - before).toBe(0); // idle
      const running = session.run(["mousemove"], 5_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(refs() - before).toBe(1); // a command in flight
      await expect(running).resolves.toMatchObject({ code: 0 });
      expect(refs() - before).toBe(0);
    } finally {
      session.close();
    }
  });
});
