import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalSandbox } from "@omega/core";
import { sandboxCanWrite } from "./omega-folder.js";

let home = "";
let own = "";
let project = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-folder-")));
  own = path.join(home, ".omega");
  project = path.join(home, "project");
  mkdirSync(own);
  mkdirSync(project);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** What a macOS report says when these paths are protected. */
const seatbelt = (...statePaths: string[]): Shell => ({
  mechanism: "macos-seatbelt",
  kernelRules: { secretPaths: [], toolchainConfigPaths: [], statePaths, readOnlyPaths: [] },
});

interface Shell {
  readonly writableRoots?: readonly string[];
  readonly writeConfinement?: string;
  readonly mechanism?: string;
  readonly kernelRules?: Record<
    "secretPaths" | "toolchainConfigPaths" | "statePaths" | "readOnlyPaths",
    readonly string[]
  >;
  readonly mountNamespace?: {
    readonly enforced: boolean;
    readonly readOnlyPaths?: readonly string[];
    readonly hiddenPaths?: readonly string[];
  };
}

function sandboxAt(root: string, shell: Shell = {}): LocalSandbox {
  return {
    root,
    describeConfinement: () => ({
      shell: {
        writeConfinement: "enforced",
        mechanism: "linux-landlock",
        writableRoots: [root],
        ...shell,
        ...(shell.mountNamespace === undefined
          ? {}
          : { mountNamespace: { readOnlyPaths: [], hiddenPaths: [], ...shell.mountNamespace } }),
      },
    }),
  } as unknown as LocalSandbox;
}

describe("whether a command can write to Omega's own folder", () => {
  const answer = (sandbox: LocalSandbox, folder = own): boolean =>
    sandboxCanWrite(sandbox, [folder]);

  it("is no for a confined project, and for a home folder whose .omega is protected", () => {
    expect(answer(sandboxAt(project))).toBe(false);
    expect(answer(sandboxAt(project), path.join(home, "data"))).toBe(false);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: true, readOnlyPaths: [own] } })),
    ).toBe(false);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: true, hiddenPaths: [own] } })),
    ).toBe(false);
    expect(answer(sandboxAt(home, seatbelt(own)))).toBe(false);
  });

  it("is yes without confinement, whatever the workspace", () => {
    expect(answer(sandboxAt(project, { writeConfinement: "unenforced" }))).toBe(true);
    expect(
      answer(
        sandboxAt(project, {
          writeConfinement: "unenforced",
          mechanism: "none",
          writableRoots: [],
        }),
      ),
    ).toBe(true);
  });

  it("is yes for a home folder whose .omega the report does not call protected", () => {
    expect(answer(sandboxAt(home))).toBe(true);
    expect(
      answer(sandboxAt(home, { mountNamespace: { enforced: false, readOnlyPaths: [own] } })),
    ).toBe(true);
    expect(answer(sandboxAt(home, { mountNamespace: { enforced: true } }))).toBe(true);
    expect(answer(sandboxAt(home, seatbelt()))).toBe(true);
    expect(answer(sandboxAt(project, { writableRoots: [project, home] }))).toBe(true);
  });

  it("is yes when the workspace is Omega's own folder, lies in it, or holds it further down", () => {
    const data = path.join(home, "deep", "data");
    mkdirSync(data, { recursive: true });
    const held: Shell = { mountNamespace: { enforced: true, readOnlyPaths: [own, data] } };
    expect(answer(sandboxAt(own, held))).toBe(true);
    expect(answer(sandboxAt(path.join(own, "skills"), held))).toBe(true);
    expect(answer(sandboxAt(data, held), data)).toBe(true);
    expect(answer(sandboxAt(home, held), data)).toBe(true);
  });

  it("reads links as the folders they lead to", () => {
    const linkedHome = path.join(home, "linked-home");
    symlinkSync(home, linkedHome);
    expect(answer(sandboxAt(home), path.join(linkedHome, ".omega"))).toBe(true);
    const second = path.join(home, "second");
    mkdirSync(second);
    symlinkSync(own, path.join(second, ".omega"));
    expect(answer(sandboxAt(second, seatbelt(own)), path.join(second, ".omega"))).toBe(true);
  });

  it("is yes when the report cannot be read", () => {
    expect(
      answer({
        describeConfinement() {
          throw new Error("probe failed");
        },
      } as unknown as LocalSandbox),
    ).toBe(true);
  });
});
