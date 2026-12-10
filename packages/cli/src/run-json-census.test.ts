// `omega run` reads its flags only before a bare `--` (run-spec-file.ts runFlagArgs); after it, everything is the prompt.
// The JSON census (cli-main.ts promisesJsonOutput) must read run the same way, or `run --durable -- --json` is routed as
// JSON while runSpec prints text (independent lens #15064 P2-1).
import { describe, expect, it } from "vitest";
import { promisesJsonOutput } from "./cli-main.js";
import { runFlagArgs } from "./run-spec-file.js";

describe("omega run's flags stop at a bare --", () => {
  it("runFlagArgs keeps only what comes before the first bare --", () => {
    expect(runFlagArgs(["--spec", "s", "--json"])).toEqual(["--spec", "s", "--json"]);
    expect(runFlagArgs(["--spec", "s", "--", "--json", "--durable"])).toEqual(["--spec", "s"]);
    expect(runFlagArgs(["--", "--durable"])).toEqual([]);
    expect(runFlagArgs(["--spec", "s", "--"])).toEqual(["--spec", "s"]);
    expect(runFlagArgs([])).toEqual([]);
  });

  it("the JSON census reads run's --json and --durable only before a bare --", () => {
    expect(promisesJsonOutput(["run", "--spec", "s", "--durable", "--json"])).toBe(true);
    expect(promisesJsonOutput(["run", "--spec", "s", "--durable", "--", "--json"])).toBe(false);
    expect(promisesJsonOutput(["run", "--spec", "s", "--json", "--", "--durable"])).toBe(false);
    expect(promisesJsonOutput(["run", "--spec", "s", "--", "--durable", "--json"])).toBe(false);
  });
});
