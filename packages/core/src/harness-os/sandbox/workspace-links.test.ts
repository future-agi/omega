import { describe, expect, it } from "vitest";
import { isImageInterpreter, linksThatLeave } from "./workspace-links.js";

const judge = (links: Record<string, string>, image = false): string[] =>
  [...linksThatLeave(links, image)].sort();

describe("which links stay inside the workspace", () => {
  it.each<[string, Record<string, string>]>([
    ["to a file next to it", { a: "b" }],
    ["to something that is missing", { "x/a": "missing/file" }],
    ["up and down again", { "x/y/a": "../../b/c" }],
    ["to the workspace itself", { "x/a": "..", b: "/workspace", c: "." }],
    ["to an absolute path inside", { "x/a": "/workspace/b//c/./d/../e" }],
    ["through other links", { a: "x/b", "x/b": "../c/d", c: "/workspace/x", "x/d": "../file" }],
    ["below a name that looks like a link's", { "node_modules/.bin/tool": "../tool/cli.js" }],
  ])("%s", (_label, links) => {
    expect(judge(links)).toEqual([]);
  });

  it.each<[string, Record<string, string>, string[]]>([
    ["above the workspace", { a: "../x", "b/c": "../../x" }, ["a", "b/c"]],
    [
      "above it and back in by its name",
      { a: "../workspace/x", b: "/workspace/../workspace/x" },
      ["a", "b"],
    ],
    [
      "an absolute path outside",
      { a: "/etc/passwd", b: "/workspace-other/x", c: "/", d: "//etc" },
      ["a", "b", "c", "d"],
    ],
    ["through a link that leaves", { a: "b/x", b: "/etc", c: "a" }, ["a", "b", "c"]],
    // `deep` leads to the root of the workspace, so `..` after it is above the workspace.
    [
      "up from where a link leads, not from where it is",
      { "x/y/deep": "../..", a: "x/y/deep/../z" },
      ["a"],
    ],
    ["in a circle", { a: "a", b: "c", c: "b", d: "b/x" }, ["a", "b", "c", "d"]],
    [
      "nowhere, or with a target no system takes",
      { a: "", b: "x\0y", c: "x".repeat(4_096) },
      ["a", "b", "c"],
    ],
  ])("leaves: %s", (_label, links, expected) => {
    expect(judge(links)).toEqual(expected);
  });

  it("follows 40 links after each other and no more, as Linux does", () => {
    const chain = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`l${index}`, `l${index + 1}`]),
      );
    expect(judge(chain(40))).toEqual([]);
    expect(judge(chain(41))).toEqual(["l0"]);
  });

  it("ends soon on links that are made to keep it busy", () => {
    const links: Record<string, string> = {};
    for (let index = 0; index < 20_000; index += 1)
      links[`l${index}`] = `${"x/".repeat(500)}${"../".repeat(500)}l${(index + 1) % 20_000}`;
    const started = performance.now();
    expect(linksThatLeave(links, false).size).toBe(20_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("keeps the interpreter links of a Python environment for a container only", () => {
    const environment = {
      "env/lib64": "lib",
      "env/bin/python": "python3",
      "env/bin/python3": "/usr/bin/python3",
      "env/bin/python3.12": "python3",
    };
    expect(judge(environment, true)).toEqual([]);
    expect(judge(environment)).toEqual(["env/bin/python", "env/bin/python3", "env/bin/python3.12"]);
    // It is the end of the way: nothing is reached through it.
    expect(judge({ python: "/usr/bin/python3", a: "python/../../../etc" }, true)).toEqual(["a"]);
  });

  it.each([
    "/usr/bin/python3",
    "/usr/bin/python",
    "/bin/python3",
    "/usr/local/bin/python3.12",
    "/usr/local/bin/python3.13t",
    "/opt/conda/bin/python3.11",
    "/opt/pypy/bin/pypy3",
    "/usr/bin/pypy3.10",
  ])("an interpreter of the image: %s", (target) => {
    expect(isImageInterpreter(target)).toBe(true);
  });

  it.each([
    "/etc/shadow",
    "/usr/bin/../../etc/shadow",
    "/usr/bin/python3/../../../etc/shadow",
    "/usr/bin//python3",
    "/usr/bin/python3/",
    "/usr/bin/python3\n",
    "/usr/bin/python3-config",
    "/usr/bin/python3.sh",
    "/usr/bin/sh",
    "/usr/sbin/python3",
    "/home/me/bin/python3",
    "/opt/../bin/python3",
    "/opt/a/b/bin/python3",
    "/opt/.hidden/bin/python3",
    "usr/bin/python3",
    "/proc/1/root/usr/bin/python3",
    "/tmp/bin/python3",
  ])("not an interpreter of the image: %s", (target) => {
    expect(isImageInterpreter(target)).toBe(false);
  });
});
