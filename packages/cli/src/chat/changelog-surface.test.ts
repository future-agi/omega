import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  changelogCandidatePaths,
  createChangelogSlashCommand,
  formatChangelogEntries,
  loadChangelog,
  parseChangelog,
  parseChangelogArgs,
  selectChangelogEntries
} from "./changelog-surface.js";
import type { ChatCommandIo } from "./types.js";
import { buildReleaseProofPack } from "./release-proof.js";

const FIXTURE = `# Changelog

Intro prose with a [link](https://example.invalid) that must not render as an entry.

## [Unreleased]

### Added
- **Standalone artifact.** \`bundle.mjs\` produces a single-package build
  that installs from a plain registry.
- Second added item.

### Notes
- Requires Node.js >= 22.

<!--
Owner-only release checklist: npm publish --access public
-->

## [0.1.0] - 2026-07-01

### Fixed
- One fix.
`;

function captureIo(): { io: ChatCommandIo; text: () => string } {
  const chunks: string[] = [];
  return {
    io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
    text: () => chunks.join("")
  };
}

describe("parseChangelog", () => {
  it("parses entries, dates, sections, and folds wrapped bullet lines", () => {
    const entries = parseChangelog(FIXTURE);
    expect(entries.map((entry) => entry.version)).toEqual(["Unreleased", "0.1.0"]);
    expect(entries[0]!.date).toBeUndefined();
    expect(entries[1]!.date).toBe("2026-07-01");
    expect(entries[0]!.sections.map((section) => section.label)).toEqual(["Added", "Notes"]);
    expect(entries[0]!.sections[0]!.items).toHaveLength(2);
    expect(entries[0]!.sections[0]!.items[0]).toBe(
      "Standalone artifact. `bundle.mjs` produces a single-package build that installs from a plain registry."
    );
  });

  it("strips HTML comments so owner-only notes never render", () => {
    const entries = parseChangelog(FIXTURE);
    const all = JSON.stringify(entries);
    expect(all).not.toContain("release checklist");
    expect(all).not.toContain("npm publish");
  });

  it("ignores prose above the first entry", () => {
    const entries = parseChangelog(FIXTURE);
    expect(JSON.stringify(entries)).not.toContain("Intro prose");
  });

  it("parses the real shipped CHANGELOG.md", () => {
    const real = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "CHANGELOG.md"),
      "utf8"
    );
    const entries = parseChangelog(real);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]!.version).toBe("Unreleased");
    expect(JSON.stringify(entries)).not.toContain("do not run unprompted");
  });
});

describe("selectChangelogEntries", () => {
  const entries = parseChangelog(FIXTURE);
  it("defaults to the latest entry", () => {
    const picked = selectChangelogEntries(entries, undefined);
    expect(picked.requested).toBe("latest");
    expect(picked.entries.map((entry) => entry.version)).toEqual(["Unreleased"]);
  });
  it("`all` returns every entry", () => {
    expect(selectChangelogEntries(entries, "all").entries).toHaveLength(2);
  });
  it("matches a version with or without brackets/v prefix, case-insensitive", () => {
    expect(selectChangelogEntries(entries, "0.1.0").entries[0]!.version).toBe("0.1.0");
    expect(selectChangelogEntries(entries, "[0.1.0]").entries[0]!.version).toBe("0.1.0");
    expect(selectChangelogEntries(entries, "v0.1.0").entries[0]!.version).toBe("0.1.0");
    expect(selectChangelogEntries(entries, "unreleased").entries[0]!.version).toBe("Unreleased");
  });
  it("reports an unknown version instead of guessing", () => {
    const picked = selectChangelogEntries(entries, "9.9.9");
    expect(picked.notFound).toBe("9.9.9");
    expect(picked.entries).toHaveLength(0);
  });
});

describe("changelogCandidatePaths", () => {
  it("walks up from the entry: bundle (sibling) first, then the checkout's packages/cli", () => {
    const candidates = changelogCandidatePaths("/install/omega.mjs");
    expect(candidates[0]).toBe(path.normalize("/install/CHANGELOG.md"));
    const dev = changelogCandidatePaths("/repo/packages/cli/dist/index.js");
    expect(dev).toContain(path.normalize("/repo/packages/cli/CHANGELOG.md"));
  });
  it("no entry path → no candidates", () => {
    expect(changelogCandidatePaths(undefined)).toEqual([]);
  });
});

