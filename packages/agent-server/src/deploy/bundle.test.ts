import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BundleError, bundleProject, isExcludedFromBundle } from "./bundle.js";
import { readTar } from "./tar.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-bundle-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function projectCopy(name: string): Promise<string> {
  const root = path.join(dir, name);
  await cp(FIXTURE, root, { recursive: true });
  return root;
}

describe("bundleProject", () => {
  it("is deterministic: the same tree gives the same bytes, whatever its timestamps or location", async () => {
    const a = await projectCopy("a");
    const b = await projectCopy("b");
    await utimes(path.join(b, "omega.studio.json"), new Date(2001, 1, 1), new Date(2001, 1, 1));
    const first = bundleProject(a);
    const again = bundleProject(a);
    const other = bundleProject(b);
    expect(again.sha256).toBe(first.sha256);
    expect(other.sha256).toBe(first.sha256);
    expect(other.contentSha256).toBe(first.contentSha256);
    await writeFile(path.join(b, "entries", "greet.ts"), "// changed\n", { flag: "a" });
    expect(bundleProject(b).contentSha256).not.toBe(first.contentSha256);
  });

  it("leaves out local state, dependencies, version control and secret files, and names them", async () => {
    const root = await projectCopy("p");
    await mkdir(path.join(root, ".omega", "studio"), { recursive: true });
    await writeFile(path.join(root, ".omega", "studio", "studio.sqlite"), "db");
    await mkdir(path.join(root, "node_modules", "left-pad"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "left-pad", "index.js"), "x");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, ".git", "HEAD"), "ref");
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    await writeFile(path.join(root, ".env.local"), "SECRET=2\n");
    await writeFile(path.join(root, ".env.example"), "SECRET=\n");
    await writeFile(path.join(root, "server.key"), "key");
    await mkdir(path.join(root, "entries", "nested", "node_modules"), { recursive: true });
    await writeFile(path.join(root, "entries", "nested", "node_modules", "x.js"), "x");
    const bundle = bundleProject(root);
    expect(bundle.excluded).toEqual([
      { path: ".env", reason: "secret" },
      { path: ".env.local", reason: "secret" },
      { path: ".git/", reason: "version-control" },
      { path: ".omega/", reason: "local-state" },
      { path: "entries/nested/node_modules/", reason: "dependencies" },
      { path: "node_modules/", reason: "dependencies" },
      { path: "server.key", reason: "secret" }
    ]);
    const files = readTar(gunzipSync(bundle.archive)).map((file) => file.path);
    expect(files).toEqual([".env.example", "entries/env-probe.ts", "entries/greet.ts", "entries/wait.ts", "omega.studio.json"]);
    expect(files.join("\n")).not.toMatch(/SECRET=1|sqlite|left-pad/);
  });

  it("writes an archive the system tar reads, with normalized owners, times and modes", async () => {
    const root = await projectCopy("p");
    await writeFile(path.join(root, "run.sh"), "#!/bin/sh\necho hi\n");
    await chmod(path.join(root, "run.sh"), 0o750);
    const bundle = bundleProject(root);
    const archive = path.join(dir, "bundle.tar.gz");
    await writeFile(archive, bundle.archive);
    const listing = execFileSync("tar", ["-tzvf", archive], { encoding: "utf8" });
    expect(listing).toContain("entries/greet.ts");
    const files = readTar(gunzipSync(bundle.archive));
    expect(files.find((file) => file.path === "run.sh")?.mode).toBe(0o755);
    expect(files.find((file) => file.path === "omega.studio.json")?.mode).toBe(0o644);
    const out = path.join(dir, "out");
    await mkdir(out);
    execFileSync("tar", ["-xzf", archive, "-C", out]);
    expect(execFileSync("cat", [path.join(out, "entries", "greet.ts")], { encoding: "utf8" })).toContain("Hello, ");
  });

  it("does not carry private host modes into the project image's ADD archive", async () => {
    const root = await projectCopy("private");
    await chmod(root, 0o700);
    await chmod(path.join(root, "entries"), 0o700);
    await chmod(path.join(root, "entries", "greet.ts"), 0o600);
    await chmod(path.join(root, "omega.studio.json"), 0o600);
    await writeFile(path.join(root, "entries", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o700 });
    const files = readTar(gunzipSync(bundleProject(root).archive));
    expect(files.find((file) => file.path === "entries/greet.ts")?.mode).toBe(0o644);
    expect(files.find((file) => file.path === "omega.studio.json")?.mode).toBe(0o644);
    expect(files.find((file) => file.path === "entries/run.sh")?.mode).toBe(0o755);
    // Only regular files are archived; host directory modes are not propagated by ADD.
    expect(files.map((file) => file.path)).not.toContain("entries/");
    for (const file of files) expect(file.mode & 0o022).toBe(0);
  });

  it("refuses a symbolic link instead of following it out of the project", async () => {
    const root = await projectCopy("p");
    await symlink("/etc/hosts", path.join(root, "hosts"));
    expect(() => bundleProject(root)).toThrow(BundleError);
    expect(() => bundleProject(root)).toThrow("symbolic link");
  });

  it("knows which project paths a bundle never carries", () => {
    expect(isExcludedFromBundle(".env")).toBe(true);
    expect(isExcludedFromBundle("config/.env.production")).toBe(true);
    expect(isExcludedFromBundle(".env.example")).toBe(false);
    expect(isExcludedFromBundle("node_modules/x/index.js")).toBe(true);
    expect(isExcludedFromBundle("entries/router.ts")).toBe(false);
    expect(isExcludedFromBundle("config.env")).toBe(false);
  });
});

