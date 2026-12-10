// `omega dev` output that is not a terminal (a script, CI, a log) leaves the key out of every link it prints: the
// local link is the plain address, the next line says where the key is (the project's 0600 key file, or the variable it
// came from) and the line after it gives the command that prints a working link. Output to a terminal prints the links with the key, byte for byte as before.
import type { StudioServerHandle } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { studioDevHumanLines } from "./dev-human-print.js";
import { printStudioDevStart } from "./dev-print.js";

const KEY = "SyntheticMarkerKey_ome1047_000000000000000";
const URL_ = "http://127.0.0.1:4100";
const APP = "https://app.key-redaction.test";
const STORE = "/p/.omega/studio/studio.sqlite";

function server(embedOrigins: readonly string[]): StudioServerHandle {
  return {
    url: URL_, pageUrl: `${URL_}/#t=${KEY}`, token: KEY, allowedOrigins: [], embedOrigins,
    project: { entries: [] }, retention: { deletedRunIds: [] }, recoveredRunIds: []
  } as unknown as StudioServerHandle;
}

function listing(embedOrigins: readonly string[], place: Record<string, unknown>, tokenFile?: string): string[] {
  const lines: string[] = [];
  printStudioDevStart(server(embedOrigins), STORE, (line) => lines.push(line), tokenFile, undefined, place);
  return lines;
}

describe("omega dev's listing when the output is not a terminal", () => {
  it.each([
    ["kept", ".omega/studio.key, readable only by you"],
    ["new", ".omega/studio.key, readable only by you"],
    ["rotated", ".omega/studio.key, readable only by you"],
    ["environment", "it comes from OMEGA_STUDIO_TOKEN"]
  ])("leaves the key out of the local link and says where it is (key %s)", (key, where) => {
    const lines = listing([], { key });
    expect(lines.join("\n")).not.toContain(KEY);
    expect(lines[1]).toBe(`Open ${URL_}/`);
    expect(lines[2]).toMatch(/^ {2}The key is left out because this output is not a terminal; /u);
    expect(lines[2]).toContain(where);
  });

  it("leaves the key out when the start has no key origin and points to the --token-file export", () => {
    const lines = listing([], {}, "/p/export.key");
    expect(lines.join("\n")).not.toContain(KEY);
    expect(lines).toContain(`Open ${URL_}/`);
    expect(lines).toContain("The key is also in /p/export.key (readable only by you; removed on exit only if still this start's export)");
  });

  it("leaves the key out of the Open in Future AGI link as well", () => {
    const lines = listing([APP], { platformOrigin: APP, key: "kept" });
    expect(lines.join("\n")).not.toContain(KEY);
    expect(lines).toContain(`Open in Future AGI: ${APP}/dashboard/studio#connect=${URL_}&t=<key>`);
    expect(lines).toContain(`Open ${URL_}/`);
  });
});

describe("omega dev's output to a terminal (control)", () => {
  it("prints the same full listing, links with the key included", () => {
    expect(listing([], { key: "kept", terminal: true })).toEqual([
      "Omega Studio · running on this machine · Ctrl-C stops it",
      `Open ${URL_}/#t=${KEY}   (key: .omega/studio.key; the link works after a restart on the same host and port)`,
      "Entries: none (0 of 0 ready)",
      `Runs are kept in ${STORE} (this machine only)`
    ]);
    expect(listing([APP], { platformOrigin: APP, key: "rotated", terminal: true })).toEqual([
      "Omega Studio · running on this machine · Ctrl-C stops it",
      `Open ${URL_}/#t=${KEY}`,
      "  The link carries this project's new key (.omega/studio.key, readable only by you); links with the old key cannot open this server. Other instances still running keep their keys.",
      `Open in Future AGI: ${APP}/dashboard/studio#connect=${URL_}&t=${KEY}`,
      `  Pages on ${APP} may frame Studio; the embed protocol hands a framed page its key over postMessage`,
      "Entries: none (0 of 0 ready)",
      `Runs are kept in ${STORE} (this machine only)`
    ]);
  });

  it("prints the short start's link with the key when the page did not open", () => {
    const [where] = studioDevHumanLines({
      url: URL_, pageUrl: `${URL_}/#t=${KEY}`, opened: undefined, project: { entries: [] } as never, runnable: new Set(),
      models: "models", storePath: STORE, root: "/p", keys: true
    });
    expect(where).toBe(`Studio is ready at ${URL_}/#t=${KEY}  (open this link; press o to open it in your browser)`);
  });
});
