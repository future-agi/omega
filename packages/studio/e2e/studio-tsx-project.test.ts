// omega dev on a project that declares tsx, as every `omega init` project does (packages/cli/src/init-command.ts), and whose
// entries import @omega/core: Studio starts the worker with the project's own tsx loader, G1 admits exactly that loader
// (src/module-scope.ts), and the entries load and run. Built CLI, real worker, the Studio fixture project; nothing is faked.
import { symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { fixtureCopy, killDevs, removeTempDirs, repo, startDev } from "./dev-cli.js";

afterEach(() => killDevs());
afterAll(removeTempDirs);

// The repo's own tsx (the root package declares it), linked into the copy the way worker-reload.test.ts links it.
const tsx = path.resolve(createRequire(path.join(repo, "package.json")).resolve("tsx"), "..", "..");
// omega init's tsconfig.json (init-command.ts tsconfigJson): no paths, baseUrl or extends, so tsx cannot remap @omega/core.
const initTsconfig = {
  compilerOptions: {
    target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true, noEmit: true, types: ["node"]
  },
  include: ["quickstart.ts", "tools.ts", "skills.ts", "scripts/**/*.ts"]
};

describe("omega dev on a tsx project whose entries import @omega/core (built CLI, function model (deterministic))", () => {
  // Ledger L06: the worker never starts with the project's tsx preload; it runs on Node's type stripping and says so.
  it("runs a project that declares tsx on Node's type stripping, and its core-importing entries load and run", async () => {
    const project = await fixtureCopy("studio-tsx");
    // The copy's node_modules is the real directory linkStudioModules made; tsx joins it as one link.
    symlinkSync(tsx, path.join(project, "node_modules", "tsx"), "dir");
    writeFileSync(path.join(project, "package.json"), `${JSON.stringify({
      name: "studio-tsx-project", private: true, type: "module", devDependencies: { tsx: "^4.19.4" }
    }, null, 2)}\n`);
    writeFileSync(path.join(project, "tsconfig.json"), `${JSON.stringify(initTsconfig, null, 2)}\n`);
    const dev = await startDev(project);
    expect((await dev.client.info()).worker).toMatchObject({ state: "ready", typescript: "strip-types" });
    for (const id of ["router", "guarded", "nested"]) expect((await dev.client.entry(id)).status, id).toBe("ready");
    expect((await dev.client.run({ entry: "router", input: { question: "Loaded by the project's tsx?" } })).status).toBe("succeeded");
    expect(dev.stdout()).not.toContain("Studio refused");
  }, 90_000);
});
