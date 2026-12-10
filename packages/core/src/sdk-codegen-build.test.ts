import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles, type JsonObject } from "./index.js";

/**
 * The generated clients compile: the TypeScript package passes its own `tsc` build, and, when the
 * toolchains are on PATH, the Python package byte-compiles and the Go module vets. Keyless and
 * offline: the compilers come from this workspace and the host, nothing is installed.
 */
const require = createRequire(import.meta.url);
const TSC = require.resolve("typescript/bin/tsc");
const WORKSPACE_TYPES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../node_modules/@types");

const GET_ONLY: JsonObject = {
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1.0.0" },
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  security: [{ bearer: [] }],
  paths: {
    "/health": { get: { operationId: "health", security: [], responses: { "200": { description: "up" } } } },
    "/tickets/{ticketId}": {
      get: {
        operationId: "getTicket",
        parameters: [{ name: "ticketId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "the ticket" } }
      }
    }
  }
};

const WITH_BODY: JsonObject = {
  ...GET_ONLY,
  paths: {
    ...(GET_ONLY.paths as JsonObject),
    "/tickets": {
      post: {
        operationId: "createTicket",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" } } } } }
        },
        responses: { "201": { description: "created" } }
      }
    }
  }
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeGenerated(openApiDocument: JsonObject, languages: ("typescript" | "python" | "go")[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-sdk-build-"));
  dirs.push(root);
  const plan = createOmegaSdkCodegenPlan({ languages, openApiDocument });
  for (const file of renderOmegaSdkCodegenFiles(plan)) {
    await mkdir(path.dirname(path.join(root, file.path)), { recursive: true });
    await writeFile(path.join(root, file.path), file.content);
  }
  return root;
}

function onPath(command: string): boolean {
  return spawnSync(command, ["--version"], { encoding: "utf8" }).status === 0
    || spawnSync(command, ["version"], { encoding: "utf8" }).status === 0;
}

describe("generated SDK clients build", () => {
  it.each([
    ["an API with no request bodies", GET_ONLY],
    ["an API with a JSON request body", WITH_BODY]
  ])("the TypeScript package passes its own tsc build for %s", async (_label, openApiDocument) => {
    const root = await writeGenerated(openApiDocument, ["typescript"]);
    const pkgDir = path.join(root, "typescript");
    const pkg = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8")) as { devDependencies?: Record<string, string> };
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual(["@types/node", "typescript"]);

    // Stand in for `npm install`: the declared @types/node, from this workspace.
    await mkdir(path.join(pkgDir, "node_modules"), { recursive: true });
    await symlink(WORKSPACE_TYPES, path.join(pkgDir, "node_modules", "@types"), "dir");
    const build = spawnSync(process.execPath, [TSC, "-p", "tsconfig.json"], { cwd: pkgDir, encoding: "utf8" });
    expect(build.stdout + build.stderr).toBe("");
    expect(build.status).toBe(0);
  }, 60_000);

  it.skipIf(!onPath("python3"))("the Python package byte-compiles", async () => {
    const root = await writeGenerated(WITH_BODY, ["python"]);
    const compile = spawnSync("python3", ["-B", "-m", "compileall", "-q", path.join(root, "python")], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }
    });
    expect(compile.stdout + compile.stderr).toBe("");
    expect(compile.status).toBe(0);
  }, 60_000);

  it.skipIf(!onPath("go"))("the Go module vets", async () => {
    const root = await writeGenerated(WITH_BODY, ["go"]);
    const goDir = path.join(root, "go");
    const cache = path.join(root, ".gocache");
    const vet = spawnSync("go", ["vet", "./..."], {
      cwd: goDir,
      encoding: "utf8",
      env: { ...process.env, GOFLAGS: "-mod=mod", GOPROXY: "off", GOCACHE: cache, GOTOOLCHAIN: "local" }
    });
    expect(vet.stdout + vet.stderr).toBe("");
    expect(vet.status).toBe(0);
  }, 120_000);
});
