// `omega dev`'s run flags (W5): --max-concurrent-runs and --content-lane parse, refuse bad values and appear in help.
import { describe, expect, it } from "vitest";
import { parseStudioDevArgs, studioDevHelp, studioDevUsage } from "./dev-command.js";

describe("omega dev run flags", () => {
  it("--max-concurrent-runs takes a positive integer; --content-lane takes local or off (default local)", () => {
    expect(parseStudioDevArgs([]).maxConcurrentRuns).toBeUndefined();
    expect(parseStudioDevArgs(["--max-concurrent-runs", "2"]).maxConcurrentRuns).toBe(2);
    expect(parseStudioDevArgs(["--max-concurrent-runs=1"]).maxConcurrentRuns).toBe(1);
    expect(() => parseStudioDevArgs(["--max-concurrent-runs", "0"])).toThrow("--max-concurrent-runs takes a positive integer");
    expect(() => parseStudioDevArgs(["--max-concurrent-runs", "many"])).toThrow("--max-concurrent-runs takes a positive integer");
    expect(parseStudioDevArgs([]).contentLane).toBe("local");
    expect(parseStudioDevArgs(["--content-lane=off"]).contentLane).toBe("off");
    expect(parseStudioDevArgs(["--content-lane", "local"]).contentLane).toBe("local");
    expect(() => parseStudioDevArgs(["--content-lane", "maybe"])).toThrow("--content-lane takes local or off");
    for (const flag of ["--max-concurrent-runs", "--content-lane"]) {
      expect(studioDevUsage()).toContain(flag);
      expect(studioDevHelp()).toContain(flag);
    }
  });

  it("--queued-runs-on-restart takes resume or cancel (default: not set, so Studio resumes) and appears in help", () => {
    expect(parseStudioDevArgs([]).queuedRunsOnRestart).toBeUndefined();
    expect(parseStudioDevArgs(["--queued-runs-on-restart", "cancel"]).queuedRunsOnRestart).toBe("cancel");
    expect(parseStudioDevArgs(["--queued-runs-on-restart=resume"]).queuedRunsOnRestart).toBe("resume");
    expect(() => parseStudioDevArgs(["--queued-runs-on-restart", "later"])).toThrow("--queued-runs-on-restart takes resume or cancel");
    expect(studioDevUsage()).toContain("--queued-runs-on-restart");
    expect(studioDevHelp()).toContain("--queued-runs-on-restart");
  });
});
