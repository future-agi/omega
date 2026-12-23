import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refuse = vi.hoisted(() => ({ codes: [] as string[], calls: 0 }));
function refusal(): Error | undefined {
  refuse.calls += 1;
  const code = refuse.codes.shift();
  return code === undefined
    ? undefined
    : Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
}
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      const error = refusal();
      if (error) throw error;
      actual.renameSync(from, to);
    },
  };
});
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const error = refusal();
      if (error) throw error;
      await actual.rename(from, to);
    },
  };
});

import { writeChatConfigFileAtomically } from "./chat/config.js";
import { replaceFile, replaceFileSync } from "./replace-file.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const on = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { ...platform, value });

describe("replacing a file that another program has open", () => {
  let dir: string;
  let file: string;
  let temporary: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-replace-"));
    file = path.join(dir, "settings.json");
    temporary = `${file}.tmp`;
    writeFileSync(file, "old");
    writeFileSync(temporary, "new");
    refuse.codes = [];
    refuse.calls = 0;
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const forms = [
    [
      "replaceFileSync",
      async () => {
        replaceFileSync(temporary, file);
      },
    ],
    ["replaceFile", () => replaceFile(temporary, file)],
  ] as const;

  it.each(forms)("%s tries again on Windows until the file is free", async (_name, replace) => {
    on("win32");
    refuse.codes = ["EPERM", "EBUSY", "EACCES"];
    await replace();
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(refuse.calls).toBe(4);
  });

  it.each(forms)("%s throws the refusal itself when it stays", async (_name, replace) => {
    on("win32");
    refuse.codes = Array.from({ length: 1_000 }, () => "EPERM");
    const start = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => start + refuse.calls * 300);
    await expect(replace()).rejects.toMatchObject({ code: "EPERM" });
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  it.each(forms)(
    "%s asks once for another error, and once on other systems",
    async (_name, replace) => {
      on("win32");
      refuse.codes = ["ENOENT"];
      await expect(replace()).rejects.toMatchObject({ code: "ENOENT" });
      on("linux");
      refuse.codes = ["EPERM"];
      await expect(replace()).rejects.toMatchObject({ code: "EPERM" });
      expect(refuse.calls).toBe(2);
    },
  );

  it("the chat settings are saved although the file was open for a moment", () => {
    on("win32");
    refuse.codes = ["EPERM"];
    writeChatConfigFileAtomically(file, { model: "m" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ model: "m" });
  });

  it.runIf(platform.value === "win32")(
    "a reader really keeps Windows from replacing the file, and the wait outlasts it",
    async () => {
      const reader = openSync(file, "r");
      setTimeout(() => closeSync(reader), 100);
      await replaceFile(temporary, file);
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(refuse.calls).toBeGreaterThan(1);
    },
  );
});
