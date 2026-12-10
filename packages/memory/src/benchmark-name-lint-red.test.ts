import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

// The scanner is loaded per test so a missing module fails each named test rather than the whole file at import time.
// Evidence class: deterministic synthetic fixtures. The names below are invented and are not evaluation-derived.

interface Scan { readonly hard: number; readonly soft: number }
interface Scanner {
  scanContent(content: string, hard: ReadonlySet<string>, soft: ReadonlySet<string>): Scan;
  checkFile(path: string, bytes: string, hard: ReadonlySet<string>, soft: ReadonlySet<string>, allowlist: ReadonlyMap<string, string>): { readonly failure?: string; readonly soft: number };
}
const load = async (): Promise<Scanner> => (await import("./benchmark-name-lint.test-support.js")) as unknown as Scanner;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const HARD = new Set([sha("zorvex quillan"), sha("mirabel")]);
const SOFT = new Set([sha("hazel")]);

describe("benchmark name lint scanner", () => {
  it("fails a new fixture that names a denylisted speaker", async () => {
    const { checkFile } = await load();
    const verdict = checkFile("packages/memory/src/new-fixture.test.ts", 'const line = "Mirabel: I went to the market.";', HARD, SOFT, new Map());
    expect(verdict.failure).toContain("packages/memory/src/new-fixture.test.ts");
    expect(verdict.failure).toContain("1");
    expect(verdict.failure).not.toMatch(/mirabel/i);
  });

  it("fails an allowlisted file whose bytes changed and now carry a denylisted name", async () => {
    const { checkFile } = await load();
    const original = 'const line = "Mirabel: I went to the market.";';
    const allow = new Map([["a.test.ts", sha(original)]]);
    const edited = `${original}\nconst more = "Mirabel: and again.";`;
    const verdict = checkFile("a.test.ts", edited, HARD, SOFT, allow);
    expect(verdict.failure).toContain("left the allowlist");
    expect(verdict.failure).not.toMatch(/mirabel/i);
  });

  it("passes an allowlisted file at its recorded sha", async () => {
    const { checkFile } = await load();
    const original = 'const line = "Mirabel: I went to the market.";';
    expect(checkFile("a.test.ts", original, HARD, SOFT, new Map([["a.test.ts", sha(original)]])).failure).toBeUndefined();
  });

  it("warns but passes on a soft-listed word", async () => {
    const { checkFile } = await load();
    const verdict = checkFile("b.test.ts", 'const line = "Hazel: I went to the market.";', HARD, SOFT, new Map());
    expect(verdict.failure).toBeUndefined();
    expect(verdict.soft).toBe(1);
  });

  it("matches a two-word denylisted name across one space and any case", async () => {
    const { scanContent } = await load();
    expect(scanContent('const a = "ZORVEX   Quillan went home";', HARD, SOFT).hard).toBe(1);
    expect(scanContent("const a = `zorvex\tquillan`;", HARD, SOFT).hard).toBe(1);
    expect(scanContent('const a = "zorvex";', HARD, SOFT).hard).toBe(0);
  });
});
