import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import { createMachineDesktop } from "./machine-desktop.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

describe("desktop UX round 4: the terminal prompt shows no workspace or container id", () => {
  it("sets a prompt with no folder, host or user escape, after the distribution's own bashrc", () => {
    const dockerfile = read("docker/computer-use/Dockerfile");
    const line = dockerfile.split("\n").find((entry) => entry.includes(".bashrc") && entry.includes("PS1"));
    expect(line).toBeDefined();
    const prompt = /PS1='([^']*)'/u.exec(line ?? "")?.[1] ?? "";
    expect(prompt).not.toBe("");
    // \W and \w print the folder (the workspace id); \h, \H and \u print the container id or the user.
    expect(prompt).not.toMatch(/\\[WwhHu]/u);
    expect(prompt).toMatch(/\\\$\s*$/u);
  });
});

describe("desktop UX round 4: a root desktop is refused with the typed reason", () => {
  it.each(["root", "0", "0:0", "0:1000", ""])("refuses user %j with reason root_user_refused and the one-clause why", async (user) => {
    const error = await createMachineDesktop({ image: "i", user }).then(
      () => undefined,
      (cause: unknown) => cause as Error & { reason?: string }
    );
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error?.reason).toBe("root_user_refused");
    expect(error?.message).toContain("A desktop runs as a non-root user so the agent cannot change the machine");
    expect(error?.message).toMatch(/non-root user/u);
  });
});
