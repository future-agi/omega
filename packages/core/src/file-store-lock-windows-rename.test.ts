import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFileStoreLock } from "./file-store-lock.js";

const fsHook = vi.hoisted(() => ({
  beforeRename: undefined as ((source: unknown, target: unknown) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await fsHook.beforeRename?.(...args);
      return actual.rename(...args);
    },
  };
});

function errorWithCode(code: string) {
  return Object.assign(new Error(`simulated rename ${code}`), { code });
}

/** Exercise the Windows error-handling branch; the filesystem remains the host filesystem. */
async function onPlatform<T>(platform: NodeJS.Platform, operation: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return await operation();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

describe("file-store lock acquisition rename errors", () => {
  let dir: string;
  let file: string;
  let lock: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-fsl-rename-"));
    file = path.join(dir, "store.json");
    lock = `${file}.lock`;
  });
  afterEach(async () => {
    fsHook.beforeRename = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["EPERM", "EBUSY", "EACCES"])(
    "retries Windows %s after the competing directory is already gone",
    async (code) => {
      let attempts = 0;
      fsHook.beforeRename = async (_source, target) => {
        if (target !== lock || ++attempts !== 1) return;
        // Another holder appeared after the existence check, then left before error handling.
        await mkdir(lock);
        await writeFile(
          path.join(lock, "owner.json"),
          JSON.stringify({ pid: process.pid, token: "other" }),
        );
        await rm(lock, { recursive: true });
        throw errorWithCode(code);
      };
      const operation = vi.fn(async () => {
        const owner = JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8"));
        expect(owner.token).not.toBe("other");
        return 42;
      });
      await expect(
        onPlatform("win32", () => withFileStoreLock(file, "test", operation)),
      ).resolves.toBe(42);
      expect(attempts).toBe(2);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it.each(["EPERM", "EBUSY", "EACCES"])(
    "does not hide persistent Windows %s errors or leave staging directories",
    async (code) => {
      let attempts = 0;
      const error = errorWithCode(code);
      fsHook.beforeRename = async (_source, target) => {
        if (target === lock) {
          attempts += 1;
          throw error;
        }
      };
      const operation = vi.fn(async () => undefined);
      await expect(
        onPlatform("win32", () => withFileStoreLock(file, "test", operation)),
      ).rejects.toBe(error);
      expect(attempts).toBe(3);
      expect(operation).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it("waits for a competing Windows lock without overwriting its owner record", async () => {
    let attempts = 0;
    let signal!: () => void;
    const appeared = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const other = JSON.stringify({
      pid: process.pid,
      token: "other",
      createdAt: new Date().toISOString(),
    });
    fsHook.beforeRename = async (_source, target) => {
      if (target !== lock || ++attempts !== 1) return;
      await mkdir(lock);
      await writeFile(path.join(lock, "owner.json"), other);
      signal();
      throw errorWithCode("EPERM");
    };
    const operation = vi.fn(async () => undefined);
    let failure: unknown;
    const pending = onPlatform("win32", () => withFileStoreLock(file, "test", operation)).catch(
      (error) => {
        failure = error;
      },
    );
    await appeared;
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await readFile(path.join(lock, "owner.json"), "utf8")).toBe(other);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      await rm(lock, { recursive: true });
      await pending;
    }
    expect(failure).toBeUndefined();
    expect(operation).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not spend extra retry time once the acquisition deadline has passed", async () => {
    let attempts = 0;
    const error = errorWithCode("EPERM");
    fsHook.beforeRename = async (_source, target) => {
      if (target !== lock) return;
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 110));
      throw error;
    };
    const operation = vi.fn(async () => undefined);
    vi.stubEnv("OMEGA_FILE_STORE_LOCK_TIMEOUT_MS", "100");
    try {
      await expect(
        onPlatform("win32", () => withFileStoreLock(file, "test", operation)),
      ).rejects.toBe(error);
      expect(attempts).toBe(1);
      expect(operation).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not retry a non-Windows permission error when the target is absent", async () => {
    let attempts = 0;
    const error = errorWithCode("EPERM");
    fsHook.beforeRename = async (_source, target) => {
      if (target === lock) {
        attempts += 1;
        throw error;
      }
    };
    const operation = vi.fn(async () => undefined);
    await expect(
      onPlatform("linux", () => withFileStoreLock(file, "test", operation)),
    ).rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(operation).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });
});
