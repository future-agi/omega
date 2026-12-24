import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_RUNTIME_CONTRACT, BUILD_KEY_RUNTIME_CONTRACT, MANAGED_REVISION_RUNTIME_CONTRACT, NON_ROOT_RUNTIME_CONTRACT, projectDockerfile, RUNTIME_CAPABILITIES, RUNTIME_CAPABILITIES_LABEL, RUNTIME_CONTRACT, runtimeDockerfile, TOKEN_DIGEST_RUNTIME_CONTRACT
} from "./dockerfile.js";
import { runArgs } from "./local-docker.js";
import { deploymentNameFrom, localNames } from "./local-record.js";
import { sbomInstructions } from "./sbom.js";

describe("the local Docker templates", () => {
  it("keeps feature contracts cumulative and requires the non-root runtime contract", () => {
    expect(TOKEN_DIGEST_RUNTIME_CONTRACT).toBe("2");
    expect(BUILD_KEY_RUNTIME_CONTRACT).toBe("3");
    expect(NON_ROOT_RUNTIME_CONTRACT).toBe("4");
    // Generic bridges remain contract 5; checkout images additionally provide the Node child runtime.
    expect(BRIDGE_RUNTIME_CONTRACT).toBe("5");
    expect(RUNTIME_CONTRACT).toBe("7");
    expect(MANAGED_REVISION_RUNTIME_CONTRACT).toBe("7");
    expect(runtimeDockerfile({ baseImage: "node:22-bookworm-slim" })).toContain('org.omega.runtime.contract="7"');
  });

  it("names what its server understands in a label of the runtime image and of the published server images", () => {
    expect(RUNTIME_CAPABILITIES).toEqual(["platform-token-digest"]);
    const label = 'org.omega.runtime.capabilities="platform-token-digest"';
    for (const source of ["checkout", "package"] as const) {
      expect(runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source })).toContain(`\nLABEL ${label}\n`);
    }
    // A release build's own labels stand beside it and cannot replace it.
    const labels = { "org.opencontainers.image.version": "1.2.3", [RUNTIME_CAPABILITIES_LABEL]: "other" };
    const released = runtimeDockerfile({ baseImage: "node:22-bookworm-slim", labels });
    expect(released).toContain('org.opencontainers.image.version="1.2.3"');
    expect(released.match(/org\.omega\.runtime\.capabilities="[^"]*"/g)).toEqual([label]);
    // The published images that run omega serve, whose Dockerfiles are written by hand.
    for (const name of ["agent-server", "studio"]) {
      expect(readFileSync(new URL(`../../../../docker/${name}.Dockerfile`, import.meta.url), "utf8"), name).toContain(`      ${label}\n`);
    }
    // A project image inherits the label from the runtime it is built FROM, so it does not set it again.
    expect(projectDockerfile({ runtimeImage: "r:1", name: "fixture", revision: 1, studio: true })).not.toContain(RUNTIME_CAPABILITIES_LABEL);
  });
  it("builds the project image FROM the runtime, read-only bundle, stamped revision, health check and omega serve", () => {
    const text = projectDockerfile({ runtimeImage: "omega-serve-runtime:local", name: "serve-fixture", revision: 3, studio: true });
    expect(text).toMatch(/^FROM omega-serve-runtime:local$/m);
    expect(text).toMatch(/^ADD project\.tar\.gz \/srv\/omega\/app\/$/m);
    expect(text).toMatch(/^ENV OMEGA_DEPLOY_NAME=serve-fixture OMEGA_DEPLOY_REVISION=3$/m);
    expect(text).toContain("HEALTHCHECK");
    // The SBOM is written as root from what the image holds, and the image runs as `node` again afterwards.
    expect(text).toContain("COPY omega-sbom.mjs /srv/omega/sbom/collect.mjs\nUSER root\nRUN node /srv/omega/sbom/collect.mjs > /srv/omega/sbom/sbom.json\nUSER node");
    expect(text).toContain('CMD ["serve","--project","/srv/omega/app","--host","0.0.0.0","--port","8080","--store","/data/studio.sqlite","--grace-ms","20000","--studio"]');
    expect(projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false })).not.toContain("--studio");
    // Labels, when given, are one LABEL instruction straight after FROM: every image the build commits has them.
    const labelled = projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false, labels: { "org.omega.deploy.name": "n", "org.omega.deploy.revision": "1" } });
    expect(labelled.split("\n").filter((line) => line !== "" && !line.startsWith("#")).slice(0, 2))
      .toEqual(["FROM r", 'LABEL org.omega.deploy.name="n" org.omega.deploy.revision="1"']);
    expect(() => projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false, labels: { "Bad Key": "x" } })).toThrow("Label key");
  });

  it("keeps the project Dockerfile byte-identical when no build command is provided", () => {
    expect(projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false })).toBe([
      "# Omega deployment n, revision 1: a project bundle served by `omega serve`.",
      "FROM r",
      "ADD project.tar.gz /srv/omega/app/",
      ...sbomInstructions(),
      "ENV OMEGA_DEPLOY_NAME=n OMEGA_DEPLOY_REVISION=1 OMEGA_SERVE_NO_STUDIO=1",
      `HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8080/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]`,
      'CMD ["serve","--project","/srv/omega/app","--host","0.0.0.0","--port","8080","--store","/data/studio.sqlite","--grace-ms","20000"]',
      ""
    ].join("\n"));
  });

  it("runs the build command as node with a writable project after ADD and before the SBOM", () => {
    const options = { runtimeImage: "r", name: "n", revision: 1, studio: false };
    const text = projectDockerfile({ ...options, buildCommand: ["npm", "run", "build"] });
    const build = [
      "USER root",
      'RUN ["chown","-R","node:node","/srv/omega/app"]',
      "USER node",
      "WORKDIR /srv/omega/app",
      'RUN ["npm","run","build"]',
      "USER root",
      'RUN ["chown","-R","root:root","/srv/omega/app"]',
      'RUN ["chmod","-R","a+rX,go-w","/srv/omega/app"]',
      "USER node",
      ""
    ].join("\n");
    expect(text).toContain(`ADD project.tar.gz /srv/omega/app/\n${build}${sbomInstructions().join("\n")}`);
    expect(text.replace(build, "")).toBe(projectDockerfile(options));
  });

  it("restores root ownership and read-only project modes after the build and keeps the no-command USER", () => {
    const options = { runtimeImage: "r", name: "n", revision: 1, studio: false };
    const withoutBuild = projectDockerfile(options);
    const text = projectDockerfile({ ...options, buildCommand: ["npm", "run", "build"] });
    expect(text).toContain([
      'RUN ["npm","run","build"]',
      "USER root",
      'RUN ["chown","-R","root:root","/srv/omega/app"]',
      'RUN ["chmod","-R","a+rX,go-w","/srv/omega/app"]',
      "USER node",
      ...sbomInstructions()
    ].join("\n"));
    const users = (dockerfile: string) => dockerfile.split("\n").filter((line) => line.startsWith("USER "));
    const runtimeUser = users(runtimeDockerfile({ baseImage: "node:22-bookworm-slim" })).at(-1);
    expect(runtimeUser).toBe("USER node");
    const beforeSbom = text.slice(0, text.indexOf(sbomInstructions()[0]!));
    expect(users(beforeSbom).at(-1)).toBe(runtimeUser);
    expect(users(text).at(-1)).toBe(users(withoutBuild).at(-1));
    expect(users(text).at(-1)).toBe(runtimeUser);
  });

  it("JSON-escapes quotes in build command arguments without adding a shell", () => {
    const buildCommand = ["node", "-e", 'console.log("build")'];
    const text = projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false, buildCommand });
    const instruction = text.split("\n").find((line) => line.startsWith('RUN ["node",'));
    expect(instruction).toBe('RUN ["node","-e","console.log(\\"build\\")"]');
    expect(JSON.parse(instruction!.slice(4))).toEqual(buildCommand);
  });

  it("changes only the base line between the Debian default and a pinned Wolfi runtime", () => {
    // Rebase-proof form of "Debian stays byte-identical": build.imageDistro never edits runtimeDockerfile (dockerfile.ts),
    // so the Debian text with its FROM line swapped must equal the Wolfi text exactly.
    const debianBase = "node:22-bookworm-slim";
    const wolfiBase = `registry.example.com/team/wolfi-runtime@sha256:${"a".repeat(64)}`;
    const debian = runtimeDockerfile({ baseImage: debianBase });
    expect(debian.split("\n")).toContain(`FROM ${debianBase}`);
    expect(debian.replace(`FROM ${debianBase}\n`, `FROM ${wolfiBase}\n`)).toBe(runtimeDockerfile({ baseImage: wolfiBase }));
  });

  it.each(["checkout", "package"] as const)("keeps the node user and smoke checks on a pinned Wolfi %s base", (source) => {
    const baseImage = `registry.example.com/team/wolfi-runtime@sha256:${"a".repeat(64)}`;
    const text = runtimeDockerfile({ baseImage, source });
    expect(text).toContain(`FROM ${baseImage}\n`);
    expect(text).toContain("chown node:node /data");
    expect(text).toContain("USER node\nRUN omega serve --help > /dev/null\n");
    expect(text).toBe(runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source })
      .replace("FROM node:22-bookworm-slim\n", `FROM ${baseImage}\n`));
  });

  it("makes the runtime run omega as the unprivileged node user with /data writable", () => {
    const text = runtimeDockerfile({ baseImage: "node:22-bookworm-slim" });
    expect(text).toMatch(/^FROM node:22-bookworm-slim\nLABEL org\.omega\.runtime="serve" org\.omega\.runtime\.contract="7" org\.omega\.runtime\.source="checkout"$/m);
    expect(text).toContain("exec node /srv/omega/dist/index.js");
    // Built from omega's own installed package: its bin is the entry, and the label says where it came from.
    const fromPackage = runtimeDockerfile({ baseImage: "node:22-bookworm-slim", entry: "omega-launch.cjs", source: "package" });
    expect(fromPackage).toMatch(/^LABEL org\.omega\.runtime="serve" org\.omega\.runtime\.contract="7" org\.omega\.runtime\.source="package"$/m);
    expect(fromPackage).toContain("exec node /srv/omega/omega-launch.cjs");
    expect(fromPackage).not.toContain("dist/index.js");
    for (const entry of ["../etc/passwd", "x; rm -rf /", "a b"]) expect(() => runtimeDockerfile({ baseImage: "node:22", entry })).toThrow(/not a plain path/);
    expect(text).toContain("chown node:node /data");
    expect(text).toMatch(/^USER node$/m);
    expect(text).toContain('ENTRYPOINT ["omega"]');
    expect(text).toContain("omega serve --help");
  });

  it.each(["checkout", "package"] as const)("normalizes copied %s runtime modes before switching to node", (source) => {
    const text = runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source });
    expect(text).toContain("COPY omega/ /srv/omega/\nRUN chmod -R a+rX,go-w /srv/omega\n");
    expect(text.indexOf("RUN chmod -R a+rX,go-w /srv/omega")).toBeLessThan(text.indexOf("USER node"));
    // COPY keeps root ownership: node can read code, but cannot modify it.
    expect(text).not.toMatch(/COPY --chown|chown[^\n]*\/srv\/omega/);
  });

  it.each(["checkout", "package"] as const)("smoke-tests the %s runtime as node, never root", (source) => {
    const text = runtimeDockerfile({ baseImage: "node:22-bookworm-slim", source });
    const instructions = text.split("\n");
    const smoke = instructions.filter((line) => line.includes("omega serve --help"));
    expect(smoke).toEqual(["RUN omega serve --help > /dev/null"]);
    const beforeSmoke = instructions.slice(0, instructions.indexOf(smoke[0]!));
    expect(beforeSmoke.filter((line) => line.startsWith("USER ")).at(-1)).toBe("USER node");
    expect(instructions.filter((line) => line.startsWith("USER ")).at(-1)).toBe("USER node");
  });

  it("makes 0700/0600 runtime trees readable without making data executable or code writable by node", () => {
    const text = runtimeDockerfile({ baseImage: "node:22-bookworm-slim" });
    const normalize = text.match(/^RUN chmod -R (\S+) \/srv\/omega$/m);
    expect(normalize).not.toBeNull();
    const root = mkdtempSync(path.join(tmpdir(), "omega-runtime-modes-"));
    try {
      // Explicit modes reproduce umask 077 without changing the test process's global umask.
      const directories = ["", "dist", "bin", "node_modules", "node_modules/dep"];
      for (const directory of directories) {
        mkdirSync(path.join(root, directory), { recursive: true });
        chmodSync(path.join(root, directory), 0o700);
      }
      const files = ["dist/index.js", "omega-runtime-image.json", "node_modules/dep/index.js"];
      for (const file of files) writeFileSync(path.join(root, file), "fixture\n", { mode: 0o600 });
      writeFileSync(path.join(root, "bin/omega"), "#!/bin/sh\n", { mode: 0o700 });
      writeFileSync(path.join(root, "package.json"), "{}\n");
      chmodSync(path.join(root, "package.json"), 0o666);
      symlinkSync("dep", path.join(root, "node_modules/linked-dep"));
      execFileSync("chmod", ["-R", normalize![1]!, root]);
      for (const directory of directories) expect(statSync(path.join(root, directory)).mode & 0o777).toBe(0o755);
      for (const file of [...files, "package.json", "node_modules/linked-dep/index.js"]) {
        expect(statSync(path.join(root, file)).mode & 0o777).toBe(0o644);
      }
      expect(statSync(path.join(root, "bin/omega")).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes on loopback only and passes secrets by name, never by value", () => {
    const args = runArgs({
      container: "sd-x-r1", image: "sd-x:r1", port: 41234, volume: "sd-x-data", prefix: "sd", name: "x", revision: 1,
      env: { GREETING: "hello" }, secrets: ["API_KEY"]
    });
    expect(args).toContain("127.0.0.1:41234:8080");
    expect(args).toContain("sd-x-data:/data");
    expect(args).toContain("GREETING=hello");
    const at = args.indexOf("API_KEY");
    expect(args[at - 1]).toBe("--env");
    expect(args.join(" ")).not.toMatch(/API_KEY=/);
    expect(args.join(" ")).not.toMatch(/OMEGA_SERVE_TOKEN=/);
    expect(args).toContain("OMEGA_BRIDGE_DEPLOY_DECLARED_ENV=API_KEY,GREETING");
    expect(args.at(-1)).toBe("sd-x:r1");
  });

  it("passes --secret and --env names in OMEGA_BRIDGE_DEPLOY_DECLARED_ENV (names only, excluding reserved prefixes)", () => {
    const args = runArgs({
      container: "sd-lg-r1", image: "sd-lg:r1", port: 41235, volume: "sd-lg-data", prefix: "sd", name: "lg", revision: 1,
      env: { FOO_SETTING: "bar" },
      secrets: ["OPENROUTER_API_KEY", "QA_PLAIN_SECRET"]
    });
    expect(args).toContain("OMEGA_BRIDGE_DEPLOY_DECLARED_ENV=FOO_SETTING,OPENROUTER_API_KEY,QA_PLAIN_SECRET");
    expect(args.join(" ")).not.toMatch(/OPENROUTER_API_KEY=/);
    expect(args.join(" ")).not.toMatch(/QA_PLAIN_SECRET=/);
  });

  it("names resources from a prefix and a valid deployment name", () => {
    expect(localNames("sd", "serve-fixture")).toMatchObject({ repository: "sd-serve-fixture", volume: "sd-serve-fixture-data" });
    expect(localNames("sd", "serve-fixture").container(2)).toBe("sd-serve-fixture-r2");
    expect(localNames("sd", "serve-fixture").image(2)).toBe("sd-serve-fixture:r2");
    expect(() => localNames("SD", "x")).toThrow("Resource prefix");
    expect(() => localNames("sd", "X y")).toThrow("Deployment name");
    expect(deploymentNameFrom("My Studio_Project!")).toBe("my-studio-project");
    expect(deploymentNameFrom("123")).toBe("omega-project");
  });
});
