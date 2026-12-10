// The header's Deploy and Stop or resume sheets, the rail's "Open a deployment thread…" sheet and the DECISION panel's Answer all form stay out of the page's first load
// (build/budgets.mjs, 450 KB gzipped): each is its own chunk, reached only through a dynamic import the first time it opens. The
// modules the first load does carry (the header's buttons, the rail's link) import none of the sheets' code statically, so esbuild
// cannot pull it back into the initial chunk. The sheets still open: header-deployment-menu.test.tsx, caller-controls.test.tsx,
// deploy-stop.test.tsx and threads/import-thread.test.tsx open them through these lazy loads.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const staticImports = (text: string): string[] => [...text.matchAll(/^(?:import|export) [^;]*from "([^"]+)";/gm)].map((match) => match[1]!);

describe("sheets most visits never open stay out of the page's first load", () => {
  it("the header's Deploy button loads the Deploy and Stop or resume sheets through a dynamic import, never a static one", () => {
    const action = source("./DeployAction.tsx");
    expect(staticImports(action)).not.toContain("./DeployPanel.js");
    // The sheets' own dependencies (the modal focus trap, the protocol client's error) travel with them, not with the button.
    expect(staticImports(action)).not.toContain("./useModalFocus.js");
    expect(staticImports(action)).not.toContain("@omega/studio-protocol/client");
    expect(action).toMatch(/import\("\.\/DeployPanel\.js"\)/);
    expect(staticImports(action)).not.toContain("./DeployPanel.js");
    expect(staticImports(action)).not.toContain("./StopSheet.js");
    expect(staticImports(action)).not.toContain("./StopControls.js");
    expect(action).toMatch(/import\("\.\/StopSheet\.js"\)/);
    expect(source("./DeployPanel.tsx")).toMatch(/^export function DeployPanel\(/m);
    expect(source("./StopSheet.tsx")).toMatch(/^export function StopSheet\(/m);
  });

  it("the conversations rail's link loads the deployment thread sheet through a dynamic import, never a static one", () => {
    const rail = source("../threads/ThreadsRail.tsx");
    expect(staticImports(rail)).toContain("./ImportThreadAction.js");
    expect(staticImports(rail)).not.toContain("./ImportThread.js");
    const link = source("../threads/ImportThreadAction.tsx");
    expect(staticImports(link)).not.toContain("./ImportThread.js");
    expect(link).toMatch(/import\("\.\/ImportThread\.js"\)/);
  });

  it("the DECISION panel loads the Answer all form through a dynamic import, never a static one", () => {
    const panel = source("../interrupts/DecisionPanel.tsx");
    expect(staticImports(panel)).not.toContain("./AnswerAllForm.js");
    expect(panel).toMatch(/import\("\.\/AnswerAllForm\.js"\)/);
    expect(source("../interrupts/AnswerAllForm.tsx")).toMatch(/^export function AnswerAllForm\(/m);
  });
});
