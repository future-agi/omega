// J07 A27, ruling (b): while pages may frame Studio (--embed-origin, FI_APP_URL or both FI keys), the full listing
// a script, CI or a log reads (output that is not a terminal) must not print the local link with its key: the
// framed page gets its key from Future AGI, and that output ends up in logs. Output that is not a terminal prints no
// link with its key at all, the "Open in Future AGI" link included (dev-print-key-redaction.test.ts); a terminal does.
import type { StudioServerHandle } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { studioDevHumanLines } from "./dev-human-print.js";
import { printStudioDevStart } from "./dev-print.js";

const KEY = "k".repeat(43);
const URL_ = "http://127.0.0.1:4100";
const APP = "https://app.embed-log.test";

function server(embedOrigins: readonly string[]): StudioServerHandle {
  return {
    url: URL_, pageUrl: `${URL_}/#t=${KEY}`, token: KEY, allowedOrigins: [], embedOrigins,
    project: { entries: [] }, retention: { deletedRunIds: [] }, recoveredRunIds: []
  } as unknown as StudioServerHandle;
}

function listing(embedOrigins: readonly string[], place: Record<string, unknown>): string[] {
  const lines: string[] = [];
  printStudioDevStart(server(embedOrigins), "/p/.omega/studio/studio.sqlite", (line) => lines.push(line), undefined, undefined, place);
  return lines;
}

describe("omega dev's listing while pages may frame Studio (J07 A27)", () => {
  it("leaves the key out of the local link and the Future AGI link when the output is not a terminal", () => {
    const lines = listing([APP], { platformOrigin: APP, key: "kept" });
    expect(lines.some((line) => line.startsWith(`Open ${URL_}/#t=${KEY}`))).toBe(false);
    expect(lines.filter((line) => line.includes(KEY))).toEqual([]);
    expect(lines).toContain(`Open in Future AGI: ${APP}/dashboard/studio#connect=${URL_}&t=<key>`);
    expect(lines).toContain(`Open ${URL_}/`);
    expect(lines.join("\n")).toContain(".omega/studio.key, readable only by you");
  });

  it("prints no key at all when no Future AGI link applies (an --embed-origin that is not the link's app)", () => {
    const lines = listing(["https://other.embed-log.test"], {});
    expect(lines.some((line) => line.includes(KEY))).toBe(false);
    expect(lines).toContain(`Open ${URL_}/`);
  });

  it("still prints the local link with its key at a terminal (the short start's fallback)", () => {
    const lines = listing([APP], { platformOrigin: APP, key: "kept", terminal: true });
    expect(lines.some((line) => line.startsWith(`Open ${URL_}/#t=${KEY} `))).toBe(true); // RC walk 7 R5: the key note follows the link
    expect(lines).toContain(`Open in Future AGI: ${APP}/dashboard/studio#connect=${URL_}&t=${KEY}`);
  });

  it("leaves the key out of the local link when no page may frame Studio and the output is not a terminal", () => {
    const lines = listing([], { key: "kept" });
    expect(lines.some((line) => line.includes(KEY))).toBe(false);
    expect(lines).toContain(`Open ${URL_}/`);
    expect(lines).toContain("  The key is left out because this output is not a terminal; it is in .omega/studio.key, readable only by you.");
    expect(lines.some((line) => line.startsWith("Open in Future AGI"))).toBe(false);
  });

  it("leaves the terminal's short start alone: with --no-open it prints the link to open, key included", () => {
    const [where] = studioDevHumanLines({
      url: URL_, pageUrl: `${URL_}/#t=${KEY}`, opened: undefined, project: { entries: [] } as never, runnable: new Set(),
      models: "models", storePath: "/p/.omega/studio/studio.sqlite", root: "/p", keys: true
    });
    expect(where).toContain(`${URL_}/#t=${KEY}`);
  });
});