// The dotenv file a langgraph.json `env` string names holds secrets: no pack path carries it. Every path that sends a
// project (omega deploy, omega deploy bundle, the control-plane upload, the local Docker build and the image build)
// calls bundleProject, the only code that writes a project archive.
describe("bundleProject and the langgraph.json env file", () => {
  async function langgraphProject(name: string, env: unknown, files: Record<string, string>) {
    const root = await projectCopy(name);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" }, env }));
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    }
    return root;
  }
  const carried = (bundle: ReturnType<typeof bundleProject>) => bundle.files.map((file) => file.path);

  it(".env is left out, and the dotenv value is not in the archive bytes", async () => {
    const root = await langgraphProject("dotenv-default", ".env", { ".env": "FAKE_NAME=dotenv-synthetic-value-0001\n" });
    const bundle = bundleProject(root);
    expect(carried(bundle)).not.toContain(".env");
    expect(bundle.excluded).toContainEqual({ path: ".env", reason: "secret" });
    expect(gunzipSync(bundle.archive).includes("dotenv-synthetic-value-0001")).toBe(false);
  });

  it.each([
    ["config/prod.secrets", "config/prod.secrets"],
    ["app.env", "app.env"],
    ["./deploy/values.txt", "deploy/values.txt"],
    ["..runtime-vars", "..runtime-vars"]
  ])("the file langgraph.json env names (%s) is left out whatever its name", async (setting, file) => {
    const root = await langgraphProject(`dotenv-named-${file.replaceAll("/", "-")}`, setting, { [file]: "FAKE_NAME=dotenv-synthetic-value-0002\n", "config/keep.txt": "kept" });
    const bundle = bundleProject(root);
    expect(carried(bundle)).not.toContain(file);
    expect(carried(bundle)).toContain("config/keep.txt");
    expect(bundle.excluded).toContainEqual({ path: file, reason: "secret" });
    expect(gunzipSync(bundle.archive).includes("dotenv-synthetic-value-0002")).toBe(false);
  });

  it("every .env* name is left out, .env.example excepted", async () => {
    const root = await langgraphProject("dotenv-prefix", { FAKE_NAME: "inline" }, { ".envrc": "export FAKE_NAME=x\n", ".env.local": "FAKE_NAME=x\n", ".env.example": "FAKE_NAME=\n" });
    const files = carried(bundleProject(root));
    expect(files).toEqual(expect.arrayContaining([".env.example", "langgraph.json"]));
    for (const name of [".envrc", ".env.local"]) expect(files, name).not.toContain(name);
  });

  it("an env path that leaves the project, or a map, changes nothing and does not throw", async () => {
    for (const env of ["../outside.env", { FAKE_NAME: "inline" }, 7, null]) {
      const root = await langgraphProject(`dotenv-odd-${typeof env}-${String(env).length}`, env, { "keep.txt": "kept" });
      expect(carried(bundleProject(root))).toContain("keep.txt");
    }
  });

  // A langgraph.json that exists but does not parse cannot say which file is the dotenv file, so a dotenv file under
  // another name (`config/prod.secrets`) would be bundled. The bundle is refused, naming langgraph.json.
  it("refuses the bundle when langgraph.json exists but does not parse, whatever else is in the project", async () => {
    for (const [name, text] of [["syntax", "{ not json"], ["empty", ""], ["truncated", '{ "env": "config/prod.secrets"']] as const) {
      const root = await projectCopy(`dotenv-broken-${name}`);
      await mkdir(path.join(root, "config"), { recursive: true });
      await writeFile(path.join(root, "config/prod.secrets"), "FAKE_NAME=dotenv-synthetic-value-0003\n");
      await writeFile(path.join(root, "langgraph.json"), text);
      let refused: unknown;
      try { bundleProject(root); } catch (error) { refused = error; }
      expect(refused, name).toBeInstanceOf(BundleError);
      expect((refused as BundleError).message, name).toMatch(/langgraph\.json/);
    }
  });

  it("a project without langgraph.json still bundles", async () => {
    const root = await projectCopy("dotenv-none");
    expect(carried(bundleProject(root)).length).toBeGreaterThan(0);
  });

  it("excludes secrets/, .omega-artifacts/, credentials.json, token.json, service-account keys, and *.tfstate", async () => {
    const root = await projectCopy("secrets-denylist");
    await mkdir(path.join(root, "secrets"), { recursive: true });
    await writeFile(path.join(root, "secrets", "prod.txt"), "top-secret");
    await mkdir(path.join(root, ".omega-artifacts", "web-fetch"), { recursive: true });
    await writeFile(path.join(root, ".omega-artifacts", "web-fetch", "abc.json"), "{}");
    await writeFile(path.join(root, "credentials.json"), '{"client_secret":"x"}');
    await writeFile(path.join(root, "token.json"), '{"access_token":"x"}');
    await writeFile(path.join(root, "gcp-service-account-prod.json"), '{"type":"service_account"}');
    await writeFile(path.join(root, "prod-service-account.json"), '{"type":"service_account"}');
    await writeFile(path.join(root, "service-account.json"), '{"type":"service_account"}');
    await writeFile(path.join(root, "terraform.tfstate"), '{"version":4}');
    await writeFile(path.join(root, "terraform.tfstate.backup"), '{"version":4}');

    const bundle = bundleProject(root);
    const archived = readTar(gunzipSync(bundle.archive)).map((file) => file.path);
    expect(archived).not.toContain("secrets/prod.txt");
    expect(archived).not.toContain(".omega-artifacts/web-fetch/abc.json");
    expect(archived).not.toContain("credentials.json");
    expect(archived).not.toContain("token.json");
    expect(archived).not.toContain("gcp-service-account-prod.json");
    expect(archived).not.toContain("prod-service-account.json");
    expect(archived).not.toContain("service-account.json");
    expect(archived).not.toContain("terraform.tfstate");
    expect(archived).not.toContain("terraform.tfstate.backup");
    expect(isExcludedFromBundle("secrets/prod.txt")).toBe(true);
    expect(isExcludedFromBundle(".omega-artifacts/web-fetch/abc.json")).toBe(true);
    expect(isExcludedFromBundle("credentials.json")).toBe(true);
    expect(isExcludedFromBundle("token.json")).toBe(true);
    expect(isExcludedFromBundle("gcp-service-account-prod.json")).toBe(true);
    expect(isExcludedFromBundle("prod-service-account.json")).toBe(true);
    expect(isExcludedFromBundle("service-account.json")).toBe(true);
    expect(isExcludedFromBundle("terraform.tfstate")).toBe(true);
  });

  it("refuses to bundle project files containing literal credentials on real deploys, not just --dry-run", async () => {
    const root = await projectCopy("content-secret-scan");
    const fakeKey = ["sk-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("");
    await writeFile(path.join(root, "entries", "leak.ts"), `export const k = "${fakeKey}";\n`);
    let caught: unknown;
    try {
      bundleProject(root);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BundleError);
    expect((caught as BundleError).message).toContain("entries/leak.ts");
    expect((caught as BundleError).message).not.toContain(fakeKey);
  });

  it("honours .dockerignore and .omegaignore, excludes .dev.vars and credentials*.json, and supports allowSecretFiles", async () => {
    const root = await projectCopy("ignore-and-allow");
    await mkdir(path.join(root, "config"), { recursive: true });
    await writeFile(path.join(root, "config", "prod-creds.yaml"), "user: ops\n");
    await mkdir(path.join(root, "private-data"), { recursive: true });
    await writeFile(path.join(root, "private-data", "dump.txt"), "internal\n");
    await writeFile(path.join(root, "notes.local.yaml"), "local\n");
    await writeFile(path.join(root, "keep.local.yaml"), "keep\n");
    await writeFile(path.join(root, ".dev.vars"), "DEV_SECRET=1\n");
    await writeFile(path.join(root, "credentials-prod.json"), "{\"k\":1}\n");
    await writeFile(path.join(root, ".dockerignore"), "config/prod-creds.yaml\n");
    await writeFile(path.join(root, ".omegaignore"), "private-data/\n*.local.yaml\n!keep.local.yaml\n!credentials-prod.json\n");

    const bundle = bundleProject(root);
    const archived = readTar(gunzipSync(bundle.archive)).map((file) => file.path);
    expect(archived).not.toContain("config/prod-creds.yaml");
    expect(archived).not.toContain("private-data/dump.txt");
    expect(archived).not.toContain("notes.local.yaml");
    expect(archived).toContain("keep.local.yaml");
    expect(archived).not.toContain(".dev.vars");
    expect(archived).not.toContain("credentials-prod.json");
    expect(bundle.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "config/prod-creds.yaml", reason: "local-state" }),
        expect.objectContaining({ path: ".dev.vars", reason: "secret" }),
        expect.objectContaining({ path: "credentials-prod.json", reason: "secret" })
      ])
    );

    const fakeKey = ["sk-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("");
    await writeFile(path.join(root, "entries", "fixture.ts"), `export const k = "${fakeKey}";\n`);
    expect(() => bundleProject(root)).toThrow(new BundleError(
      "Refusing to bundle entries/fixture.ts: it appears to contain an API key. Remove the secret from project files and pass it with --secret NAME or --env-file instead."));
    const allowed = bundleProject(root, { allowSecretFiles: ["entries/fixture.ts"] });
    const allowedPaths = readTar(gunzipSync(allowed.archive)).map((file) => file.path);
    expect(allowedPaths).toContain("entries/fixture.ts");
  });

  it("is the only code that writes a project archive", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const src = fileURLToPath(new URL("../..", import.meta.url));
    const writers: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        if (name === "node_modules" || name === "dist" || name === ".omega") continue;
        const full = path.join(directory, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && /\b(?:writeTar|gzipDeterministic)\(/.test(readFileSync(full, "utf8"))) writers.push(path.relative(src, full).split(path.sep).join("/"));
      }
    };
    walk(path.join(src, "src"));
    walk(path.join(src, "..", "cli", "src"));
    expect(writers.sort()).toEqual(["src/deploy/bundle.ts", "src/deploy/tar.ts"]);
  });
});

