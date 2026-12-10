import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, runMain } from "./cli-main.js";
import { releaseCommand } from "./release-command.js";

// Audit L13-F01 narrow (decision D10 (b), decision D4): a mistyped or `=`-joined flag on the commands that gate a
// release was ignored. `omega run --polcy release` and `omega run --policy=release` ran without the release contract
// gate and printed `Echo: hi` with rc 0; `omega release create --polcy release` reported `ready` under the
// `development` policy (verifier f01-policy-eq, f01-release-polcy). Now an unknown flag exits 2 naming the nearest
// flag, and the `--flag=value` form is the flag. The refusal is R1-cli-B's strict-flags.ts one (`unknown flag --x (did
// you mean --y?).`, on stderr, and the command returns 2), printed exactly once.

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** A spec whose handoff names no agent, which the `release` contract policy refuses and `development` allows. */
async function specFile(): Promise<{ readonly dir: string; readonly spec: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-strict-flags-"));
  dirs.push(dir);
  const spec = path.join(dir, "omega.agent.json");
  await writeFile(spec, JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "echo", handoffs: ["human-reviewer"] }));
  return { dir, spec };
}

/** Captures process.stderr, where `refuseStrictFlags` writes a refusal without --json. */
function captureStderr(): { readonly text: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (chunks.push(String(chunk)), true));
  return { text: () => chunks.join("") };
}

/** How many times `needle` occurs in `text`. */
const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

function captureStdout(): { readonly text: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join("") };
}

function releaseIo(): { readonly io: Parameters<typeof releaseCommand>[1]; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    io: { stdout: { write: (chunk: string) => (chunks.push(chunk), true) } as never, stdin: process.stdin },
    text: () => chunks.join("")
  };
}

describe("omega run refuses unknown flags and honours --flag=value (L13-F01)", () => {
  it("applies the release contract gate for --policy release (control)", async () => {
    const { spec } = await specFile();
    captureStdout();
    await expect(main(["run", "--spec", spec, "--input", "hi", "--policy", "release"])).rejects.toThrow(/contract policy 'release' failed/i);
  });

  it("applies the gate for --policy=release", async () => {
    const { spec } = await specFile();
    const out = captureStdout();
    await expect(main(["run", "--spec", spec, "--input", "hi", "--policy=release"])).rejects.toThrow(/contract policy 'release' failed/i);
    expect(out.text()).not.toContain("Echo: hi");
  });

  it("refuses --polcy with exit 2 and names --policy, before anything runs", async () => {
    const { spec } = await specFile();
    const out = captureStdout();
    const stderr = captureStderr();
    await runMain(["run", "--spec", spec, "--input", "hi", "--polcy", "release"]);
    expect(process.exitCode).toBe(2);
    expect(occurrences(stderr.text(), "omega run: unknown flag --polcy (did you mean --policy?).")).toBe(1);
    expect(out.text()).not.toContain("Echo: hi");
  });
});

describe("omega release refuses unknown flags and honours --flag=value (L13-F01)", () => {
  it("refuses release create --polcy release with a did-you-mean, writing no release", async () => {
    const { dir, spec } = await specFile();
    const { io, text } = releaseIo();
    const stderr = captureStderr();
    await expect(releaseCommand(["create", "--spec", spec, "--store", path.join(dir, "releases.json"), "--polcy", "release"], io)).resolves.toBe(2);
    expect(occurrences(stderr.text(), "omega release create: unknown flag --polcy (did you mean --policy?).")).toBe(1);
    expect(text()).toBe("");
  });

  it("evaluates release create --policy=release under the release policy", async () => {
    const { dir, spec } = await specFile();
    const { io, text } = releaseIo();
    await releaseCommand(["create", "--spec", spec, "--store", path.join(dir, "releases.json"), "--policy=release"], io);
    expect(text()).toContain("Policy: release");
    expect(text()).not.toMatch(/^Omega release: ready/m);
  });

  it("refuses a boolean flag given a value and a value flag given none", async () => {
    const { dir, spec } = await specFile();
    const { io, text } = releaseIo();
    const stderr = captureStderr();
    await expect(releaseCommand(["create", "--spec", spec, "--store", path.join(dir, "r.json"), "--json=false"], io)).resolves.toBe(2);
    expect(occurrences(stderr.text(), "omega release create: --json takes no value (got --json=false).")).toBe(1);
    await expect(releaseCommand(["create", "--spec", spec, "--policy"], io)).resolves.toBe(2);
    expect(occurrences(stderr.text(), "omega release create: --policy needs a value.")).toBe(1);
    expect(text()).toBe("");
  });
});
