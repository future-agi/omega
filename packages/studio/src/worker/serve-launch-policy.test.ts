// Serve filters only the worker's NODE_OPTIONS. Dev and explicit worker flags stay refuse-first.
import { describe, expect, it } from "vitest";
import {
  STARTUP_FLAG_TABLE, StudioLaunchRefusal, canonicalStartupToken, filterServeNodeOptions,
  rebuildNodeOptions, resolutionNeutralStartupToken, validateCliStartup, validateStartup
} from "./launch-policy.js";

const filter = (value: string | undefined) => filterServeNodeOptions(value, "fork", "effective.NODE_OPTIONS");

describe("omega serve worker startup filtering", () => {
  it("keeps every NODE_OPTIONS-admissible table row, canonicalized, without granting raw inspector authority", () => {
    for (const [name, flag] of Object.entries(STARTUP_FLAG_TABLE)) {
      const tokens = flag.kind === "numeric" ? [`${name}=1`, `${name}=${flag.max}`] :
        flag.kind === "boolean" ? [name] : flag.kind === "studio-inspect" ? [`${name}=127.0.0.1:0`] :
          flag.values.map((value) => `${name}=${value}`);
      for (const token of tokens) {
        const result = filter(token);
        if (flag.nodeOptions && flag.kind !== "studio-inspect") {
          expect(result.permitted.map(canonicalStartupToken), token).toEqual([token]);
          expect(result.droppedFlags).toEqual([]);
          expect(resolutionNeutralStartupToken(rebuildNodeOptions(result.permitted)!, true)).toBe(true);
        } else {
          expect(result.permitted, token).toEqual([]);
          expect(result.droppedFlags, token).toEqual([name]);
        }
      }
    }
  });

  it("drops preloads and unknown flags with operands, reports names once, and preserves allowed flags", () => {
    const raw = '--import="file:///private/apm%20agent.mjs" --require "/private/second agent.cjs" ' +
      '-r/private/attached.cjs --import file:///private/again.mjs --experimental-loader=file:///private/loader.mjs ' +
      '--not-supported=private-value --inspect=0.0.0.0:9229 --max_old_space_size=256 --trace-warnings';
    const result = filter(raw);
    expect(result.permitted.map(canonicalStartupToken)).toEqual(["--max-old-space-size=256", "--trace-warnings"]);
    expect(result.droppedFlags).toEqual(["--import", "--require", "-r", "--experimental-loader", "--not-supported", "--inspect"]);
    expect(JSON.stringify(result.droppedFlags)).not.toMatch(/private|agent|loader\.mjs|9229|256/);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.permitted)).toBe(true);
    expect(Object.isFrozen(result.droppedFlags)).toBe(true);
  });

  it("handles split permitted operands using the same classifier and deduplicates canonical tokens", () => {
    const result = filter('--max_old_space_size 256 --max-old-space-size=256 --dns-result-order ipv4first --no-warnings --no-warnings');
    expect(result.permitted.map(canonicalStartupToken)).toEqual([
      "--max-old-space-size=256", "--dns-result-order=ipv4first", "--no-warnings"
    ]);
    expect(result.droppedFlags).toEqual([]);
  });

  it("keeps last-wins semantics when an earlier token is repeated after a different value", () => {
    const result = filter("--max-old-space-size=256 --max-old-space-size=512 --max-old-space-size=256");
    expect(result.permitted.map(canonicalStartupToken)).toEqual(["--max-old-space-size=512", "--max-old-space-size=256"]);
    expect(result.droppedFlags).toEqual([]);
  });

  it.each([
    ["--max-old-space-size=0", "--max-old-space-size"],
    ["--max-old-space-size=1048577", "--max-old-space-size"],
    ["--max-semi-space-size=1025", "--max-semi-space-size"],
    ["--max-http-header-size=01", "--max-http-header-size"],
    ["--unhandled-rejections=private-value", "--unhandled-rejections"],
    ["--dns-result-order=random", "--dns-result-order"],
    ["--trace-warnings=private-value", "--trace-warnings"],
    ["--stack-size=984", "--stack-size"],
    ["--import/private/path", "(unsupported-option)"],
    ["-r/private/path", "-r"]
  ])("never forwards an unadmitted token or logs its operand: %s", (raw, name) => {
    const result = filter(`${raw} --enable-source-maps`);
    expect(rebuildNodeOptions(result.permitted)).toBe("--enable-source-maps");
    expect(result.droppedFlags).toEqual([name]);
  });

  it.each(['--import="unterminated', '--import "dangling\\', '--no-warnings\t--trace-warnings', '--no-warnings\u0000', "--", "orphan-operand"])(
    "still refuses ambiguous input without disclosing it: %s", (raw) => {
      expect(() => filter(raw)).toThrow(StudioLaunchRefusal);
      expect(() => filter(raw)).toThrow(expect.objectContaining({ code: "STARTUP_INPUT_AMBIGUOUS" }));
    }
  );

  it("empty input means no worker NODE_OPTIONS and no dropped-flags line", () => {
    for (const raw of [undefined, "", "   "]) {
      const result = filter(raw);
      expect(rebuildNodeOptions(result.permitted)).toBeUndefined();
      expect(result.droppedFlags).toEqual([]);
    }
  });

  it("dev CLI and the default worker validator still refuse every preload, even with a clean effective override", () => {
    for (const raw of ["--import=file:///private/probe.mjs", "--require /private/probe.cjs", "-r/private/probe.cjs"]) {
      expect(() => validateCliStartup([], raw)).toThrow(expect.objectContaining({ code: "STARTUP_PRELOAD_FORBIDDEN" }));
      for (const stage of ["fork", "restart", "env-revision"] as const) {
        expect(() => validateStartup({
          stage, inheritedExecArgv: [], explicitExecArgv: [], inheritedNodeOptions: raw,
          suppliedNodeOptions: undefined, effectiveNodeOptions: "--no-warnings"
        })).toThrow(expect.objectContaining({ code: "STARTUP_PRELOAD_FORBIDDEN", stage }));
        expect(() => validateStartup({
          stage, inheritedExecArgv: [], explicitExecArgv: [raw], inheritedNodeOptions: undefined,
          suppliedNodeOptions: undefined, effectiveNodeOptions: undefined
        })).toThrow(StudioLaunchRefusal);
      }
    }
  });
});
