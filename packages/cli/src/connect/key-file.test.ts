import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { providerKeyFileNames, readProviderKeyFile } from "./key-file.js";

/**
 * The key-file READER, isolated. Everything here runs against a mktemp dir standing in for the
 * omega home — the real `~/.omega` is never touched (the dir is injected, never resolved from
 * the environment).
 */
describe("providerKeyFileNames", () => {
  it("names <id>.key first, then <id>-<alias>.key for each alias", () => {
    expect(providerKeyFileNames("openrouter")).toEqual(["openrouter.key"]);
    expect(providerKeyFileNames("qwen", ["dashscope", "alibaba", "tongyi"])).toEqual([
      "qwen.key",
      "qwen-dashscope.key",
      "qwen-alibaba.key",
      "qwen-tongyi.key"
    ]);
  });

  it("refuses a provider id or alias that is not a safe path segment", () => {
    expect(providerKeyFileNames("../escape")).toEqual([]);
    expect(providerKeyFileNames("qwen", ["../escape", "dash scope"])).toEqual(["qwen.key"]);
  });
});

describe("readProviderKeyFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-keyfile-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads <dir>/<provider>.key with trailing-whitespace tolerance", async () => {
    writeFileSync(path.join(dir, "openrouter.key"), "  sk-or-CANARY-trim \n\n");
    await expect(readProviderKeyFile(dir, "openrouter")).resolves.toBe("sk-or-CANARY-trim");
  });

  it("resolves an alias-suffixed file (qwen-dashscope.key) for the provider", async () => {
    writeFileSync(path.join(dir, "qwen-dashscope.key"), "sk-dashscope-CANARY\n");
    await expect(
      readProviderKeyFile(dir, "qwen", ["dashscope", "alibaba", "tongyi"])
    ).resolves.toBe("sk-dashscope-CANARY");
  });

  it("prefers <id>.key over an alias-suffixed file", async () => {
    writeFileSync(path.join(dir, "qwen.key"), "sk-plain\n");
    writeFileSync(path.join(dir, "qwen-dashscope.key"), "sk-aliased\n");
    await expect(readProviderKeyFile(dir, "qwen", ["dashscope"])).resolves.toBe("sk-plain");
  });

  it("returns undefined when no candidate exists, is empty, or is not a regular file", async () => {
    await expect(readProviderKeyFile(dir, "openrouter")).resolves.toBeUndefined();
    writeFileSync(path.join(dir, "groq.key"), "   \n");
    await expect(readProviderKeyFile(dir, "groq")).resolves.toBeUndefined();
    mkdirSync(path.join(dir, "xai.key"));
    await expect(readProviderKeyFile(dir, "xai")).resolves.toBeUndefined();
  });

  it("ignores an oversized file (a credential file is a single key, not a document)", async () => {
    writeFileSync(path.join(dir, "mistral.key"), `sk-${"x".repeat(20_000)}`);
    await expect(readProviderKeyFile(dir, "mistral")).resolves.toBeUndefined();
  });

  it("never throws and never carries file content into a failure", async () => {
    // Unreadable-as-directory ENOENT-ish cases resolve to undefined, silently.
    await expect(readProviderKeyFile(path.join(dir, "does-not-exist"), "openrouter")).resolves.toBeUndefined();
  });
});
