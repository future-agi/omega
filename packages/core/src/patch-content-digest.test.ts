import { describe, expect, it } from "vitest";
import { comparePatchContentDigests, indexPatchContentDigests } from "./patch-content-digest.js";

const gitDiff = (added: string, indexLine = "index df967b9..20f2c67 100644"): string =>
  [
    "diff --git a/f.txt b/f.txt",
    indexLine,
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -1 +1 @@",
    "-base",
    `+${added}`
  ].join("\n");

describe("patch content digests", () => {
  it("digests the hunk body, keyed by post-image path", () => {
    const index = indexPatchContentDigests(gitDiff("candidate A"));
    expect([...index.digests.keys()]).toEqual(["f.txt"]);
    expect(index.digests.get("f.txt")).toMatch(/^[0-9a-f]{64}$/);
    expect(index.undigestedPaths).toEqual([]);
  });

  it("separates two patches that add different text with identical line counts", () => {
    const base = indexPatchContentDigests(gitDiff("candidate A adds an alpha implementation"));
    const candidate = indexPatchContentDigests(gitDiff("candidate B adds a beta implementation!!"));
    expect(comparePatchContentDigests(base, candidate, "f.txt")).toBe("different");
  });

  it("ignores the index line, so the same edit from a different base still matches", () => {
    const base = indexPatchContentDigests(gitDiff("same text", "index df967b9..20f2c67 100644"));
    const candidate = indexPatchContentDigests(gitDiff("same text", "index aaaaaaa..bbbbbbb 100644"));
    expect(comparePatchContentDigests(base, candidate, "f.txt")).toBe("same");
  });

  it("reports unverified rather than equal when a body is missing", () => {
    const withBody = indexPatchContentDigests(gitDiff("text"));
    const empty = indexPatchContentDigests(undefined);
    expect(comparePatchContentDigests(withBody, empty, "f.txt")).toBe("unverified");
    expect(comparePatchContentDigests(empty, empty, "f.txt")).toBe("unverified");
  });

  it("treats a binary section as undigestable, not as empty content", () => {
    const index = indexPatchContentDigests([
      "diff --git a/logo.png b/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/logo.png and b/logo.png differ"
    ].join("\n"));
    expect(index.digests.size).toBe(0);
    expect(index.undigestedPaths).toEqual(["logo.png"]);
  });

  it("splits multiple files and keeps their bodies apart", () => {
    const index = indexPatchContentDigests([
      gitDiff("alpha"),
      "diff --git a/g.txt b/g.txt",
      "index 3333333..4444444 100644",
      "--- a/g.txt",
      "+++ b/g.txt",
      "@@ -1 +1 @@",
      "-base",
      "+beta"
    ].join("\n"));
    expect([...index.digests.keys()].sort()).toEqual(["f.txt", "g.txt"]);
    expect(index.digests.get("f.txt")).not.toBe(index.digests.get("g.txt"));
  });

  it("keys a rename by its post-image path", () => {
    const index = indexPatchContentDigests([
      "diff --git a/old.txt b/new.txt",
      "similarity index 80%",
      "rename from old.txt",
      "rename to new.txt",
      "--- a/old.txt",
      "+++ b/new.txt",
      "@@ -1 +1 @@",
      "-base",
      "+renamed content"
    ].join("\n"));
    expect([...index.digests.keys()]).toEqual(["new.txt"]);
  });

  it("keys a deletion by its pre-image path when the post image is /dev/null", () => {
    const index = indexPatchContentDigests([
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-base"
    ].join("\n"));
    expect([...index.digests.keys()]).toEqual(["gone.txt"]);
  });

  it("refuses to digest the final section of a truncated diff", () => {
    // Two captures cut at the same byte with the same head and divergent tails
    // must not digest as equal on their shared prefix.
    const head = [
      "diff --git a/f.txt b/f.txt",
      "index 1111111..2222222 100644",
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,3 +1,3 @@",
      " shared context"
    ].join("\n");
    const truncated = indexPatchContentDigests(head, { truncated: true });
    expect(truncated.digests.size).toBe(0);
    expect(truncated.undigestedPaths).toEqual(["f.txt"]);
    // The same bytes NOT flagged truncated still digest, so the flag is what changes it.
    expect(indexPatchContentDigests(head).digests.size).toBe(1);
  });

  it("still digests earlier sections of a truncated diff, only the last is a prefix", () => {
    const diff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+complete",
      "diff --git a/b.txt b/b.txt",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1,4 +1,4 @@",
      " cut here"
    ].join("\n");
    const index = indexPatchContentDigests(diff, { truncated: true });
    expect([...index.digests.keys()]).toEqual(["a.txt"]);
    expect(index.undigestedPaths).toEqual(["b.txt"]);
  });

  it("parses a plain unified diff that carries no git headers", () => {
    const index = indexPatchContentDigests([
      "--- a/plain.txt",
      "+++ b/plain.txt",
      "@@ -1 +1 @@",
      "-base",
      "+plain change"
    ].join("\n"));
    expect([...index.digests.keys()]).toEqual(["plain.txt"]);
  });
});
