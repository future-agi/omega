// `omega dev` output that is not a terminal (a script, CI, a log) prints the local link without its key, so the link
// opens as printed (Studio then asks for the key), and one shell command that prints a working link with the key: the
// command the 401 and Studio's key card give. The key value is not in any of these lines.
import type { StudioServerHandle } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { printStudioDevStart } from "./dev-print.js";

const KEY = "SyntheticLinkCommandKey_0000000000000000000"; // a synthetic key with the real key's length
const URL_ = "http://127.0.0.1:4100";
const APP = "https://app.link-command.test";
const STORE = "/p/.omega/studio/studio.sqlite";
const LEAD = "  To print a working link with the key, run this in the project: ";

function listing(embedOrigins: readonly string[], place: Record<string, unknown>, tokenFile?: string): string[] {
  const server = {
    url: URL_, pageUrl: `${URL_}/#t=${KEY}`, token: KEY, allowedOrigins: [], embedOrigins,
    project: { entries: [] }, retention: { deletedRunIds: [] }, recoveredRunIds: []
  } as unknown as StudioServerHandle;
  const lines: string[] = [];
  printStudioDevStart(server, STORE, (line) => lines.push(line), tokenFile, undefined, place);
  return lines;
}

describe("omega dev's local link when the output is not a terminal", () => {
  it.each(["kept", "new", "rotated"])("is the plain address, then the command that prints a working link from the key file (key %s)", (key) => {
    const lines = listing([], { key });
    expect(lines[1]).toBe(`Open ${URL_}/`);
    expect(lines).toContain(`${LEAD}echo "${URL_}/#t=$(cat .omega/studio.key)"`);
    expect(lines.filter((line) => line.includes("#t=<key>"))).toEqual([]);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("prints the command once, right under the key note", () => {
    const lines = listing([], { key: "kept" });
    expect(lines.filter((line) => line.startsWith(LEAD))).toHaveLength(1);
    expect(lines[2]).toBe("  The key is left out because this output is not a terminal; it is in .omega/studio.key, readable only by you.");
    expect(lines[3]).toBe(`${LEAD}echo "${URL_}/#t=$(cat .omega/studio.key)"`);
  });

  it("reads the key from OMEGA_STUDIO_TOKEN in the command when the key comes from that variable", () => {
    const lines = listing([], { key: "environment" });
    expect(lines[1]).toBe(`Open ${URL_}/`);
    expect(lines).toContain(`${LEAD}echo "${URL_}/#t=$OMEGA_STUDIO_TOKEN"`);
    expect(lines.join("\n")).not.toContain("cat .omega/studio.key");
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("gives the same command while pages may frame Studio, and keeps the Future AGI link free of the key", () => {
    const lines = listing([APP], { platformOrigin: APP, key: "kept" });
    expect(lines[1]).toBe(`Open ${URL_}/`);
    expect(lines).toContain(`${LEAD}echo "${URL_}/#t=$(cat .omega/studio.key)"`);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("gives the key-file command when the start names no key origin", () => {
    const lines = listing([], {}, "/p/export.key");
    expect(lines[1]).toBe(`Open ${URL_}/`);
    expect(lines).toContain(`${LEAD}echo "${URL_}/#t=$(cat .omega/studio.key)"`);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

describe("omega dev's local link at a terminal (control)", () => {
  it("carries the key and prints no command", () => {
    const lines = listing([], { key: "kept", terminal: true });
    expect(lines[1]?.startsWith(`Open ${URL_}/#t=${KEY}`)).toBe(true);
    expect(lines.some((line) => line.startsWith(LEAD))).toBe(false);
  });
});
