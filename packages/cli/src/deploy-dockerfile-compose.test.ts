// Compose scaffolding uses the real project fixture and never starts Docker.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  spawnDocker: vi.fn()
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const BASE_FILES = ["Dockerfile", "omega-sbom.mjs", "project.tar.gz"];
const COMPOSE_FILES = [".dockerignore", ".env.example", "compose.yaml"];
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
let root: string;
let project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dockerfile-compose-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
});
afterEach(async () => { vi.clearAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("omega deploy dockerfile --compose", () => {
  it.each([undefined, "support-bot"])("writes safe Compose scaffolding with deployment name %s", async (name) => {
    const c = capture();
    const deployment = name ?? "serve-fixture";
    expect(await deployCommand(["dockerfile", project, "--compose", ...(name === undefined ? [] : ["--name", name])], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    const out = path.join(project, ".omega", "deploy", "dockerfile", deployment);
    expect((await readdir(out)).sort()).toEqual([...BASE_FILES, ...COMPOSE_FILES].sort());
    const compose = await readFile(path.join(out, "compose.yaml"), "utf8");
    expect(compose).toContain(`services:\n  ${JSON.stringify(deployment)}:`);
    expect(compose).toContain("context: .");
    expect(compose).toContain("dockerfile: Dockerfile");
    expect(compose).toContain('"127.0.0.1:8080:8080"');
    expect(compose).not.toContain("0.0.0.0:8080");
    expect(compose).toContain("omega-data:/data");
    expect(compose).toContain("\nvolumes:\n  omega-data: {}");
    expect(compose).toContain('OMEGA_SERVE_TOKEN: "${OMEGA_SERVE_TOKEN:?set OMEGA_SERVE_TOKEN in .env}"');
    expect(compose).toContain("healthcheck:");
    expect(compose).toContain('["CMD", "node", "-e",');
    expect(compose).toContain("http://127.0.0.1:8080/health");
    expect(compose).toContain("process.exit(r.ok?0:1)");
    expect(compose).not.toContain("curl");
    expect(compose).toContain("restart: unless-stopped");
    expect(await readFile(path.join(out, "Dockerfile"), "utf8")).toContain('"/data/studio.sqlite"');
    expect(await readFile(path.join(out, ".env.example"), "utf8")).toBe("# Copy this file to .env and set OMEGA_SERVE_TOKEN before starting.\nOMEGA_SERVE_TOKEN=\n");
    expect(await readFile(path.join(out, ".dockerignore"), "utf8")).toBe(".env\n.env.*\n");
    expect(existsSync(path.join(out, ".env"))).toBe(false);
    const printed = c.out.join("\n");
    expect(printed).toContain(`cd ${out}`);
    expect(printed).toContain("cp .env.example .env");
    expect(printed).toContain("Set OMEGA_SERVE_TOKEN in .env");
    expect(printed).toContain("docker compose up --build");
    expect(printed.indexOf("cp .env.example .env")).toBeLessThan(printed.indexOf("Set OMEGA_SERVE_TOKEN in .env"));
    expect(printed.indexOf("Set OMEGA_SERVE_TOKEN in .env")).toBeLessThan(printed.indexOf("docker compose up --build"));
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each([...BASE_FILES, ...COMPOSE_FILES])("refuses every write when %s exists; --force replaces it", async (file) => {
    const out = path.join(root, "image");
    await mkdir(out);
    await writeFile(path.join(out, file), "# existing file\n");
    const c = capture();
    const args = ["dockerfile", project, "--out", out, "--compose"];
    expect(await deployCommand(args, c.io)).toBe(1);
    expect(c.out).toEqual([]);
    expect(c.err.join("\n")).toContain(path.join(out, file));
    expect(c.err.join("\n")).toContain("--force");
    expect(await readdir(out)).toEqual([file]);
    expect(await readFile(path.join(out, file), "utf8")).toBe("# existing file\n");
    expect(await deployCommand([...args, "--force"], capture().io)).toBe(0);
    expect((await readdir(out)).sort()).toEqual([...BASE_FILES, ...COMPOSE_FILES].sort());
    expect(await readFile(path.join(out, file), "utf8")).not.toBe("# existing file\n");
    expect(await readFile(path.join(out, "compose.yaml"), "utf8")).toContain("services:");
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each([["--compose", "--stdout"], ["--stdout", "--compose"]])("refuses incompatible flags %j without writing", async (flags) => {
    const c = capture();
    expect(await deployCommand(["dockerfile", project, ...flags], c.io)).toBe(1);
    expect(c.out).toEqual([]);
    expect(c.err.join("\n")).toContain("--compose");
    expect(c.err.join("\n")).toContain("--stdout");
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it("refuses --compose for build before Docker", async () => {
    const c = capture();
    expect(await deployCommand(["build", project, "--tag", "agent:1", "--compose"], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain('omega deploy build does not take "--compose"');
    expect(c.out).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it("refuses a value on --compose", async () => {
    const c = capture();
    expect(await deployCommand(["dockerfile", project, "--compose=yes"], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("--compose takes no value");
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });

  it("keeps the original files and output without --compose", async () => {
    const out = path.join(root, "plain");
    const c = capture();
    expect(await deployCommand(["dockerfile", project, "--out", out], c.io)).toBe(0);
    expect((await readdir(out)).sort()).toEqual(BASE_FILES);
    expect(existsSync(path.join(out, "compose.yaml"))).toBe(false);
    expect(c.err).toEqual([]);
    expect(c.out[0]).toBe(`Wrote ${path.join(out, "Dockerfile")} for serve-fixture`);
    expect(c.out).toContain(`  Build it with   docker build --tag <ref> ${out}`);
    expect(c.out.join("\n")).not.toContain("docker compose");
    expect(c.out.join("\n")).not.toContain(".env");
    const stdout = capture();
    expect(await deployCommand(["dockerfile", project, "--stdout"], stdout.io)).toBe(0);
    expect(`${stdout.out.join("\n")}\n`).toBe(await readFile(path.join(out, "Dockerfile"), "utf8"));
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });
});
