import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { DEFAULT_COMPUTER_USE_APPS } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { ComputerFileTransferError } from "./file-transfer.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";
import type { CommandRunner } from "./command-runner.js";

const dockerfile = readFileSync(new URL("../../../docker/computer-use/Dockerfile", import.meta.url), "utf8");
const bytes = new Uint8Array();

describe("desktop UX round 2", () => {
  it("gives the desktop user a short shell prompt through ~/.bashrc, appended after the distribution's own", () => {
    // printf's argument in the Dockerfile writes PS1='$ ' into the file (round 4: no folder name, which carries the workspace id)
    expect(dockerfile).toContain(`"PS1='\\$ '"`);
    expect(dockerfile).toMatch(/>>\s*\/home\/omega\/\.bashrc/);
    expect(dockerfile.indexOf("useradd")).toBeLessThan(dockerfile.indexOf("PS1="));
  });

  it("opens the terminal at 100x30 with its fixed title and no title changes", () => {
    expect(DEFAULT_COMPUTER_USE_APPS.terminal).toEqual(["xterm", "-T", "Terminal", "-geometry", "100x30", "-xrm", "XTerm*allowTitleOps: false"]);
  });

  it.each(["docker", "sandbox"] as const)("%s: a missing file's error names the path the caller asked for and no host path", async (kind) => {
    let desktop: DockerDesktop | SandboxComputerDesktop;
    if (kind === "docker") {
      const runner: CommandRunner = async (argv) => {
        if (argv[1] === "run") return { code: 0, stdout: new TextEncoder().encode("a".repeat(64)), stderr: "", timedOut: false };
        if (argv.includes("test")) return { code: 0, stdout: bytes, stderr: "", timedOut: false };
        return { code: 13, stdout: bytes, stderr: "", timedOut: false };
      };
      desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    } else {
      const exec: SandboxExec = async (command) => command === "xdotool"
        ? { exitCode: 0, stdout: new TextEncoder().encode("1 1\n"), stderr: "" }
        : { exitCode: 13, stdout: bytes, stderr: "" };
      desktop = new SandboxComputerDesktop({ exec });
    }
    await desktop.start();
    const error = await desktop.downloadFile!("walk/missing.txt").then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect((error as ComputerFileTransferError).reason).toBe("not_found");
    expect((error as Error).message).toBe("walk/missing.txt was not found in the desktop workspace; upload it first with uploadFile");
    expect((error as Error).message).not.toMatch(/\/home\/|\/tmp\//);
  });

  it("refuses a container-kind provider with a typed error whose reason is provider_cannot_host_desktop", () => {
    const provider = { kind: "container" } as never;
    const error = (() => { try { sandboxExecFromProvider(provider, {} as never); } catch (cause) { return cause as Error & { reason?: string }; } return undefined; })();
    expect(error).toBeInstanceOf(Error);
    expect(error?.name).toBe("ComputerDesktopError");
    expect(error?.reason).toBe("provider_cannot_host_desktop");
    expect(error?.message).toMatch(/^Use createMachineDesktop/);
    expect(error?.message).toMatch(/new container for each command/);
  });
});
