import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { readTar, type DeploymentCreateRequest } from "@omega/agent-server";
import { afterEach, expect, it, vi } from "vitest";
import { createProfile, PROFILES_PROTOCOL } from "./chat/profiles.js";
import { deployCommand } from "./deploy-command.js";
import * as reader from "./profile-token-file.js";

const root = fileURLToPath(new URL("../../../.omega/deploy-profile-bundle/", import.meta.url));
const markers = ["STUDIO FIXTURE CONTENT", "CONTROL FIXTURE CONTENT"] as const;
let dir: string;
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function fixture(requiredEntry = false) {
  await mkdir(root, { recursive: true });
  dir = await mkdtemp(join(root, "case-"));
  const project = join(dir, "project"), alias = join(dir, "alias"), home = join(dir, "home");
  await cp(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url), project, { recursive: true });
  await symlink(project, alias, "dir");
  await mkdir(home);
  const studio = requiredEntry ? "entries/greet.ts" : "studio.dat";
  await writeFile(join(project, studio), markers[0], { mode: 0o600 });
  await writeFile(join(project, "control.dat"), markers[1], { mode: 0o600 });
  await link(join(project, "control.dat"), join(project, "second-name.dat"));
  // Persist the proposed schema directly: even on RED we reach the actual archive writers.
  await writeFile(join(home, "profiles.json"), JSON.stringify({ protocol: PROFILES_PROTOCOL, activeName: "default",
    profiles: [{ name: "sample", role: "tenant", createdAt: "2026-01-01", connection: {
      tokenFile: join(alias, studio), controlPlaneTokenFile: join(alias, "control.dat")
    } }] }));
  const env = { OMEGA_HOME: home, OMEGA_PROFILE: "sample", OMEGA_CONTROL_PLANE_TOKEN: "direct-fixture" };
  const errors: string[] = [];
  const io = { env, print: () => {}, printError: (line: string) => errors.push(line) };
  const read = vi.spyOn(reader, "readProfileTokenFile");
  return { project, out: join(dir, "bundle.tgz"), io, errors, read };
}

it.each(["bundle", "upload"])("refuses %s when the stored connection cannot be validated, even after an unrelated save", async (verb) => {
  const f = await fixture();
  const file = join(f.io.env.OMEGA_HOME, "profiles.json");
  const invalid = { tokenFile: join(f.project, "studio.dat"), controlPlane: "not a URL" };
  await writeFile(file, JSON.stringify({ protocol: PROFILES_PROTOCOL, activeName: "sample",
    profiles: [{ name: "sample", role: "tenant", createdAt: "2026-01-01", connection: invalid }] }));
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 400 }));
  createProfile({ name: "unrelated", env: f.io.env });
  const args = verb === "bundle" ? ["bundle", "--out", f.out] : ["--control-plane", "http://127.0.0.1:52680"];
  expect(await deployCommand([...args, "--project", f.project], f.io)).toBe(2);
  expect(request.mock.calls.length).toBe(0);
  await expect(readFile(f.out)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readFile(file, "utf8")).includes(invalid.tokenFile)).toBe(true);
});

it("does not write a bundle through an output symlink", async () => {
  const f = await fixture(), target = join(dir, "ordinary-output");
  await writeFile(target, "keep existing output");
  await symlink(target, f.out);
  expect(await deployCommand(["bundle", "--project", f.project, "--out", f.out], f.io)).not.toBe(0);
  expect((await readFile(target, "utf8")) === "keep existing output").toBe(true);
});

it("refuses a Docker context output that is a configured credential, even with --force", async () => {
  const f = await fixture(), out = join(dir, "docker-out"), file = join(out, "Dockerfile");
  await mkdir(out);
  await link(join(f.project, "control.dat"), file);
  expect(await deployCommand(["dockerfile", "--project", f.project, "--out", out, "--force"], f.io)).not.toBe(0);
  expect((await readFile(file, "utf8")) === markers[1]).toBe(true);
});

function expectSafeArchive(bytes: Buffer) {
  const entries = readTar(gunzipSync(bytes));
  const names = entries.map((entry) => entry.path);
  expect(names).toContain("entries/greet.ts");
  expect(names).toContain("omega.studio.json");
  for (const name of ["studio.dat", "control.dat", "second-name.dat"]) expect(names).not.toContain(name);
  for (const marker of markers) expect(entries.some((entry) => entry.data.includes(marker))).toBe(false);
}

it("omits both selected credential files and their aliases from the written archive", async () => {
  const f = await fixture();
  expect(await deployCommand(["bundle", "--project", f.project, "--out", f.out], f.io)).toBe(0);
  expectSafeArchive(await readFile(f.out));
  expect(f.read).not.toHaveBeenCalled();
});

it("uploads the filtered archive using only the explicit connection's authentication", async () => {
  const f = await fixture();
  const endpoint = "http://127.0.0.1:52680";
  const posts: { url: string; method: string | undefined; directAuth: boolean; archive: Buffer }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as DeploymentCreateRequest;
    posts.push({ url: String(input), method: init?.method, directAuth: new Headers(init?.headers).get("authorization") === "Bearer direct-fixture",
      archive: Buffer.from(body.bundle.data, "base64") });
    return Response.json({ id: "d1", name: "serve-fixture", revision: 1, status: "live", url: null, studioUrl: null });
  });
  expect(await deployCommand(["--project", f.project, "--control-plane", endpoint, "--json"], f.io)).toBe(0);
  expect(posts.map(({ url, method, directAuth }) => [url, method, directAuth])).toEqual([[`${endpoint}/workspace/deployments`, "POST", true]]);
  expectSafeArchive(posts[0]!.archive);
  expect(f.read).not.toHaveBeenCalled();
});

it("refuses a project that needs an excluded credential as an entry", async () => {
  const f = await fixture(true);
  expect(await deployCommand(["bundle", "--project", f.project, "--out", f.out], f.io)).toBe(1);
  await expect(readFile(f.out)).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.errors.join("\n")).not.toContain(markers[0]);
  expect(f.read).not.toHaveBeenCalled();
});
