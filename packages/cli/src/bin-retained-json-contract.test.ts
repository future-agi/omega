import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as cliMain from "./cli-main.js";

// fw107b r32 pre-commit 13 (R32S13-OPS-RETAINED-JSON-WRITER-LOSES-ACTIVE-CONTRACT): under the bin's keep-until-exit lifetime
// the --json standard-output writer stays installed after the command settles, and so does its JSON contract: a later
// text-mode scope cannot rename a protected key in front of it. Its own file: runMainUntilExit keeps process-wide state.
const api = cliMain as unknown as {
  readonly runMainUntilExit: (args: readonly string[]) => Promise<void>;
  readonly withTypedEchoMaskedOnOutput: <T>(args: readonly string[], run: () => Promise<T>) => Promise<T>;
  readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>>;
};

describe("r32 round 13: a retained --json writer keeps its contract", () => {
  it("after a --json command settles under keep-until-exit, a later protected key gives N3 and exit 1, never a renamed key", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-retained-json-"));
    const saved = { home: process.env.OMEGA_HOME, key: process.env.OMEGA_REVIEW_API_KEY };
    process.env.OMEGA_HOME = home;
    process.env.OMEGA_REVIEW_API_KEY = "orchidkey9"; // not a word of any fixed notice: under the physical gate a notice holding a registered value is withheld
    let out = "";
    let err = "";
    const writes = [process.stdout.write, process.stderr.write] as const;
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.runMainUntilExit(["providers", "list", "--json"]).catch(() => undefined);
      process.exitCode = undefined;
      out = "";
      await api.withTypedEchoMaskedOnOutput([], async () => { process.stdout.write('{"orchidkey9":"ok"}\n'); });
      const n3 = api.OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
      expect(out).not.toContain('"[redacted]":');
      expect(out).not.toContain('"orchidkey9"');
      expect(err).toContain(n3);
      expect(process.exitCode).toBe(1);
    } finally {
      process.stdout.write = writes[0];
      process.stderr.write = writes[1];
      if (saved.home === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = saved.home;
      if (saved.key === undefined) delete process.env.OMEGA_REVIEW_API_KEY; else process.env.OMEGA_REVIEW_API_KEY = saved.key;
      process.exitCode = undefined;
      await rm(home, { recursive: true, force: true });
    }
  });
});
