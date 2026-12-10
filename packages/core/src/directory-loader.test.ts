import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as DirectoryModule from "./directory-loader.js";
import type { DirectoryLoaderOptions } from "./directory-loader.js";
import type { LoadedDocument } from "./document-loaders.js";

const modulePath = "./directory-loader.js";
const loaded: Partial<typeof DirectoryModule> = await import(/* @vite-ignore */ modulePath).catch(() => ({}));
function lib(): typeof DirectoryModule {
  if (loaded.loadDirectory === undefined) throw new Error("the directory-loader module is not available");
  return loaded as typeof DirectoryModule;
}
const loadDirectory: typeof DirectoryModule.loadDirectory = (dir, options) => lib().loadDirectory(dir, options);
const iterateDirectory: typeof DirectoryModule.iterateDirectory = (dir, options) => lib().iterateDirectory(dir, options);

let root: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omega-dir-"));
  outside = await mkdtemp(join(tmpdir(), "omega-dir-outside-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

async function put(rel: string, text: string): Promise<void> {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, text);
}
const names = (docs: LoadedDocument[]): string[] => docs.map(d => String(d.metadata.fileName));
const reasons = (skipped: { path: string; reason: string }[]): string[] => skipped.map(s => `${s.path}:${s.reason}`);
async function failure(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a rejection");
}

describe("loadDirectory", () => {
  it("loads only the top level unless recursive is true", async () => {
    await put("a.txt", "alpha"); await put("sub/b.txt", "beta"); await put("sub/deep/c.md", "gamma");
    expect(names((await loadDirectory(root, { recursive: false })).documents)).toEqual(["a.txt"]);
    const all = await loadDirectory(root);
    expect(names(all.documents)).toEqual(["a.txt", "b.txt", "c.md"]);
    expect(all.documents.map(d => d.pageContent)).toEqual(["alpha", "beta", "gamma"]);
  });

  it("extensions filter and exclude globs apply, and excluded files are reported", async () => {
    await put("a.txt", "a"); await put("b.md", "b"); await put("skip/c.txt", "c"); await put("d.bin", "d");
    const result = await loadDirectory(root, { extensions: [".txt"], exclude: ["skip/**"] });
    expect(names(result.documents)).toEqual(["a.txt"]);
    expect(reasons(result.skipped)).toEqual(["b.md:unsupported_extension", "d.bin:unsupported_extension", "skip/c.txt:excluded"]);
    const files = await loadDirectory(root, { exclude: ["**/*.md", "d.*"] });
    expect(names(files.documents)).toEqual(["a.txt", "c.txt"]);
    expect(reasons(files.skipped)).toEqual(["b.md:excluded", "d.bin:excluded"]);
  });

  it("hidden files and folders are skipped unless includeHidden is true", async () => {
    await put(".secret.txt", "s"); await put(".git/config.txt", "g"); await put("a.txt", "a");
    const hidden = await loadDirectory(root);
    expect(names(hidden.documents)).toEqual(["a.txt"]);
    expect(reasons(hidden.skipped)).toEqual([".git:hidden", ".secret.txt:hidden"]);
    const shown = await loadDirectory(root, { includeHidden: true });
    expect(names(shown.documents)).toEqual(["config.txt", ".secret.txt", "a.txt"]);
  });

  it("maxFiles stops with too_many_files", async () => {
    await put("a.txt", "a"); await put("b.txt", "b"); await put("c.txt", "c");
    const error = await failure(loadDirectory(root, { maxFiles: 2 }));
    expect(error).toBeInstanceOf(lib().DirectoryLoaderError);
    expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("too_many_files");
    expect((await loadDirectory(root, { maxFiles: 3 })).documents).toHaveLength(3);
  });

  it("a per-extension loader override wins over the default map", async () => {
    await put("a.txt", "plain"); await put("b.log", "log line");
    const calls: string[] = [];
    const result = await loadDirectory(root, {
      loaders: {
        ".txt": async path => { calls.push(path); return [{ pageContent: "overridden", metadata: { custom: true } }]; },
        ".log": async () => [{ pageContent: "from log", metadata: {} }]
      }
    });
    expect(result.documents.map(d => d.pageContent)).toEqual(["overridden", "from log"]);
    expect(result.documents[0]!.metadata.custom).toBe(true);
    expect(calls).toEqual([join(root, "a.txt")]);
    expect(result.documents[1]!.metadata.extension).toBe(".log");
  });

  it("an unreadable or failing file is skipped with load_failed when onError is skip, and rejects with unreadable when onError is throw", async () => {
    await put("a.txt", "ok"); await put("bad.json", "{not json");
    const skipped = await loadDirectory(root);
    expect(names(skipped.documents)).toEqual(["a.txt"]);
    expect(reasons(skipped.skipped)).toEqual(["bad.json:load_failed"]);
    const error = await failure(loadDirectory(root, { onError: "throw" }));
    expect(error).toBeInstanceOf(lib().DirectoryLoaderError);
    expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("unreadable");
    expect((error as Error).message).toContain("bad.json");
    expect((error as Error).message).not.toContain("{not json");
    expect((error as Error).message).not.toContain(root);
  });

  it("a symlink is skipped by default, and one that resolves outside the root is refused as outside_root when followSymlinks is true", async () => {
    await put("real.txt", "real"); await put("sub/inner.txt", "inner");
    await writeFile(join(outside, "out.txt"), "outside");
    await mkdir(join(outside, "dir"));
    await writeFile(join(outside, "dir", "o.txt"), "o");
    await symlink(join(root, "real.txt"), join(root, "link.txt"));
    await symlink(join(root, "sub"), join(root, "linkdir"));
    await symlink(join(outside, "out.txt"), join(root, "escape.txt"));
    await symlink(join(outside, "dir"), join(root, "escapedir"));
    const plain = await loadDirectory(root);
    expect(names(plain.documents)).toEqual(["real.txt", "inner.txt"]);
    expect(reasons(plain.skipped)).toEqual(["escape.txt:symlink", "escapedir:symlink", "link.txt:symlink", "linkdir:symlink"]);
    const followed = await loadDirectory(root, { followSymlinks: true });
    expect(names(followed.documents)).toEqual(["link.txt", "inner.txt", "real.txt", "inner.txt"]);
    expect(reasons(followed.skipped)).toEqual(["escape.txt:outside_root", "escapedir:outside_root"]);
    expect(followed.documents.map(d => d.pageContent)).not.toContain("outside");
    expect(followed.documents.map(d => d.pageContent)).not.toContain("o");
  });

  it("metadata carries source, fileName, extension, sizeBytes and modifiedAt, and fileMetadata cannot overwrite them", async () => {
    await put("Note.TXT", "hello");
    const { documents } = await loadDirectory(root, { fileMetadata: path => ({ team: "docs", source: "forged", fileName: "forged", extension: "forged", sizeBytes: -1, modifiedAt: "forged", path }) });
    const meta = documents[0]!.metadata;
    expect(meta.source).toBe(join(root, "Note.TXT"));
    expect(meta.fileName).toBe("Note.TXT");
    expect(meta.extension).toBe(".txt");
    expect(meta.sizeBytes).toBe(5);
    expect(new Date(String(meta.modifiedAt)).toISOString()).toBe(meta.modifiedAt);
    expect(meta.team).toBe("docs");
    expect(meta.path).toBe(join(root, "Note.TXT"));
    await expect(loadDirectory(root, { fileMetadata: () => [] as unknown as Record<string, unknown> })).rejects.toBeInstanceOf(TypeError);
  });

  it("an aborted signal rejects with aborted before the next file", async () => {
    await put("a.txt", "a"); await put("b.txt", "b");
    const pre = new AbortController(); pre.abort();
    const early = await failure(loadDirectory(root, { signal: pre.signal }));
    expect((early as DirectoryModule.DirectoryLoaderError).code).toBe("aborted");
    const controller = new AbortController();
    const seen: string[] = [];
    const error = await failure(loadDirectory(root, {
      concurrency: 1, signal: controller.signal,
      loaders: { ".txt": async path => { seen.push(path); controller.abort(); return [{ pageContent: "x", metadata: {} }]; } }
    }));
    expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("aborted");
    expect(seen).toEqual([join(root, "a.txt")]);
  });

  it("results are in sorted relative-path order whatever the concurrency", async () => {
    for (const rel of ["z.txt", "b/2.txt", "b/1.txt", "a.txt", "B.txt", "m/n/o.txt"]) await put(rel, rel);
    const delays: Record<string, number> = { "z.txt": 1, "b/2.txt": 30, "b/1.txt": 20, "a.txt": 40, "B.txt": 5, "m/n/o.txt": 10 };
    const loaders: DirectoryLoaderOptions["loaders"] = {
      ".txt": async path => {
        const rel = path.slice(root.length + 1);
        await new Promise(resolve => setTimeout(resolve, delays[rel]));
        return [{ pageContent: rel, metadata: {} }];
      }
    };
    const expected = ["B.txt", "a.txt", "b/1.txt", "b/2.txt", "m/n/o.txt", "z.txt"];
    for (const concurrency of [1, 4, 32]) {
      expect((await loadDirectory(root, { loaders, concurrency })).documents.map(d => d.pageContent)).toEqual(expected);
    }
  });

  it("refuses a boolean option that is not true or false, and an out-of-range maxFiles or concurrency, without naming the value", async () => {
    const secret = "SECRET-VALUE-123";
    for (const key of ["recursive", "includeHidden", "followSymlinks"]) {
      const error = await failure(loadDirectory(root, { [key]: secret } as unknown as DirectoryLoaderOptions));
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain(key);
      expect((error as Error).message).not.toContain(secret);
    }
    for (const options of [{ maxFiles: 0 }, { maxFiles: 100_001 }, { maxFiles: 1.5 }, { concurrency: 0 }, { concurrency: 33 }, { concurrency: Number.NaN }]) {
      const error = await failure(loadDirectory(root, options));
      expect(error).toBeInstanceOf(lib().DirectoryLoaderError);
      expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("invalid_option");
      expect((error as Error).message).not.toMatch(/100001|1\.5|NaN|33/u);
    }
    await expect(loadDirectory(root, { extensions: ["txt"] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadDirectory(root, { exclude: ["x".repeat(257)] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadDirectory(join(root, "missing"))).rejects.toMatchObject({ code: "invalid_option" });
    await put("f.txt", "f");
    await expect(loadDirectory(join(root, "f.txt"))).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadDirectory(root, { onError: "explode" as unknown as "skip" })).rejects.toBeInstanceOf(TypeError);
    await expect(loadDirectory(root, { maxFileBytes: -1 })).rejects.toMatchObject({ code: "invalid_option" });
  });

  it("files over maxFileBytes are skipped as too_large", async () => {
    await put("small.txt", "ab"); await put("large.txt", "abcdefgh");
    const result = await loadDirectory(root, { maxFileBytes: 4 });
    expect(names(result.documents)).toEqual(["small.txt"]);
    expect(reasons(result.skipped)).toEqual(["large.txt:too_large"]);
  });

  it("the default loaders get maxFileBytes as their byte cap, so a file that grows after the size check is skipped as load_failed", async () => {
    await put("a.log", "log"); await put("b.txt", "ab");
    const result = await loadDirectory(root, {
      maxFileBytes: 4, concurrency: 1,
      loaders: { ".log": async () => { await writeFile(join(root, "b.txt"), "abcdefgh"); return [{ pageContent: "log", metadata: {} }]; } }
    });
    expect(result.documents.map(d => d.pageContent)).toEqual(["log"]);
    expect(reasons(result.skipped)).toEqual(["b.txt:load_failed"]);
  });

  it.skipIf(process.getuid?.() === 0)("an unreadable subfolder is skipped as load_failed when onError is skip, and rejects with unreadable when onError is throw", async () => {
    await put("a.txt", "a"); await put("z.txt", "z");
    const locked = join(root, "locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const result = await loadDirectory(root);
      expect(names(result.documents)).toEqual(["a.txt", "z.txt"]);
      expect(reasons(result.skipped)).toEqual(["locked:load_failed"]);
      const error = await failure(loadDirectory(root, { onError: "throw" }));
      expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("unreadable");
      expect((error as Error).message).toContain("locked");
      expect((error as Error).message).not.toContain(root);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("a walk that visits more than entriesPerFile x maxFiles entries stops with too_many_files", async () => {
    for (let i = 0; i < 21; i++) await put(`f${String(i).padStart(2, "0")}.bin`, "b");
    expect(lib().DIRECTORY_LOADER_LIMITS.entriesPerFile).toBe(10);
    const error = await failure(loadDirectory(root, { maxFiles: 2 }));
    expect(error).toBeInstanceOf(lib().DirectoryLoaderError);
    expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("too_many_files");
    const iterated = await failure(iterateDirectory(root, { maxFiles: 2 }).next());
    expect((iterated as DirectoryModule.DirectoryLoaderError).code).toBe("too_many_files");
    expect((await loadDirectory(root, { maxFiles: 3 })).skipped).toHaveLength(21);
  });

  it("with followSymlinks, a second symlink to a folder already entered through a symlink is skipped as symlink", async () => {
    await put("z/x.txt", "x");
    await symlink(join(root, "z"), join(root, "a"));
    await symlink(join(root, "z"), join(root, "b"));
    const result = await loadDirectory(root, { followSymlinks: true });
    expect(result.documents.map(d => String(d.metadata.source))).toEqual([join(root, "a", "x.txt"), join(root, "z", "x.txt")]);
    expect(reasons(result.skipped)).toEqual(["b:symlink"]);
  });

  it("a boolean option that is not true or false throws a TypeError that names the factory and the option", async () => {
    const error = await failure(loadDirectory(root, { includeHidden: "yes" } as unknown as DirectoryLoaderOptions));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("loadDirectory: includeHidden must be true or false.");
    const iterated = await failure(iterateDirectory(root, { followSymlinks: 1 } as unknown as DirectoryLoaderOptions).next());
    expect(iterated).toBeInstanceOf(TypeError);
    expect((iterated as Error).message).toBe("iterateDirectory: followSymlinks must be true or false.");
  });

  it("the default map loads the formats loadDocuments supports", async () => {
    await put("a.csv", "k,v\n1,2\n3,4\n"); await put("b.json", JSON.stringify([{ x: 1 }, { x: 2 }])); await put("c.html", "<p>hi there</p>");
    const { documents } = await loadDirectory(root);
    expect(names(documents)).toEqual(["a.csv", "a.csv", "b.json", "b.json", "c.html"]);
  });
});

describe("iterateDirectory", () => {
  it("iterateDirectory yields one entry per file in the same order as loadDirectory", async () => {
    await put("b.txt", "b"); await put("a/x.csv", "k,v\n1,2\n3,4\n"); await put("c.bin", "c");
    const entries: { path: string; documents: LoadedDocument[] }[] = [];
    for await (const entry of iterateDirectory(root)) entries.push(entry);
    expect(entries.map(e => e.path)).toEqual([join(root, "a/x.csv"), join(root, "b.txt")]);
    expect(entries.map(e => e.documents.length)).toEqual([2, 1]);
    expect(entries.flatMap(e => e.documents)).toEqual((await loadDirectory(root)).documents);
    const received: string[] = [];
    const error = await failure((async () => { for await (const entry of iterateDirectory(root, { maxFiles: 1 })) received.push(entry.path); })());
    expect((error as DirectoryModule.DirectoryLoaderError).code).toBe("too_many_files");
    expect(received).toEqual([join(root, "a/x.csv")]);
  });
});

describe("package root", () => {
  it("loadDirectory and DirectoryLoaderError are exported from the package root", { timeout: 60_000 }, async () => {
    const root: Record<string, unknown> = { ...(await import("./index.js")) };
    expect(root.loadDirectory).toBe(lib().loadDirectory);
    expect(root.iterateDirectory).toBe(lib().iterateDirectory);
    expect(root.DirectoryLoaderError).toBe(lib().DirectoryLoaderError);
  });
});
