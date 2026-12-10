// The Review pages load on demand: only the registration imports them, and the run view's summary stays small.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}
const HEAVY = ["ReviewSheet", "QueueReviewer", "AddToQueue", "AddToQueueSheet"];
const staticImports = (text: string): string[] =>
  [...text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm)].map((match) => match[1]!);

describe("review pages load on demand", () => {
  it("no file outside annotation-queues/ and runs/registrations.tsx (which loads RunsSheet on demand) imports a review page statically", () => {
    const offenders: string[] = [];
    for (const file of sources(root)) {
      const rel = relative(root, file).split(sep).join("/");
      if (rel.startsWith("annotation-queues/") || rel === "runs/registrations.tsx" || rel === "runs/RunsSheet.tsx") continue;
      for (const spec of staticImports(readFileSync(file, "utf8"))) {
        if (HEAVY.some((name) => new RegExp(`(^|/)${name}(\\.js)?$`).test(spec)) && spec.includes("annotation-queues")) offenders.push(`${rel} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
  it("inside annotation-queues/ only registrations.tsx reaches the review sheets, and only by import()", () => {
    const text = readFileSync(join(root, "annotation-queues/registrations.tsx"), "utf8");
    expect(staticImports(text).filter((spec) => HEAVY.some((name) => spec.includes(name)))).toEqual([]);
    expect(text).toMatch(/import\(["']\.\/ReviewSheet\.js["']\)/);
  });
  it("ReviewSummary imports only the small helper modules, not a review page", () => {
    const text = readFileSync(join(root, "annotation-queues/ReviewSummary.tsx"), "utf8");
    const specs = staticImports(text);
    for (const spec of specs) for (const name of HEAVY) expect(spec, `ReviewSummary must not import ${name}`).not.toMatch(new RegExp(`${name}(\\.js)?$`));
    const local = specs.filter((spec) => spec.startsWith("./")).map((spec) => spec.replace(/\.js$/, ""));
    for (const spec of local) expect(["./queue-scales", "./queue-words", "./run-words", "./review-events"]).toContain(spec);
    expect(specs).not.toContain("./ReviewSheet.js");
  });
  it("the run view loads ReviewSummary on demand", () => {
    const views = ["chat/ChatScreen.tsx", "app/EntryView.tsx", "run/RunBar.tsx", "story/StoryColumn.tsx"].map((file) => readFileSync(join(root, file), "utf8"));
    expect(views.some((text) => /import\(["'][^"']*annotation-queues\/ReviewSummary\.js["']\)/.test(text))).toBe(true);
    expect(views.some((text) => /^import[^\n]*annotation-queues\/ReviewSummary\.js/m.test(text))).toBe(false);
  });
});