describe("loadChangelog", () => {
  it("returns the nearest readable candidate through the read seam", () => {
    const loaded = loadChangelog({
      entryPath: "/repo/packages/cli/dist/index.js",
      readFile: (file) => (file === path.normalize("/repo/packages/cli/CHANGELOG.md") ? FIXTURE : undefined)
    });
    expect(loaded?.path).toBe(path.normalize("/repo/packages/cli/CHANGELOG.md"));
    expect(loaded?.markdown).toBe(FIXTURE);
  });
  it("undefined when nothing ships with the install", () => {
    expect(loadChangelog({ entryPath: "/x/omega.mjs", readFile: () => undefined })).toBeUndefined();
  });
});

describe("parseChangelogArgs", () => {
  it("splits arg and --json in any order", () => {
    expect(parseChangelogArgs("/changelog")).toEqual({ arg: undefined, json: false });
    expect(parseChangelogArgs("/changelog all")).toEqual({ arg: "all", json: false });
    expect(parseChangelogArgs("/changelog --json 0.1.0")).toEqual({ arg: "0.1.0", json: true });
    expect(parseChangelogArgs("/changelog 0.1.0 --json")).toEqual({ arg: "0.1.0", json: true });
  });
});

describe("createChangelogSlashCommand", () => {
  const seam = {
    entryPath: "/install/omega.mjs",
    readFile: (file: string) => (file === path.normalize("/install/CHANGELOG.md") ? FIXTURE : undefined)
  };

  it("renders the latest entry with sections and bullets", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: false, ...seam }).run("/changelog", {});
    const out = text();
    expect(out).toContain("changelog —");
    expect(out).toContain("[Unreleased]");
    expect(out).toContain("Added");
    expect(out).toContain("• Standalone artifact.");
    expect(out).not.toContain("[0.1.0]");
    expect(out).not.toContain("<!--");
  });

  it("`all` renders every entry; a version renders just that one", () => {
    const all = captureIo();
    createChangelogSlashCommand({ io: all.io, json: false, ...seam }).run("/changelog all", {});
    expect(all.text()).toContain("[Unreleased]");
    expect(all.text()).toContain("[0.1.0] — 2026-07-01");
    const one = captureIo();
    createChangelogSlashCommand({ io: one.io, json: false, ...seam }).run("/changelog 0.1.0", {});
    expect(one.text()).not.toContain("[Unreleased]");
    expect(one.text()).toContain("• One fix.");
  });

  it("--json emits a typed receipt with entries + available versions", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: false, ...seam }).run("/changelog --json", {});
    const parsed = JSON.parse(text()) as { changelog: { protocol: string; status: string; entries: unknown[]; available: string[]; boundary: { modelTurn: boolean } } };
    expect(parsed.changelog.protocol).toBe("omega-chat-changelog/v0");
    expect(parsed.changelog.status).toBe("ok");
    expect(parsed.changelog.entries).toHaveLength(1);
    expect(parsed.changelog.available).toEqual(["Unreleased", "0.1.0"]);
    expect(parsed.changelog.boundary.modelTurn).toBe(false);
  });

  it("unknown version → honest not-found line listing what exists", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: false, ...seam }).run("/changelog 9.9.9", {});
    expect(text()).toContain('no entry for "9.9.9"');
    expect(text()).toContain("available: Unreleased · 0.1.0");
  });

  it("missing file → honest line (text) and missing-file status (json)", () => {
    const missingSeam = { entryPath: "/nowhere/omega.mjs", readFile: () => undefined };
    const plain = captureIo();
    createChangelogSlashCommand({ io: plain.io, json: false, ...missingSeam }).run("/changelog", {});
    expect(plain.text()).toContain("no CHANGELOG.md ships next to this install");
    const json = captureIo();
    createChangelogSlashCommand({ io: json.io, json: true, ...missingSeam }).run("/changelog", {});
    expect((JSON.parse(json.text()) as { changelog: { status: string } }).changelog.status).toBe("missing-file");
  });
});

describe("formatChangelogEntries", () => {
  it("renders plain terminal lines without markdown emphasis markers", () => {
    const out = formatChangelogEntries(parseChangelog(FIXTURE), "CHANGELOG.md");
    expect(out).not.toContain("**");
    expect(out).not.toContain("###");
  });
});

