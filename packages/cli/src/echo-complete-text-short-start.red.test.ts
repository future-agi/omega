// A typed value echoed back whole (maskEchoedValue, maskEchoedField) that ends in a 1- or 2-character start of a
// credential value keeps those characters, as a complete display text does (display-complete-text-short-start.red.test.ts).
// The output mask stream's end rule masks any start after a non-letter from 1 character, so with a credential value that
// begins with "2" an owner id typed as "dana-2" was echoed as "dana-[redacted]". A start of 3 or more characters, a
// whole value and a value inside the text stay masked. Values are synthetic.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maskEchoedField, maskEchoedValue } from "./environment-variable-name.js";

const NAME = "OMEGA_ECHO_FLOOR_TEST_API_KEY";
const VALUE = "2b7e1f4c9d0a6e3f8b5c"; // gitleaks:allow -- fixture, a synthetic credential value that starts with "2"
const saved: Record<string, string | undefined> = {};
let home = "";

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-echo-floor-"));
  for (const name of [NAME, "OMEGA_HOME", "OMEGA_PROFILE"]) saved[name] = process.env[name];
  process.env[NAME] = VALUE;
  process.env["OMEGA_HOME"] = home;
  delete process.env["OMEGA_PROFILE"];
});
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

describe("an echoed value's short trailing start of a credential value", () => {
  it("keeps a 1-character start", () => {
    expect(maskEchoedValue("dana-2")).toBe("dana-2");
    expect(maskEchoedValue("owner dana-2")).toBe("owner dana-2");
    expect(maskEchoedField("dana-2")).toBe("dana-2");
  });
  it("keeps a 2-character start", () => {
    expect(maskEchoedValue("dana-2b")).toBe("dana-2b");
  });
  it("masks a start of 3 or more characters", () => {
    expect(maskEchoedValue("dana-2b7")).toBe("dana-[redacted]");
    expect(maskEchoedValue("dana-2b7e1f4c")).toBe("dana-[redacted]");
  });
  it("masks the whole value, alone, at the end, inside the text and with more after it", () => {
    expect(maskEchoedValue(VALUE)).toBe("[redacted]");
    expect(maskEchoedValue(`owner ${VALUE}`)).toBe("owner [redacted]");
    expect(maskEchoedValue(`owner ${VALUE} is unknown`)).toBe("owner [redacted] is unknown");
    expect(maskEchoedValue(`owner ${VALUE}a`)).not.toContain("2b7");
    expect(maskEchoedField(`owner ${VALUE}`)).toBe("owner [redacted]");
  });
  it("leaves text with no start of the value as it is", () => {
    expect(maskEchoedValue("dana-1")).toBe("dana-1");
    expect(maskEchoedValue("lee")).toBe("lee");
  });
});
