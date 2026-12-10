import { describe, expect, it } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { COMPUTER_FILE_TRANSFER_SCRIPT, COMPUTER_WRITE_FILE_SCRIPT, ComputerFileTransferError } from "./file-transfer.js";

/** A runner that answers the ready probe, then rejects any file transfer or write: the command may have run, and renamed, before the rejection. */
function rejectingDesktop(): DockerDesktop {
  const runner: CommandRunner = async (argv) => {
    if (argv.includes(COMPUTER_FILE_TRANSFER_SCRIPT) || argv.includes(COMPUTER_WRITE_FILE_SCRIPT)) throw new Error("the runner lost the reply");
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    return ok;
  };
  return new DockerDesktop({ name: "omega-cu-test", runner, readyPollMs: 1 });
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return error instanceof ComputerFileTransferError ? error.reason : `other: ${String(error)}`; }
  return "resolved";
}

describe("DockerDesktop when the runner rejects a file command after a possible rename", () => {
  it("reports an upload as unconfirmed", async () => {
    const desktop = rejectingDesktop();
    await desktop.start();
    expect(await reasonOf(desktop.uploadFile("a.bin", Uint8Array.from([1, 2, 3])))).toBe("unconfirmed");
  });

  it("leaves a download as failed", async () => {
    const desktop = rejectingDesktop();
    await desktop.start();
    expect(await reasonOf(desktop.downloadFile("a.bin"))).toBe("failed");
  });

  it("leaves writeFile as its own write failure", async () => {
    const desktop = rejectingDesktop();
    await desktop.start();
    expect(await reasonOf(desktop.writeFile("/home/omega/a.txt", "x"))).toMatch(/^(?:failed|other: Error: .*)$/u);
  });
});
