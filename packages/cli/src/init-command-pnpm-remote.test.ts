import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin } from "./cli-origin.js";
import { initCommand } from "./init-command.js";

// RC walk G1, remote scaffolds: a remote project links the hosted sandbox package from the checkout even when
// OMEGA_INIT_CORE_DEPENDENCY pins core, so the plan still "links the checkout". pnpm-workspace.yaml goes only where
// core itself is a path link into the checkout; a pinned core (e.g. workspace:*) must stay able to resolve in an enclosing workspace.
// A synthetic checkout; no network, no provider call, and nothing the scaffold prints is run.
vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-pnpm-remote-")));
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function packageAt(dir: string, name: string, dependencies: Record<string, string> = {}): string {
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.2.3", dependencies }));
  writeFileSync(path.join(dir, "dist", "index.js"), "export {};\n");
  return realpathSync(dir);
}

/** A synthetic checkout: core (needing memory), the hosted sandbox package (needing core and a helper), both linked. */
function checkout(): { readonly coreDir: string } {
  const base = path.join(root, "checkout");
  mkdirSync(path.join(base, "packages", "cli", "dist"), { recursive: true });
  const coreDir = packageAt(path.join(base, "packages", "core"), "@omega/core", { "@omega/memory": "workspace:*" });
  packageAt(path.join(base, "packages", "sandbox-hosted-provider"), "@omega/sandbox-hosted-provider", { "@omega/core": "workspace:*", "@omega/hosted-helper": "workspace:*" });
  packageAt(path.join(base, "node_modules", "@omega", "memory"), "@omega/memory");
  packageAt(path.join(base, "node_modules", "@omega", "hosted-helper"), "@omega/hosted-helper");
  vi.mocked(detectCliOrigin).mockReturnValue({ kind: "checkout", root: base, coreDir });
  return { coreDir };
}

async function initRemote(target: string): Promise<void> {
  expect(await initCommand([target, "--id", "remote-demo", "--model", "echo", "--sandbox", "remote", "--sandbox-provider", "e2b"], {
    stdout: { write: () => undefined }, stderr: { write: () => undefined }, pnpmVersion: () => "10.12.1"
  })).toBe(0);
}

describe("pnpm-workspace.yaml for a remote scaffold (RC walk G1)", () => {
  it("a remote project whose core is pinned with OMEGA_INIT_CORE_DEPENDENCY gets no pnpm-workspace.yaml", async () => {
    checkout();
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
    const target = path.join(root, "pinned");
    await initRemote(target);
    const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(manifest.dependencies["@omega/core"]).toBe("workspace:*");
    expect(existsSync(path.join(target, "pnpm-workspace.yaml"))).toBe(false);
  });

  it("a remote project that links core gets pnpm-workspace.yaml with core, the hosted package's closure and memory", async () => {
    const { coreDir } = checkout();
    const target = path.join(root, "linked");
    await initRemote(target);
    const yaml = readFileSync(path.join(target, "pnpm-workspace.yaml"), "utf8");
    // link:, never file: (a file: directory is installed as a copy: a second @omega/core, which Studio refuses; F5).
    expect(yaml).toContain(`\n  "@omega/core": ${JSON.stringify(`link:${coreDir}`)}\n`);
    expect(yaml).toContain("\n  \"@omega/memory\": \"link:");
    expect(yaml).toContain("\n  \"@omega/hosted-helper\": \"link:");
    expect(yaml).not.toContain("\"file:");
    const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(manifest.dependencies["@omega/core"]).toBe(`link:${coreDir}`);
    expect(manifest.dependencies["@omega/sandbox-hosted-provider"]).toBe(`link:${path.join(root, "checkout", "packages", "sandbox-hosted-provider")}`);
  });
});
