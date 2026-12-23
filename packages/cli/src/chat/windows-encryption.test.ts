import { beforeEach, describe, expect, it, vi } from "vitest";
import { isSealed, openSealedOnWindows, sealOnWindows } from "./windows-encryption.js";

// How the program is started and what is refused without it. private-file-windows.win32.test.ts uses the real one.
const probe = vi.hoisted(() => ({
  starts: [] as { file: string; args: readonly string[]; options: { env: object; cwd: string } }[],
  answer: { status: 0, stdout: Buffer.alloc(0) } as {
    status: number;
    stdout: Buffer;
    error?: Error;
  },
}));
vi.mock("node:child_process", () => ({
  spawnSync: (file: string, args: readonly string[], options: { env: object; cwd: string }) => {
    probe.starts.push({ file, args, options });
    return probe.answer;
  },
}));
vi.mock("./windows-access-rights.js", () => ({
  windowsSystemDirectory: () => "C:\\Windows\\System32",
}));

const blob = (flags: number): Buffer => {
  const bytes = Buffer.alloc(120, 7);
  Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex").copy(bytes);
  bytes.writeUInt32LE(flags, 40);
  return bytes;
};

describe("encryption by Windows", () => {
  beforeEach(() => {
    probe.starts = [];
    probe.answer = { status: 0, stdout: Buffer.alloc(0) };
  });

  it("starts Windows PowerShell by its full path, with no secret and no path in an argument", () => {
    probe.answer.stdout = blob(0);
    expect(sealOnWindows(Buffer.from("fixture-secret"))).toEqual(blob(0));
    const [start] = probe.starts;
    expect(start!.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(start!.args.join(" ")).not.toContain("fixture-secret");
    expect(start!.options).toMatchObject({
      cwd: "C:\\Windows\\System32",
      env: { SystemRoot: "C:\\Windows" },
    });
    expect(Object.keys(start!.options.env)).toEqual(["SystemRoot"]);
  });

  it("uses no cmdlet, so PowerShell never searches the installed modules for one", () => {
    sealOnWindows(Buffer.from("x"));
    openSealedOnWindows(blob(0));
    const scripts = probe.starts.map((start) => start.args.at(-1)!);
    expect(scripts).toHaveLength(2);
    for (const script of scripts) {
      expect(script.split("try {")[0]).toContain("$PSModuleAutoLoadingPreference = 'None'");
      expect(script).not.toMatch(/[a-z]-[a-z]/iu); // every cmdlet is named Verb-Noun
    }
  });

  it("reports nothing encrypted when the program fails or answers with something else", () => {
    probe.answer = { status: 3, stdout: blob(0) };
    expect(sealOnWindows(Buffer.from("x"))).toBeUndefined();
    probe.answer = { status: 0, stdout: Buffer.from("x") };
    expect(sealOnWindows(Buffer.from("x"))).toBeUndefined();
    probe.answer = { status: 0, stdout: blob(0), error: new Error("timeout") };
    expect(sealOnWindows(Buffer.from("x"))).toBeUndefined();
  });

  it("does not open what any account of the computer could have made", () => {
    probe.answer.stdout = Buffer.from("{}");
    expect(openSealedOnWindows(blob(4))).toBeUndefined();
    expect(openSealedOnWindows(blob(5))).toBeUndefined();
    expect(openSealedOnWindows(blob(0).subarray(0, 30))).toBeUndefined();
    expect(probe.starts).toEqual([]);
    expect(openSealedOnWindows(blob(0))?.toString()).toBe("{}");
  });

  it("knows an encrypted file by how it begins", () => {
    expect(isSealed(blob(0))).toBe(true);
    expect(isSealed(blob(0).subarray(0, 25))).toBe(true); // cut off: still not text
    expect(isSealed(Buffer.from("{}"))).toBe(false);
    expect(isSealed(Buffer.alloc(0))).toBe(false);
  });
});
