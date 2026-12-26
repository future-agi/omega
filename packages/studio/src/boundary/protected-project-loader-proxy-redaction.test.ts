// The platform's proxy values are secret to a tenant's output: a child that echoes its proxy setting (a URL that can carry userinfo) shows
// the redaction placeholder, not the value, in the stream the loader writes. The boot snapshot is computed from the environment the loader is made over.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import { discoverStudioProject } from "../project/manifest.js";

const seam = vi.hoisted(() => ({ importModule: vi.fn(async () => { throw new Error("A bridge entry must never import a module into the worker"); }) }));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined, afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }), ticketRequest: () => "bridge-loader-test"
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: seam.importModule })
}));

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("PROXY-VALUE-REDACTED-IN-STREAM", () => {
  it("a platform proxy value a child prints is replaced in the output, off the hosted profile too", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    vi.stubEnv("HTTPS_PROXY", "http://proxyuser:proxysecretpw@proxy.example:3128");
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const root = await mkdtemp(path.join(tmpdir(), "studio-proxy-redaction-"));
    roots.push(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "bridged", entries: [], bridge: {
      command: [process.execPath, "-e", "process.stderr.write('proxy=' + process.env.HTTPS_PROXY + '\\n'); process.exit(1)"]
    } }));
    const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
    await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
    const output = written.join("");
    expect(output).toContain("proxy=");
    expect(output).not.toContain("proxysecretpw");
    expect(output).not.toContain("proxyuser");
  });

  it("the password of a proxy value without a scheme is replaced when a child prints only the password", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    vi.stubEnv("HTTPS_PROXY", "proxyuser:proxysecretpw@proxy.example:3128");
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const root = await mkdtemp(path.join(tmpdir(), "studio-proxy-redaction-"));
    roots.push(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "bridged", entries: [], bridge: {
      command: [process.execPath, "-e", "const value = process.env.HTTPS_PROXY; process.stderr.write('pw=' + value.slice(value.indexOf(':') + 1, value.indexOf('@')) + '\\n'); process.exit(1)"]
    } }));
    const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
    await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
    const output = written.join("");
    expect(output).toContain("pw=");
    expect(output).not.toContain("proxysecretpw");
  });
});

describe("the output of a project in a process of its own", () => {
  it("leaves by the pipe it came on, so an ordinary line is not taken for an error", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const written = { stdout: "", stderr: "" };
    for (const pipe of ["stdout", "stderr"] as const)
      vi.spyOn(process[pipe], "write").mockImplementation(((chunk: string | Uint8Array) => { written[pipe] += String(chunk); return true; }) as typeof process.stdout.write);
    const root = await mkdtemp(path.join(tmpdir(), "studio-child-pipes-"));
    roots.push(root);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "bridged", entries: [], bridge: {
      command: [process.execPath, "-e", "process.stdout.write('packing order 7\\n'); process.stderr.write('shelf 7 is empty\\n'); process.exitCode = 1"]
    } }));
    const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
    await loader.load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined });
    expect(written.stdout).toContain("packing order 7");
    expect(written.stdout).not.toContain("shelf 7 is empty");
    expect(written.stderr).toContain("shelf 7 is empty");
    expect(written.stderr).not.toContain("packing order 7");
  });
});
