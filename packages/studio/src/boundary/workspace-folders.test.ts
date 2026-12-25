// What a package of a workspace may load beside its own folder: the root's node_modules and the root's own packages linked
// from there, from the project or from such a package. Everything else of the root stays closed. Real folders and links.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BootstrapPacket } from "./contracts.js";
import {
  admitLocation,
  decodeBootstrapArgument,
  encodeBootstrapArgument,
  linkedWorkspacePackages,
  validateBootstrapPacketShape,
} from "./policy.js";

let scratch: string;
let root: string;
let project: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-workspace-folders-")));
  root = path.join(scratch, "shop");
  project = path.join(root, "packages", "agent");
  for (const name of ["agent", "shared", "words", "unused"]) file("packages", name, "package.json");
  mkdirSync(path.join(scratch, "runtime"));
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function file(...parts: readonly string[]): string {
  const at = path.join(root, ...parts);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, "{}\n");
  return at;
}
function link(from: readonly string[], to: string): void {
  const at = path.join(root, ...from);
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(to, at, "junction");
}
function admitted(at: string, inWorkspace = true): string {
  try {
    const location = admitLocation(
      pathToFileURL(at).href,
      {
        projectRoot: project,
        installedRuntimeRoot: path.join(scratch, "runtime"),
        ...(inWorkspace ? { workspaceRoot: root } : {}),
      },
      "project",
    );
    return location.kind === "file" ? location.rootKind : location.kind;
  } catch (error) {
    return (error as { readonly code: string }).code;
  }
}

describe("the folders of a workspace that a package may load", () => {
  it("are the root's node_modules and the packages linked there, as npm, yarn and bun lay them out", () => {
    link(["node_modules", "@shop", "shared"], path.join(root, "packages", "shared"));
    link(["node_modules", "words"], path.join(root, "packages", "words"));
    expect(admitted(file("node_modules", "ms", "index.js"))).toBe("workspace");
    expect(admitted(file("packages", "shared", "src", "index.ts"))).toBe("workspace");
    expect(admitted(file("packages", "words", "index.js"))).toBe("workspace");
    expect(admitted(path.join(root, "node_modules", "@shop", "shared", "src", "index.ts"))).toBe(
      "workspace",
    );
    expect(admitted(file("packages", "agent", "src", "hello.ts"))).toBe("project");
  });

  it("are the packages linked from the project, and from such a package, as pnpm and bun lay them out", () => {
    link(
      ["packages", "agent", "node_modules", "@shop", "shared"],
      path.join(root, "packages", "shared"),
    );
    link(
      ["packages", "shared", "node_modules", "@shop", "words"],
      path.join(root, "packages", "words"),
    );
    link(
      ["packages", "words", "node_modules", "@shop", "shared"],
      path.join(root, "packages", "shared"),
    ); // a circle
    expect(admitted(file("packages", "words", "index.js"))).toBe("workspace");
    expect(
      admitted(file("node_modules", ".pnpm", "ms@2.1.3", "node_modules", "ms", "index.js")),
    ).toBe("workspace");
    expect([...linkedWorkspacePackages(root, project)].sort()).toEqual([
      path.join(root, "packages", "shared"),
      path.join(root, "packages", "words"),
    ]);
  });

  it("are nothing else of the root: no file of its own, no other folder, no package that nobody links", () => {
    link(["node_modules", "shared"], path.join(root, "packages", "shared"));
    for (const at of [
      file("root.mjs"),
      file(".env"),
      file("private", "secret.mjs"),
      file("packages", "unused", "index.js"),
      file("packages", "loose.mjs"),
      file("packages", "shared-other", "x.mjs"),
    ]) {
      expect(admitted(at), at).toBe("POLICY_DENIED");
    }
  });

  it("follow a link to its real place first: out of the root, to the root itself or to a folder that is no package, it adds nothing", () => {
    const outside = path.join(scratch, "elsewhere");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "package.json"), "{}");
    writeFileSync(path.join(outside, "x.mjs"), "");
    link(["node_modules", "outside"], outside);
    link(["node_modules", "root"], root);
    file("private", "secret.mjs");
    link(["node_modules", "private"], path.join(root, "private"));
    link(["packages", "agent", "node_modules", "gone"], path.join(root, "packages", "gone"));
    for (const name of [
      ["outside", "x.mjs"],
      ["private", "secret.mjs"],
    ])
      expect(admitted(path.join(root, "node_modules", ...name)), name.join("/")).toBe(
        "POLICY_DENIED",
      );
    expect(admitted(file("root.mjs"))).toBe("POLICY_DENIED");
    expect(linkedWorkspacePackages(root, project)).toEqual([]);
  });

  it("are not a node_modules that leads somewhere else", () => {
    const store = path.join(scratch, "store");
    mkdirSync(path.join(store, "ms"), { recursive: true });
    writeFileSync(path.join(store, "ms", "index.js"), "");
    link(["node_modules"], store);
    expect(admitted(path.join(root, "node_modules", "ms", "index.js"))).toBe("POLICY_DENIED");
  });

  it("are none without a workspace, and none before the project is active", () => {
    link(["node_modules", "shared"], path.join(root, "packages", "shared"));
    const inside = file("node_modules", "ms", "index.js");
    expect(admitted(inside, false)).toBe("POLICY_DENIED");
    expect(() =>
      admitLocation(
        pathToFileURL(inside).href,
        {
          projectRoot: project,
          installedRuntimeRoot: path.join(scratch, "runtime"),
          workspaceRoot: root,
        },
        "bootstrap",
      ),
    ).toThrow("outside the admitted project root");
  });
});

describe("workspaceRoot in the worker's start packet", () => {
  const packet = (workspaceRoot?: unknown): BootstrapPacket =>
    ({
      schema: "omega-studio-bootstrap/v1",
      generation: 1,
      admittedRoots: ["/shop/packages/agent", "/opt/omega"],
      installedRuntimeDir: "/opt/omega",
      permittedStartupTokens: [],
      hookFreeze: true,
      inspect: false,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    }) as BootstrapPacket;

  it.skipIf(process.platform === "win32")(
    "travels last, only when there is one, and must lie above the project",
    () => {
      expect(decodeBootstrapArgument(encodeBootstrapArgument(packet("/shop"))).workspaceRoot).toBe(
        "/shop",
      );
      expect(Object.keys(decodeBootstrapArgument(encodeBootstrapArgument(packet())))).toEqual([
        "schema",
        "generation",
        "admittedRoots",
        "installedRuntimeDir",
        "permittedStartupTokens",
        "hookFreeze",
        "inspect",
      ]);
      for (const wrong of [
        "/other",
        "/shop/packages/agent",
        "/shop/packages/agent/src",
        "shop",
        "/shop/../shop",
        "",
        null,
        1,
        ["/shop"],
      ]) {
        expect(() => validateBootstrapPacketShape(packet(wrong)), JSON.stringify(wrong)).toThrow(
          "workspaceRoot must be",
        );
      }
      expect(() => validateBootstrapPacketShape({ ...packet("/shop"), more: 1 })).toThrow(
        "unknown fields",
      );
      expect(() =>
        validateBootstrapPacketShape({ ...packet("/"), admittedRoots: ["/opt/omega"] }),
      ).toThrow("workspaceRoot must be");
    },
  );
});
