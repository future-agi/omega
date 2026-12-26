import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dockerNetworkWord } from "./docker-network-word.js";
import { DockerSandbox, LocalSandbox, type SandboxRunCommand } from "./index.js";

/** What `docker create` is told about the network. The Docker program is a stand-in file that never runs. */

let dir: string;
const warned = vi.fn();
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-docker-network-")));
  writeFileSync(path.join(dir, "docker"), "#!/bin/sh\nexit 99\n");
  chmodSync(path.join(dir, "docker"), 0o755);
  warned.mockReset();
  vi.spyOn(process, "emitWarning").mockImplementation(warned);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const sandbox = (
  network?: unknown,
  rest: { readonly dockerNetwork?: string } = {},
): DockerSandbox =>
  new DockerSandbox({
    ...rest,
    mode: "docker",
    image: "unused:test",
    root: dir,
    dockerExecutable: path.join(dir, "docker"),
    ...(network === undefined ? {} : { network: network as "none" }),
  });

async function networkOf(network?: unknown): Promise<string | undefined> {
  let args: readonly string[] = [];
  vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(async (command: SandboxRunCommand) => {
    const [asked] = command.args ?? [];
    const answer = { stdout: "", timedOut: false, timeoutMs: 5_000 };
    if (asked === "container")
      return { ...answer, exitCode: 1, stderr: "Error: No such container: stand-in" };
    if (asked !== "create") return { ...answer, exitCode: 0, stderr: "" };
    args = command.args ?? [];
    throw new Error("the stand-in stops here");
  });
  await sandbox(network)
    .run({ command: "true" })
    .catch(() => undefined);
  expect(args).toContain("--network");
  return args[args.indexOf("--network") + 1];
}

describe.skipIf(process.platform === "win32")("the network of a Docker sandbox", () => {
  it.each([
    [undefined, "bridge"],
    ["full", "bridge"],
    ["Full", "bridge"],
    ["none", "none"],
    [" NONE", "none"],
  ])(
    "%j gives the container %s, without a warning",
    async (network, given) => {
      expect(await networkOf(network)).toBe(given);
      expect(warned).not.toHaveBeenCalled();
    },
    20_000,
  );

  it.each(["nothing", "off", "bridge", "", 0, false, {}])(
    "%j is no word of this setting, so the container gets no network",
    async (network) => {
      expect(await networkOf(network)).toBe("none");
    },
    20_000,
  );

  it("one warning names the value, what the container gets and the words", () => {
    for (const _again of [1, 2, 3]) expect(dockerNetworkWord("offline")).toBe("none");
    expect(warned).toHaveBeenCalledTimes(1);
    expect(warned.mock.calls[0]?.[0]).toBe(
      'Docker sandbox network is "offline", which Omega does not know, so the container gets no network. Write "full" or "none".',
    );
  });

  it("beside a named Docker network the error says which word counts as none", () => {
    expect(() => sandbox("bridge", { dockerNetwork: "mine" })).toThrow(
      "cannot be combined with network 'none'. The network is \"bridge\", which counts as 'none': leave it out.",
    );
    expect(() => sandbox("none", { dockerNetwork: "mine" })).toThrow(/with network 'none'\.$/u);
    expect(() => sandbox("full", { dockerNetwork: "mine" })).not.toThrow();
  });

  it('"egress" is refused in any case', () => {
    expect(() => sandbox("egress")).toThrow("'egress' is refused");
    expect(() => sandbox("Egress")).toThrow("'egress' is refused");
  });
});
