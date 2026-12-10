import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../../docker/computer-use/Dockerfile", import.meta.url), "utf8");
const lines = dockerfile.split("\n").filter((line) => !line.trimStart().startsWith("#"));
const fromLines = lines.filter((line) => /^\s*FROM\s/u.test(line));
const DIGEST = /sha256:[0-9a-f]{64}/u;

/**
 * A build argument can swap the base image a `FROM` reads. The pinned digest is the only value the build accepts: the digest is
 * written out in the one guard stage, the guard fails the build when DEBIAN_DIGEST is anything else, and every other stage starts
 * from the guard.
 */
describe("computer-use desktop image base pin", () => {
  it("no FROM line reads a build argument", () => {
    expect(fromLines.length).toBeGreaterThan(0);
    for (const line of fromLines) expect(line).not.toMatch(/\$/u);
  });

  it("has one stage that names the digest, and every other stage starts from it", () => {
    const named = fromLines.filter((line) => DIGEST.test(line));
    expect(named).toHaveLength(1);
    const guard = /\bAS\s+(\S+)\s*$/iu.exec(named[0] as string)?.[1];
    expect(guard).toBeDefined();
    for (const line of fromLines.filter((l) => l !== named[0])) expect(line).toMatch(new RegExp(`^\\s*FROM\\s+${guard}(?:\\s+AS\\s+\\S+)?\\s*$`, "iu"));
  });

  it("the guard stage fails the build when DEBIAN_DIGEST differs from the pinned digest", () => {
    const start = lines.findIndex((line) => DIGEST.test(line) && /^\s*FROM\s/u.test(line));
    const guardBody = lines.slice(start + 1, lines.findIndex((line, index) => index > start && /^\s*FROM\s/u.test(line))).join("\n");
    const pinned = DIGEST.exec(lines[start] as string)?.[0] as string;
    expect(guardBody).toMatch(/^\s*ARG\s+DEBIAN_DIGEST\b/mu);
    expect(guardBody).toContain(pinned);
    expect(guardBody).toMatch(/\bRUN\b[^\n]*(?:\\\n[^\n]*)*exit 1/u);
  });
});
