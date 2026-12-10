import { describe, expect, it } from "vitest";
import path from "node:path";
import { resolveBrainDir } from "./brain-dir.js";

describe("resolveBrainDir (Phase D1 — canonical shared-brain dir)", () => {
  it("defaults to ~/.omega/brain (honors OMEGA_HOME), marked shared", () => {
    const r = resolveBrainDir([], { env: { OMEGA_HOME: "/home/u/.omega" } });
    expect(r).toEqual({ dir: path.resolve("/home/u/.omega/brain"), shared: true, source: "default" });
  });

  it("OMEGA_BRAIN_DIR overrides the default (still shared — chat + fleet can point at one brain)", () => {
    const r = resolveBrainDir([], { env: { OMEGA_BRAIN_DIR: "/data/brain" } });
    expect(r).toEqual({ dir: path.resolve("/data/brain"), shared: true, source: "env" });
  });

  it("--brain-dir flag wins over the env override", () => {
    const r = resolveBrainDir(["--brain-dir", "/custom/b"], { env: { OMEGA_BRAIN_DIR: "/data/brain" } });
    expect(r).toEqual({ dir: path.resolve("/custom/b"), shared: true, source: "flag" });
  });

  it("--solo wins over EVERYTHING → a private, isolated brain that never touches the machine brain", () => {
    const r = resolveBrainDir(["--solo", "--brain-dir", "/custom/b"], {
      env: { OMEGA_BRAIN_DIR: "/data/brain", OMEGA_HOME: "/home/u/.omega" },
      workspaceRoot: "/proj"
    });
    expect(r).toEqual({ dir: path.join("/proj", ".omega", "brain-solo"), shared: false, source: "solo" });
  });

  it("a blank --brain-dir / env value falls through (no empty-string dir)", () => {
    expect(resolveBrainDir(["--brain-dir", "   "], { env: {} }).source).toBe("default");
    expect(resolveBrainDir([], { env: { OMEGA_BRAIN_DIR: "  " } }).source).toBe("default");
  });
});
