// Planning checks only. The container-go fixture's smoke.mjs is the separate real Docker C1/C2 proof.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localDockerImageContext } from "./image-build.js";
import { containerDockerfile } from "./container-dockerfile.js";
import { projectDockerfile, RUNTIME_CAPABILITIES_LABEL } from "./dockerfile.js";

const IMAGE = `registry.example.com/team/agent@sha256:${"a".repeat(64)}`;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-container-dockerfile-"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "container-agent", entries: [], bridge: { image: IMAGE, command: ["/opt/container-go/bridge"] }
  }));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function dockerfiles(): string {
  const context = localDockerImageContext({ projectPath: root });
  return [...Object.entries(context.dependencies?.files ?? {}), ...Object.entries(context.files)]
    .filter(([name]) => /dockerfile/i.test(name)).map(([, text]) => String(text)).join("\n");
}

describe("BYOC container Dockerfile", () => {
  it("D1 builds FROM the pinned customer image rather than silently ignoring it", () => {
    expect(dockerfiles()).toContain(`FROM ${IMAGE}`);
  });
  it("D8 names no server capability: COPY brings the runtime's files and not its labels, and the runtime may be an older one", () => {
    expect(dockerfiles()).not.toContain(RUNTIME_CAPABILITIES_LABEL);
  });

  it("D2 carries Omega and Node and smoke checks the runtime as a non-root user", () => {
    const text = dockerfiles();
    expect(text).toContain("/srv/omega");
    expect(text).toMatch(/COPY[^\n]*--from=[^\n]*(?:node|\/usr\/local\/)/i);
    const users = [...text.matchAll(/^USER\s+([^\n]+)/gm)].map((match) => match[1]!.trim());
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).not.toMatch(/^(?:root|0)(?::|$)/);
    const smoke = text.indexOf("omega serve --help");
    expect(smoke).toBeGreaterThan(0);
    // Later SBOM instructions may temporarily switch users; check the user at the smoke itself.
    const smokeUser = [...text.slice(0, smoke).matchAll(/^USER\s+([^\n]+)/gm)].at(-1)?.[1]?.trim();
    expect(smokeUser).toBeDefined();
    expect(smokeUser).not.toMatch(/^(?:root|0)(?::|$)/);
  });

  it("D3 keeps the bundle, deployment stamp, and healthcheck in the image", () => {
    const context = localDockerImageContext({ projectPath: root });
    expect(context.files["project.tar.gz"]).toBeInstanceOf(Buffer);
    expect(context.dockerfile).toContain("OMEGA_DEPLOY_NAME=container-agent");
    expect(context.dockerfile).toContain("HEALTHCHECK");
    expect(context.dockerfile).toContain("--project");
  });

  it("D4 preserves customer executables and libraries and refuses occupied Omega paths", () => {
    const text = dockerfiles();
    expect(text).toContain("COPY --from=omega-runtime /usr/local/bin/node /opt/omega-runtime/bin/node");
    expect(text).toContain("COPY --from=omega-runtime /usr/local/bin/omega /opt/omega-runtime/bin/omega");
    const copies = text.split("\n").filter((line) => line.startsWith("COPY --from=omega-runtime "));
    expect(copies).toHaveLength(3);
    expect(copies.every((line) => /\s\/(?:opt\/omega-runtime|srv\/omega)\//.test(line))).toBe(true);
    expect(text).not.toMatch(/COPY[^\n]*\s\/(?:usr\/lib|usr\/local)\/?$/m);
    const guard = text.indexOf("test ! -e /opt/omega-runtime");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(text.indexOf("COPY --from=omega-runtime"));
    expect(text).toContain("test ! -e /srv/omega");
    expect(text).toContain("Node-compatible glibc and shared libraries");
    expect(text).not.toContain("LD_LIBRARY_PATH");
  });

  it("D5 enforces stable non-root UID and GID rather than accepting arbitrary node accounts", () => {
    const text = dockerfiles();
    expect(text).toContain("useradd --uid 1000 --no-create-home --user-group node");
    expect(text).toContain('test "$(id -u node)" -eq 1000');
    expect(text).toContain('test "$(id -g node)" -eq 1000');
    expect(text).toContain("requires node UID/GID 1000");
    expect(text).toContain("chown node:node /data");
  });

  it("D7 allows build.command with a pinned bridge image and emits its project RUN", async () => {
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      name: "container-agent", entries: [], bridge: { image: IMAGE, command: ["/opt/container-go/bridge"] },
      build: { command: ["npm", "run", "build"] }
    }));
    const context = localDockerImageContext({ projectPath: root });
    expect(context.dockerfile).toContain(`FROM ${IMAGE} AS omega-container`);
    expect(context.dockerfile).toContain('RUN ["npm","run","build"]');
    expect(context.dockerfile.indexOf('RUN ["npm","run","build"]')).toBeGreaterThan(context.dockerfile.indexOf("ADD project.tar.gz"));
  });

  it.each([
    ["systemPackages", ["git"]],
    ["dockerfileLines", ["RUN echo prepare"]]
  ] as const)("D8 still refuses build.%s with a pinned bridge image and build.command", async (key, lines) => {
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      name: "container-agent", entries: [], bridge: { image: IMAGE, command: ["/opt/container-go/bridge"] },
      build: { command: ["npm", "run", "build"], [key]: lines }
    }));
    expect(() => localDockerImageContext({ projectPath: root })).toThrow(
      "bridge.image must carry its system dependencies; install them in the pinned image instead of build.systemPackages or build.dockerfileLines."
    );
  });

  it("D6 labels the customer stage before any instruction using the existing validated serializer", () => {
    const options = { runtimeImage: "runtime:test", name: "container-agent", revision: 1, studio: true,
      labels: { "org.omega.owner": 'owner-"quoted"', "org.omega.prefix": "private-fixture" } };
    const label = projectDockerfile(options).split("\n").find((line) => line.startsWith("LABEL "));
    const lines = containerDockerfile(options, IMAGE).split("\n");
    expect(label).toBeDefined();
    expect(lines[lines.indexOf(`FROM ${IMAGE} AS omega-container`) + 1]).toBe(label);
    expect(lines[lines.indexOf("FROM omega-container") + 1]).toBe(label);
    expect(() => containerDockerfile({ ...options, labels: { "INVALID LABEL": "x" } }, IMAGE)).toThrow();
  });
});
