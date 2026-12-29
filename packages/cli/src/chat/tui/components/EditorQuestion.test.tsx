import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { EditorQuestion } from "./EditorQuestion.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

describe("the question where code opens", () => {
  it("says each key once", () => {
    for (const columns of [120, 80, 40]) {
      const nothing = (): void => {};
      const view = render(
        <EditorQuestion
          theme={defaultTuiTheme}
          columns={columns}
          env={{ PATH: "" }}
          chosen={undefined}
          onChoose={nothing}
          onBack={nothing}
          onText={nothing}
        />,
      );
      const said = (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
      expect(said).toContain("Where should your code open?");
      for (const key of ["Up and Down choose", "Enter chooses", "Esc back"])
        expect(said.split(key).length - 1, `${columns}: ${key}\n${said}`).toBeLessThanOrEqual(1);
      expect(said).toContain("Enter chooses · Esc back");
      cleanup();
    }
  });

  it("offers Omega's own page first and marks it, nano before vim, and says how to come back", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "omega-editors-"));
    try {
      for (const name of ["vim", "nano"]) {
        writeFileSync(path.join(bin, name), "#!/bin/sh\n");
        chmodSync(path.join(bin, name), 0o755);
      }
      const rows = (chosen: string | undefined, env: NodeJS.ProcessEnv = {}): readonly string[] => {
        const nothing = (): void => {};
        const view = render(
          <EditorQuestion
            theme={defaultTuiTheme}
            columns={100}
            env={{ PATH: bin, ...env }}
            chosen={chosen}
            onChoose={nothing}
            onBack={nothing}
            onText={nothing}
          />,
        );
        const said = (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
        cleanup();
        return said
          .split("\n")
          .filter((row) => /comes back|None of these/u.test(row))
          .map((row) => row.replace(/[│|]/gu, "").trim().replace(/ {2,}/gu, "  "));
      };
      expect(rows(undefined)).toEqual([
        expect.stringMatching(/^❯ Read it here {2}Esc comes back/u),
        expect.stringMatching(/^nano, in this window {2}Ctrl\+X comes back/u),
        expect.stringMatching(/^vim, in this window {2}:q and Enter comes back/u),
        expect.stringMatching(/^None of these/u),
      ]);
      // What holds now is marked, whether it was chosen here or set outside.
      expect(rows("here")[0]).toMatch(/^❯ Read it here {2}now, Esc comes back/u);
      expect(rows("vim")[2]).toMatch(/^❯ vim, in this window {2}now, :q and Enter comes back/u);
      expect(rows(undefined, { EDITOR: "vim" })[2]).toMatch(/^❯ vim, in this window {2}now, set/u);
      expect(rows("here", { EDITOR: "vim" })[0]).toMatch(/^❯ Read it here/u);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
