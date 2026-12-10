// The README says what the package's tests cover and what has not run: no SIP or PSTN call has gone
// through this package (map row D:V8). The claims it can check against the code are checked here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOmegaTelephonyRealtimeProvider } from "./index.js";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const readme = read("../README.md");

function section(heading: string): string {
  const start = readme.indexOf(`\n## ${heading}\n`);
  expect(start, `README section "${heading}"`).toBeGreaterThan(-1);
  const end = readme.indexOf("\n## ", start + 1);
  return readme.slice(start, end === -1 ? undefined : end);
}

describe("@omega/realtime-telephony-provider README", () => {
  it("names the runtimes and protocols the descriptor declares", () => {
    const { descriptor } = createOmegaTelephonyRealtimeProvider({ id: "readme-telephony" }).roomProvider.adapter;
    const tested = section("What the tests cover");
    expect(descriptor.runtimes).toEqual(["server", "telephony"]);
    expect(descriptor.protocols).toEqual(["sip", "pstn", "rtp", "data-channel"]);
    for (const name of [...descriptor.runtimes, ...descriptor.protocols]) expect(tested).toContain(`\`${name}\``);
  });

  it("says no SIP or PSTN call has run, and the package has no phone stack dependency", () => {
    const notRun = section("What has not run");
    expect(notRun).toContain("No SIP or PSTN call has gone through this package beyond the loopback user agent server its tests run");
    expect(notRun).toContain("local SIP loop");

    const manifest = JSON.parse(read("../package.json")) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {}).every((name) => name.startsWith("@omega/"))).toBe(true);
    expect(notRun).toContain("The package depends on no SIP stack or telephony SDK");
  });
});
