// The pinned customer base keeps its executable; Omega supplies the ordinary non-root serve runtime.
import { existsSync } from "node:fs";
import { readBundleInput } from "./bundle-secret-files.js";
import path from "node:path";
import { parseStudioProjectManifest, STUDIO_PROJECT_MANIFEST_FILE } from "@omega/studio-protocol";
import { projectDockerfile, type ProjectDockerfileOptions } from "./dockerfile.js";
export function containerImageOf(root: string): string | undefined {
  const file = path.join(root, STUDIO_PROJECT_MANIFEST_FILE);
  if (!existsSync(file)) return undefined;
  const raw = parseManifestJson(readBundleInput(file));
  const image = parseStudioProjectManifest(raw).bridge?.image;
  if (image !== undefined && (raw.build?.systemPackages?.length || raw.build?.dockerfileLines?.length)) {
    throw new Error("bridge.image must carry its system dependencies; install them in the pinned image instead of build.systemPackages or build.dockerfileLines.");
  }
  return image;
}

/** Linux/glibc bases supply Node's native dependencies; customer libraries are never replaced. */
export function containerDockerfile(options: ProjectDockerfileOptions, image?: string): string {
  if (image === undefined) return projectDockerfile(options);
  const project = projectDockerfile({ ...options, runtimeImage: "omega-container" });
  return [
    `FROM ${options.runtimeImage} AS omega-runtime`,
    `FROM ${image} AS omega-container`,
    // Reuse the project template's validated serialization before any intermediate layer is created.
    ...project.split("\n").filter((line) => line.startsWith("LABEL ")),
    "USER root",
    "RUN test ! -e /opt/omega-runtime && test ! -L /opt/omega-runtime && test ! -e /srv/omega && test ! -L /srv/omega || { echo 'bridge.image reserves /opt/omega-runtime and /srv/omega' >&2; exit 1; }",
    "COPY --from=omega-runtime /usr/local/bin/node /opt/omega-runtime/bin/node",
    "COPY --from=omega-runtime /usr/local/bin/omega /opt/omega-runtime/bin/omega",
    "COPY --from=omega-runtime /srv/omega/ /srv/omega/",
    "RUN if ! id node > /dev/null 2>&1; then useradd --uid 1000 --no-create-home --user-group node; fi \\",
    " && test \"$(id -u node)\" -eq 1000 && test \"$(id -g node)\" -eq 1000 \\",
    " || { echo 'bridge.image requires node UID/GID 1000' >&2; exit 1; }",
    "RUN mkdir -p /data && chown node:node /data",
    "RUN chmod -R a+rX,go-w /srv/omega /opt/omega-runtime",
    "ENV PATH=/opt/omega-runtime/bin:${PATH} NODE_ENV=production HOME=/data",
    "WORKDIR /data",
    "USER node",
    "RUN omega serve --help > /dev/null || { echo 'bridge.image requires Node-compatible glibc and shared libraries' >&2; exit 1; }",
    'ENTRYPOINT ["omega"]',
    project,
    // image is consumed by deployment, not the worker: keep existing contract-5 runtimes compatible.
    "USER root",
    `RUN node -e ${JSON.stringify("const fs=require('node:fs'); const f='/srv/omega/app/omega.studio.json'; const m=JSON.parse(fs.readFileSync(f,'utf8')); delete m.bridge.image; fs.writeFileSync(f,JSON.stringify(m));")}`,
    "USER node"
  ].join("\n");
}

function parseManifestJson(text: string): { build?: { systemPackages?: readonly unknown[]; dockerfileLines?: readonly unknown[] } } {
  try { return JSON.parse(text) as { build?: { systemPackages?: readonly unknown[]; dockerfileLines?: readonly unknown[] } }; }
  catch (error) { throw new Error(`${STUDIO_PROJECT_MANIFEST_FILE} is not valid JSON: ${jsonReason(error)}`); }
}

// JSON.parse's reason as the parser's kind of error and its line and column only, never any text of the file it read.
import { jsonParseReason as jsonReason } from "@omega/studio";
