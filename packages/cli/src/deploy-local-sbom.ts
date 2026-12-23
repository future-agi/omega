// `omega deploy sbom --local-docker`: a local revision's SBOM (omega-sbom/1), as the control-plane sbom prints it: format,
// component count and the first 20 components; --json prints the whole document; --out writes it to a NEW file.
// The document is read from the record's digest-checked copy (see local-docker-sbom.ts); nothing here starts a container
// unless that copy is gone. Credentials are not read.
import { closeSync, constants, fchmodSync, openSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { deploymentNameFrom, localDockerSbom, type DockerRunner } from "@omega/agent-server";
import { readFileSync } from "node:fs";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { sbomOutCheck } from "./deploy-sbom.js";
import { cutForDisplay } from "./display-cut.js";
import { ownField } from "./own-fields.js";
import { notFoundLine } from "./deploy-local-management.js";

const SHOWN_COMPONENTS = 20;
const HINT = "Deploy with omega deploy --local-docker, or check --project, --name and --revision.";

export function localManagementLocation(parsed: DeployArgs): { projectRoot: string; name: string } {
  const projectPath = ownField(parsed, "projectPath") ?? process.cwd();
  const projectRoot = path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath;
  let name = ownField(parsed, "name");
  if (name === undefined) {
    let projectName = path.basename(projectRoot);
    try {
      const manifest: unknown = readJsonFileSync(path.join(projectRoot, "omega.studio.json"));
      if (manifest !== null && typeof manifest === "object" && Object.hasOwn(manifest, "name") && typeof (manifest as { name: unknown }).name === "string") projectName = (manifest as { name: string }).name;
    } catch { /* A manifest is optional for local management. */ }
    name = deploymentNameFrom(projectName);
  }
  return { projectRoot, name };
}

/** A NEW file: exclusive create, no symlink followed, 0600; a file this call could not finish is removed. */
function writeNewFile(file: string, content: string): void {
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    const code = error instanceof Error ? ownField(error, "code") : undefined;
    throw new Error(`--out ${file}: could not create it (${typeof code === "string" ? code : "unknown error"}). Choose another --out.`);
  }
  try {
    fchmodSync(fd, 0o600);
    const bytes = Buffer.from(content, "utf8");
    for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
    closeSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(file); } catch { /* reported below */ }
    throw new Error(`--out ${file}: could not write it (${error instanceof Error ? String(ownField(error, "code") ?? "unknown error") : "unknown error"}); the partial file was removed.`);
  }
}

export async function localSbomCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, docker?: DockerRunner): Promise<number> {
  const out = ownField(parsed, "out"), revision = ownField(parsed, "revision"), json = ownField(parsed, "json") === true;
  if (out !== undefined) sbomOutCheck(out);
  const { projectRoot, name } = localManagementLocation(parsed);
  const safe = (value: string) => output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
  let found;
  try {
    found = await localDockerSbom({ projectRoot, name, ...(revision === undefined ? {} : { revision }), ...(docker === undefined ? {} : { docker }) });
  } catch (error) {
    io.printError(safe(`${error instanceof Error ? error.message : "Could not read the SBOM."} ${HINT}`));
    return 1;
  }
  if (found === undefined) { io.printError(safe(notFoundLine(name, projectRoot))); return 1; }
  const components = [...found.sbom.runtime, ...found.sbom.project], count = components.length;
  const summary = `${name} revision ${found.revision} SBOM: ${found.sbom.format}, ${count} component${count === 1 ? "" : "s"} (${found.sbom.runtime.length} runtime, ${found.sbom.project.length} project); node ${found.sbom.node}.`;
  if (out !== undefined) {
    writeNewFile(out, found.text.endsWith("\n") ? found.text : `${found.text}\n`);
    io.print(safe(`Wrote ${out} (${summary})`));
    return 0;
  }
  if (json) {
    io.print(JSON.stringify(output.value(found.sbom), null, 2).replace(/[\u007f-\u009f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
    return 0;
  }
  io.print(safe(summary));
  for (const item of components.slice(0, SHOWN_COMPONENTS)) io.print(`  ${cutForDisplay(safe(item.name), 80, "…")}  ${cutForDisplay(safe(item.version), 40, "…")}`);
  if (count > SHOWN_COMPONENTS) io.print(`  … and ${count - SHOWN_COMPONENTS} more; --json or --out <new file> lists all.`);
  return 0;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "./json-file.js";
