import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A library helper outside an `omega` command must not inherit the CLI's masking-notice listeners after an
// in-process runMain returns, and with no listener installed it warns once per kind (never touching the exit code).
const HEX = "e3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8";

describe("library masking helpers outside a command", { timeout: 60_000 }, () => {
  let home: string;
  let written: string[];
  const priorHome = process.env.OMEGA_HOME;
  const originalWrite = process.stderr.write;

  beforeEach(async () => {
    vi.resetModules();
    home = await mkdtemp(path.join(tmpdir(), "omega-lib-mask-"));
    await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, profiles: {} }));
    process.env.OMEGA_HOME = home;
    process.exitCode = undefined;
    written = [];
    process.stderr.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  });
  afterEach(async () => {
    process.stderr.write = originalWrite;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    if (priorHome === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = priorHome;
    delete process.env.OMEGA_LIBTEST_API_KEY;
    await rm(home, { recursive: true, force: true });
  });

  async function load() {
    const cli = await import("./cli-main.js");
    const stream = await import("./output-mask-stream.js") as Record<string, any>;
    const names = await import("./environment-variable-name.js");
    await cli.runMain(["--version"]);
    process.exitCode = undefined;
    return { cli, stream, names };
  }

  it("after runMain returns, a library masking error does not set process.exitCode or print the command notice", async () => {
    const { cli, stream } = await load();
    written.length = 0;
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    stream.reportOutputMaskError();
    expect(process.exitCode).toBeUndefined();
    expect(written.join("")).not.toContain(cli.OUTPUT_MASK_FAILURE_NOTICES["masking-error"]);
  });

  it("after runMain returns, an unreadable store does not print the connect.json command notice", async () => {
    const { stream } = await load();
    written.length = 0;
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    stream.reportStoreUnreadable("unreadable");
    expect(written.join("")).not.toContain("connect.json could not be used");
  });

  it("after runMain returns, a library masking error emits one OmegaOutputMaskWarning instead", async () => {
    const { stream } = await load();
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    stream.reportOutputMaskError();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(stream.LIBRARY_MASK_FAILURE_WARNING, { type: "OmegaOutputMaskWarning", code: "OMEGA_OUTPUT_MASK_FAILED", detail: "masking-error" });
  });

  it("with no listener installed, reportOutputMaskError warns once per kind and leaves the exit code alone", async () => {
    const stream = await import("./output-mask-stream.js") as Record<string, any>;
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    stream.reportOutputMaskError();
    stream.reportOutputMaskError();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it("maskCutText with an unreadable connect.json warns once and still masks", async () => {
    await rm(path.join(home, "connect.json"), { force: true });
    await mkdir(path.join(home, "connect.json"));
    const names = await import("./environment-variable-name.js");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const out = names.maskCutText(`key ${HEX} end`);
    expect(out).toContain("[redacted]");
    expect(out).not.toContain(HEX);
    const unreadable = warn.mock.calls.filter((call) => (call[1] as { code?: string } | undefined)?.code === "OMEGA_CONNECT_STORE_UNREADABLE");
    expect(unreadable).toHaveLength(1);
    expect(String(unreadable[0]?.[0])).not.toContain(home);
  });

  it("no warning a library masker emits carries a secret value, the saved-key path or error text", async () => {
    process.env.OMEGA_LIBTEST_API_KEY = "zzzzzzzz";
    await rm(path.join(home, "connect.json"), { force: true });
    await mkdir(path.join(home, "connect.json")); // unreadable as a file, so the store notice fires too
    const names = await import("./environment-variable-name.js");
    const stream = await import("./output-mask-stream.js") as Record<string, any>;
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    names.maskCutText(`key ${HEX} zzzzzzzz end`);
    expect(() => names.maskJsonDocumentText(JSON.stringify({ v: "zzzzzzzz ".repeat(100_001) }))).toThrow();
    stream.reportOutputMaskError();
    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    const everything = JSON.stringify(warn.mock.calls);
    for (const leaked of ["zzzzzzzz", HEX, home, "EISDIR", "ENOENT"]) expect(everything).not.toContain(leaked);
  });

  it("maskJsonDocumentText that fails closed still throws and warns", async () => {
    process.env.OMEGA_LIBTEST_API_KEY = "zzzzzzzz";
    const names = await import("./environment-variable-name.js");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    expect(() => names.maskJsonDocumentText(JSON.stringify({ v: "zzzzzzzz ".repeat(100_001) }))).toThrow(/not written/);
    const failed = warn.mock.calls.filter((call) => (call[1] as { code?: string } | undefined)?.code === "OMEGA_OUTPUT_MASK_FAILED");
    expect(failed).toHaveLength(1);
    expect((failed[0]?.[1] as { detail?: string }).detail).toBe("too-many-matches");
  });
});