describe("release-proof receipts attach to /changelog (W3-15)", () => {
  const RELEASE_PACK = JSON.stringify(
    buildReleaseProofPack({
      version: "0.1.0",
      date: "2026-07-01",
      summary: "First release",
      priorVersion: "0.0.1",
      gates: [
        { id: "typecheck", title: "TypeScript typecheck", status: "passed", detail: "0 errors" },
        { id: "unit", title: "Unit tests", status: "passed", detail: "all green" }
      ],
      now: () => "2026-07-05T00:00:00.000Z"
    })
  );
  const proofSeam = {
    entryPath: "/install/omega.mjs",
    readFile: (file: string) =>
      file === path.normalize("/install/CHANGELOG.md")
        ? FIXTURE
        : file === path.normalize("/install/release-proof.json")
          ? RELEASE_PACK
          : undefined
  };

  it("attaches the verified gate receipts under the matching version entry", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: false, ...proofSeam }).run("/changelog 0.1.0", {});
    const out = text();
    expect(out).toContain("• One fix."); // the changelog entry itself
    expect(out).toContain("release proof — omega-proof-pack/v1 · verified ✓");
    expect(out).toContain("2/2 acceptance gates passed");
    expect(out).toContain("✓ TypeScript typecheck — 0 errors");
  });

  it("does NOT attach the pack to a non-matching version (latest = Unreleased)", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: false, ...proofSeam }).run("/changelog", {});
    expect(text()).not.toContain("release proof —");
  });

  it("--json carries a releaseProof block only for the matching version", () => {
    const { io, text } = captureIo();
    createChangelogSlashCommand({ io, json: true, ...proofSeam }).run("/changelog 0.1.0", {});
    const parsed = JSON.parse(text()) as { changelog: { releaseProof?: { verified: boolean; version: string; gatesTotal: number; allGatesPassed: boolean } } };
    expect(parsed.changelog.releaseProof?.verified).toBe(true);
    expect(parsed.changelog.releaseProof?.version).toBe("0.1.0");
    expect(parsed.changelog.releaseProof?.gatesTotal).toBe(2);
    expect(parsed.changelog.releaseProof?.allGatesPassed).toBe(true);

    const latest = captureIo();
    createChangelogSlashCommand({ io: latest.io, json: true, ...proofSeam }).run("/changelog", {});
    expect((JSON.parse(latest.text()) as { changelog: { releaseProof?: unknown } }).changelog.releaseProof).toBeUndefined();
  });
});

describe("R1 changelog surface fixes", () => {
  it("skips an empty Unreleased heading and returns the latest versioned entry", () => {
    const md = `# Changelog

## [Unreleased]

## [1.17.2] - 2026-12-30

### Fixed
- Handled Ctrl+D cleanly.
`;
    const entries = parseChangelog(md);
    const picked = selectChangelogEntries(entries, undefined);
    expect(picked.entries.map((e) => e.version)).toEqual(["1.17.2"]);
  });

  it("parses root CHANGELOG.md vX.Y.Z (YYYY-MM-DD) entries and skips Highlights prose", () => {
    const rootMd = `# Changelog

## How to read it

- Legend item.

## Highlights

### v1.17.2 (2026-12-30)

- Summary line.

## Unreleased

## v1.17.2 (2026-12-30)

A patch release on the 1.17.y line.

### Fixed

- Real release bullet.
`;
    const entries = parseChangelog(rootMd);
    expect(entries.map((e) => e.version)).toEqual(["Unreleased", "1.17.2"]);
    expect(entries[1]).toMatchObject({
      version: "1.17.2",
      date: "2026-12-30",
      sections: [{ label: "Fixed", items: ["Real release bullet."] }],
    });
    const picked = selectChangelogEntries(entries, undefined);
    expect(picked.entries[0]!.version).toBe("1.17.2");
  });

  it("prefers repository root CHANGELOG.md over the stale packages/cli stub in a checkout", () => {
    const cliStub = "# Changelog\n\n## [Unreleased]\n\n## [1.7.0] - 2026-12-19\n\n### Security\n- Old.\n";
    const rootReal = "# Changelog\n\n## v1.17.2 (2026-12-30)\n\n### Fixed\n- Current.\n";
    const loaded = loadChangelog({
      entryPath: "/repo/packages/cli/dist/index.js",
      readFile: (file) => {
        if (file === path.normalize("/repo/packages/cli/CHANGELOG.md")) return cliStub;
        if (file === path.normalize("/repo/CHANGELOG.md")) return rootReal;
        return undefined;
      },
    });
    expect(loaded?.path).toBe(path.normalize("/repo/CHANGELOG.md"));
    const entries = parseChangelog(loaded!.markdown);
    expect(entries[0]!.version).toBe("1.17.2");
  });
});
