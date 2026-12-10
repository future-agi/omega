import { describe, expect, it } from "vitest";
import {
  DEFAULT_MOTION_LEVEL,
  isMotionLevel,
  MOTION_LEVELS,
  motionEnabled,
  motionIntervalMs,
  OFF_ESSENTIAL_FACTOR,
  REDUCED_MOTION_FACTOR,
  resolveMotionLevel,
  subscribeMotion,
  type MotionScheduler,
} from "./motion.js";

/** A deterministic scheduler that records every armed interval + counts disposals (no wall clock). */
function fakeScheduler() {
  const armed: { readonly ms: number; readonly handler: () => void }[] = [];
  let cleared = 0;
  const scheduler: MotionScheduler = {
    setInterval: (handler, ms) => {
      armed.push({ ms, handler });
      return armed.length - 1;
    },
    clearInterval: () => {
      cleared += 1;
    },
  };
  return { scheduler, armed, clearedCount: () => cleared };
}

describe("motion levels (W2-12)", () => {
  it("exposes exactly full · reduced · off, defaulting to full", () => {
    expect(MOTION_LEVELS).toEqual(["full", "reduced", "off"]);
    expect(DEFAULT_MOTION_LEVEL).toBe("full");
  });

  it("isMotionLevel recognizes only the known levels (case-sensitive)", () => {
    expect(isMotionLevel("full")).toBe(true);
    expect(isMotionLevel("reduced")).toBe(true);
    expect(isMotionLevel("off")).toBe(true);
    expect(isMotionLevel("Full")).toBe(false);
    expect(isMotionLevel("none")).toBe(false);
    expect(isMotionLevel(3)).toBe(false);
    expect(isMotionLevel(undefined)).toBe(false);
  });

  it("resolveMotionLevel normalizes case and falls back to the default on garbage", () => {
    expect(resolveMotionLevel("REDUCED")).toBe("reduced");
    expect(resolveMotionLevel("off")).toBe("off");
    expect(resolveMotionLevel("sparkle")).toBe("full");
    expect(resolveMotionLevel(undefined)).toBe("full");
    expect(resolveMotionLevel(42)).toBe("full");
  });

  it("motionEnabled is true unless off", () => {
    expect(motionEnabled("full")).toBe(true);
    expect(motionEnabled("reduced")).toBe(true);
    expect(motionEnabled("off")).toBe(false);
  });
});

describe("motionIntervalMs (level → cadence mapping)", () => {
  it("full keeps the base cadence", () => {
    expect(motionIntervalMs("full", 90)).toBe(90);
    expect(motionIntervalMs("full", 80)).toBe(80);
    expect(motionIntervalMs("full", 1000)).toBe(1000);
  });

  it("reduced stretches the base cadence by REDUCED_MOTION_FACTOR", () => {
    expect(motionIntervalMs("reduced", 90)).toBe(90 * REDUCED_MOTION_FACTOR);
    expect(motionIntervalMs("reduced", 1000)).toBe(3000);
  });

  it("off yields NO motion (undefined interval) at every cadence", () => {
    expect(motionIntervalMs("off", 90)).toBeUndefined();
    expect(motionIntervalMs("off", 1000)).toBeUndefined();
  });

  it("a non-positive / non-finite base never arms a timer", () => {
    expect(motionIntervalMs("full", 0)).toBeUndefined();
    expect(motionIntervalMs("full", -5)).toBeUndefined();
    expect(motionIntervalMs("reduced", Number.NaN)).toBeUndefined();
  });
});

describe("subscribeMotion (the single animation-timer owner)", () => {
  it("full arms one timer at the base cadence and disposes it exactly once", () => {
    const f = fakeScheduler();
    let ticks = 0;
    const dispose = subscribeMotion({ level: "full", baseMs: 90, onTick: () => (ticks += 1) }, f.scheduler);
    expect(f.armed).toHaveLength(1);
    expect(f.armed[0]!.ms).toBe(90);
    f.armed[0]!.handler();
    expect(ticks).toBe(1);
    dispose();
    expect(f.clearedCount()).toBe(1);
  });

  it("reduced arms at the stretched cadence", () => {
    const f = fakeScheduler();
    subscribeMotion({ level: "reduced", baseMs: 90, onTick: () => {} }, f.scheduler);
    expect(f.armed[0]!.ms).toBe(270);
  });

  it("off never arms a timer — the caller stays static — and dispose is a harmless no-op", () => {
    const f = fakeScheduler();
    const dispose = subscribeMotion({ level: "off", baseMs: 90, onTick: () => {} }, f.scheduler);
    expect(f.armed).toHaveLength(0);
    dispose();
    expect(f.clearedCount()).toBe(0);
  });

  it("active:false suppresses the timer even at full", () => {
    const f = fakeScheduler();
    subscribeMotion({ level: "full", baseMs: 80, active: false, onTick: () => {} }, f.scheduler);
    expect(f.armed).toHaveLength(0);
  });
});

describe("essential clocks (information, not decoration)", () => {
  it("still tick at `off`, at a calmer cadence; decoration stays stopped", () => {
    expect(motionIntervalMs("off", 1000, true)).toBe(1000 * OFF_ESSENTIAL_FACTOR);
    expect(motionIntervalMs("off", 1000)).toBeUndefined();
    expect(motionIntervalMs("full", 1000, true)).toBe(1000);
    expect(motionIntervalMs("reduced", 1000, true)).toBe(1000 * REDUCED_MOTION_FACTOR);
  });
});
