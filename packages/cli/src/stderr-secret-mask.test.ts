import { afterEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";

// The bin runs every command inside withSecretsMaskedOnStderr (runMain in cli-main.ts): a string written to standard
// error passes through core's free-text secret redactor on the way out, so a refusal that quotes a key typed in the
// wrong place (`omega completions <key>`, an os verb, a provider warning) does not print it.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";
/** Read through the module namespace, so this file also compiles where cli-main.ts does not export it yet (the red commit). */
const withSecretsMaskedOnStderr = (cliMain as unknown as { readonly withSecretsMaskedOnStderr: <T>(run: () => Promise<T>) => Promise<T> }).withSecretsMaskedOnStderr;

type Written = { readonly chunk: unknown; readonly rest: readonly unknown[] };

/** Replaces process.stderr.write with a recorder for the duration of `body`, then puts the original back. */
async function recordingStderr(body: (written: Written[]) => Promise<void>, returns = true): Promise<void> {
  const original = process.stderr.write;
  const written: Written[] = [];
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    written.push({ chunk, rest });
    const callback = rest.find((part) => typeof part === "function") as (() => void) | undefined;
    callback?.();
    return returns;
  }) as typeof process.stderr.write;
  try {
    await body(written);
  } finally {
    process.stderr.write = original;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("standard error is masked while the bin runs a command", () => {
  it("masks the value of a credential-named environment variable, though it has no known shape", async () => {
    vi.stubEnv("OMEGA_TEST_SERVICE_TOKEN", "correct-horse-battery-staple");
    await recordingStderr(async (written) => {
      await withSecretsMaskedOnStderr(async () => {
        process.stderr.write("Unknown shell: correct-horse-battery-staple.\n");
      });
      const text = written.map((entry) => String(entry.chunk)).join("");
      expect(text).not.toContain("correct-horse-battery-staple");
      expect(text).toContain("Unknown shell: ");
    });
  });

  it("masks a key in a string chunk and keeps the rest of the line", async () => {
    await recordingStderr(async (written) => {
      await withSecretsMaskedOnStderr(async () => {
        process.stderr.write(`Unknown shell: ${KEY}. Supported: bash, zsh, fish.\n`);
      });
      const text = written.map((entry) => String(entry.chunk)).join("");
      expect(text).not.toContain(KEY);
      expect(text).toContain("Unknown shell: ");
      expect(text).toContain(". Supported: bash, zsh, fish.\n");
    });
  });

  it("passes ordinary text, a commit SHA, a UUID and a path through unchanged", async () => {
    const lines = [
      "omega runs: no run run-42 in .omega/runs.json\n",
      "at commit 4808f4f21d448be90a9c11a8a993e81c92ff0aa1\n",
      "trace 3f2b8a8e-6c1d-4f7a-9b2e-0d4c5e6f7a8b\n",
      "wrote ./packages/cli/dist/index.js and /tmp/omega-x/a_b-c.json\n"
    ];
    await recordingStderr(async (written) => {
      await withSecretsMaskedOnStderr(async () => {
        for (const line of lines) process.stderr.write(line);
      });
      expect(written.map((entry) => entry.chunk)).toEqual(lines);
    });
  });

  it("a 1 MB write of ordinary text arrives whole", async () => {
    const big = "the quick brown fox jumps over the lazy dog 0123 ".repeat(21_400);
    expect(big.length).toBeGreaterThan(1_000_000);
    await recordingStderr(async (written) => {
      const started = performance.now();
      await withSecretsMaskedOnStderr(async () => {
        process.stderr.write(big);
      });
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(written).toHaveLength(1);
      expect(written[0]!.chunk).toBe(big);
    });
  });

  it("passes a Buffer through unchanged and keeps the encoding, the callback and the return value", async () => {
    const bytes = Buffer.from("raw bytes\n");
    let called = 0;
    await recordingStderr(async (written) => {
      let returned: boolean | undefined;
      await withSecretsMaskedOnStderr(async () => {
        process.stderr.write(bytes);
        returned = process.stderr.write(`key ${KEY}\n`, "utf8", () => {
          called += 1;
        });
      });
      expect(written[0]!.chunk).toBe(bytes);
      expect(written[1]!.rest[0]).toBe("utf8");
      expect(String(written[1]!.chunk)).not.toContain(KEY);
      expect(called).toBe(1);
      expect(returned).toBe(false);
    }, false);
  });

  it("puts the original write back after the command, also when it throws", async () => {
    await recordingStderr(async () => {
      const before = process.stderr.write;
      await withSecretsMaskedOnStderr(async () => {
        expect(process.stderr.write).not.toBe(before);
      });
      expect(process.stderr.write).toBe(before);
      await expect(withSecretsMaskedOnStderr(async () => {
        throw new Error("boom");
      })).rejects.toThrow("boom");
      expect(process.stderr.write).toBe(before);
    });
  });
});
