import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../../docker/computer-use/Dockerfile", import.meta.url), "utf8");
const lines = dockerfile.split("\n").filter((line) => !line.trimStart().startsWith("#"));

/** Each FROM's image reference; a stage that starts from another stage resolves to that stage's reference. */
const stageReferences = new Map<string, string>();
const references = lines
  .filter((line) => /^\s*FROM\s/u.test(line))
  .map((line) => {
    const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/iu.exec(line);
    const reference = stageReferences.get(match?.[1] ?? "") ?? match?.[1] ?? "";
    if (match?.[2] !== undefined) stageReferences.set(match[2], reference);
    return reference;
  });

/**
 * The desktop image builds on a Debian base in three stages (encoder, wallpaper, runtime). A tag can move; a digest names
 * the one image every stage starts from, so a build today and a build next month start from the same base until a
 * maintainer bumps the digest.
 */
describe("computer-use desktop image base", () => {
  it("has a guard stage and three stages (encoder, wallpaper, runtime), each starting from an image named by a sha256 digest", () => {
    expect(references).toHaveLength(4);
    for (const reference of references) expect(reference).toMatch(/@sha256:[0-9a-f]{64}$/u);
  });

  it("starts every stage from the same image", () => {
    expect(new Set(references).size).toBe(1);
  });

  it("names the digest once, in the guard stage, and the guard stage's ARG DEBIAN_DIGEST holds the same digest", () => {
    const digests = lines.filter((line) => /sha256:[0-9a-f]{64}/u.test(line) && /^\s*FROM\s/u.test(line));
    expect(digests).toHaveLength(1);
    const arg = lines.filter((line) => /^\s*ARG\s+DEBIAN_DIGEST\b/u.test(line));
    expect(arg).toHaveLength(1);
    expect(arg[0]).toContain(/sha256:[0-9a-f]{64}/u.exec(digests[0] as string)?.[0] as string);
  });

  it("names who bumps the digest and says release builds use it as written", () => {
    const comments = dockerfile.split("\n").filter((line) => line.trimStart().startsWith("#")).join("\n");
    expect(comments).toMatch(/DEBIAN_DIGEST/u);
    expect(comments).toMatch(/computer-use provider maintainers[^\n]*(?:\n#[^\n]*)*Debian security/u);
    expect(comments).toMatch(/release builds use [^\n]*as written/iu);
  });
});
