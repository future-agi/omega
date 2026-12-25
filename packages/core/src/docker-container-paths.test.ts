/**
 * A container names its workspace by its own path on every host. The first part gives the path rules of each system to the
 * function itself, whatever system runs the test. The second asks a `DockerSandbox` by the rules of the system it runs on.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containerPathOnHost, MISSING } from "./docker-container-paths.js";
import { DockerSandbox } from "./sandbox.js";

const WINDOWS = { name: "Windows", rules: path.win32, root: "C:\\Users\\me\\ws" };
const POSIX = { name: "Linux and macOS", rules: path.posix, root: "/home/me/ws" };

/** Asks with links at these places of the workspace, written as the system writes them. */
function ask(
  system: typeof WINDOWS | typeof POSIX,
  resolved: string,
  links: Record<string, string> = {},
  containerRoot = "/workspace",
): Promise<string | undefined> {
  const { rules, root } = system;
  const linked = new Map(
    Object.entries(links).map(([at, target]) => [
      rules.join(root, at),
      target.replaceAll("/", rules.sep),
    ]),
  );
  return containerPathOnHost(
    resolved,
    root,
    containerRoot,
    async (place) => linked.get(place) ?? (place.includes("missing") ? MISSING : undefined),
    rules,
  );
}

describe("the host place of a container path", () => {
  const cases: [named: string, place: string | undefined][] = [
    ["/workspace/keys/value.txt", "keys/value.txt"],
    ["/workspace", ""],
    ["/workspace/open/../keys/value.txt", "keys/value.txt"],
    ["/proc/self/root/workspace/keys", "keys"],
    ["/workspace/in/value.txt", "keys/value.txt"],
    ["/workspace/open/up/value.txt", "keys/value.txt"],
    ["/workspace/missing/in/value.txt", "missing/in/value.txt"],
    ["/workspaces/keys", undefined],
    ["/etc/hosts", undefined],
    ["/", undefined],
  ];
  const links = { in: "/workspace/keys", "open/up": "../keys" };
  const expected = (system: typeof WINDOWS | typeof POSIX, place: string | undefined) =>
    place === undefined ? undefined : system.rules.join(system.root, place);

  it.each(cases)("Linux and macOS: %s", async (named, place) => {
    expect(await ask(POSIX, named, links)).toBe(expected(POSIX, place));
  });
  // `path.resolve` gives a path that starts with `/` the drive of the process, and one that starts with `//` none.
  it.each(["C:", "D:", "", "\\"])("Windows, with %j before it", async (before) => {
    for (const [named, place] of cases) {
      const resolved = before + named.replaceAll("/", "\\");
      expect(await ask(WINDOWS, resolved, links), resolved).toBe(expected(WINDOWS, place));
    }
  });
  it.each([WINDOWS, POSIX])(
    "$name: the host's own spelling of a workspace path",
    async (system) => {
      const { rules, root } = system;
      expect(await ask(system, root)).toBe(rules.join(root));
      expect(await ask(system, rules.join(root, "in", "value.txt"), links)).toBe(
        rules.join(root, "keys", "value.txt"),
      );
      expect(await ask(system, `${root}s${rules.sep}keys`)).toBeUndefined();
    },
  );
  it.each([WINDOWS, POSIX])(
    "$name: another place of the workspace in the container",
    async (system) => {
      const { rules, root } = system;
      const at = (named: string) => rules.join(rules.sep, named);
      expect(await ask(system, at("srv/app/keys"), {}, "/srv/app")).toBe(rules.join(root, "keys"));
      expect(await ask(system, at("workspace/keys"), {}, "/srv/app")).toBeUndefined();
      expect(await ask(system, at("keys"), {}, "/")).toBe(rules.join(root, "keys"));
    },
  );
});

describe("a Docker command that names a protected place by its path in the container", () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function inspected(rule: string, protects: string, line: string) {
    const above = await mkdtemp(path.join(tmpdir(), "omega-container-paths-"));
    made.push(above);
    const root = path.join(above, "ws");
    for (const file of ["keys/value.txt", "open/x.txt", "sub/deep/.env", "sub/.git/config"]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "fixture\n");
    }
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: path.join(above, "never-created-docker"),
      antiLeak: { [rule]: [protects] },
    } as never);
    return sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
  }

  it.each([
    ["forbiddenPaths", "keys", "cat keys/value.txt"],
    ["forbiddenPaths", "keys", "cat /workspace/keys/value.txt"],
    ["forbiddenPaths", "keys", "cat //workspace/keys/value.txt"],
    ["forbiddenPaths", "keys", "cat /workspace/open/../keys/value.txt"],
    ["forbiddenPaths", "keys", "cat /workspace/key*/value.txt"],
    ["forbiddenPaths", "keys", "cd /workspace/keys && cat value.txt"],
    ["forbiddenPaths", "keys", "tar -C /workspace/keys -cf - value.txt"],
    ["forbiddenNames", ".env", "cat /workspace/sub/deep/.env"],
    ["forbiddenNames", ".env", "cd /workspace/sub && cat deep/.env"],
    ["readOnlyNames", ".git", "rm /workspace/sub/.git/config"],
    ["readOnlyNames", ".git", "mv /workspace/sub/.git /workspace/x"],
  ])("%s [%s] refuses %s", async (rule, protects, line) => {
    expect((await inspected(rule, protects, line)).refusal).toMatch(
      /protected path|read-only path/,
    );
  });
  it.each([
    ["forbiddenPaths", "keys", "cat /workspace/open/x.txt"],
    ["forbiddenPaths", "keys", "cat /etc/hosts"],
    ["forbiddenNames", ".env", "cat /workspace/open/x.txt"],
    ["readOnlyNames", ".git", "cat /workspace/sub/.git/config"],
  ])("%s [%s] allows %s", async (rule, protects, line) => {
    expect(await inspected(rule, protects, line)).toEqual({ unresolved: [] });
  });
});
