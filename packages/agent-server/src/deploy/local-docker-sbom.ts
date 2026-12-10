// `omega deploy sbom --local-docker`: one concern. A local revision's SBOM, read without starting the workload.
// deploy keeps a digest-checked copy of the document beside the record (sbom-r<n>.json, 0600, written from the image),
// so it is read from there: no docker call at all. Only when that copy is gone or no longer matches the recorded
// digest is the document read from the revision's image again, with `docker run --rm --network none --entrypoint cat`,
// which runs the image's `cat` and never its server or the project's code.

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { LocalDeployError, readLocalRecord, recordDirectory } from "./local-record.js";
import { parseSbom, SBOM_FILE_IN_IMAGE, sbomDigest, type Sbom } from "./sbom.js";

/** The largest SBOM document read or written (bytes). */
export const LOCAL_SBOM_MAX_BYTES = 16 * 1024 * 1024;

export interface LocalDockerSbomOptions {
  readonly projectRoot: string;
  readonly name: string;
  /** Default: the current revision. */
  readonly revision?: number;
  readonly docker?: DockerRunner;
}

export interface LocalDockerSbom {
  readonly revision: number;
  readonly sbom: Sbom;
  /** The document exactly as recorded. */
  readonly text: string;
  readonly sha256: string;
  readonly source: "record" | "image";
}

function recordedCopy(directory: string, file: string, sha256: string): string | undefined {
  // Only the revision's own file inside the record folder, and never a link.
  if (path.dirname(file) !== directory || !/^sbom-r\d+\.json$/u.test(path.basename(file))) return undefined;
  try {
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size > LOCAL_SBOM_MAX_BYTES) return undefined;
    const text = readFileSync(file, "utf8");
    return sbomDigest(text) === sha256 ? text : undefined;
  } catch { return undefined; }
}

/** The recorded revision's SBOM, or undefined when no local deployment has this name. */
export async function localDockerSbom(options: LocalDockerSbomOptions): Promise<LocalDockerSbom | undefined> {
  const record = readLocalRecord(options.projectRoot, options.name);
  if (record === undefined) return undefined;
  const revision = options.revision ?? record.current;
  if (revision === null || revision === undefined) throw new LocalDeployError(`${options.name} has no current revision; choose one with --revision <n>.`);
  const found = record.revisions.find((item) => item.revision === revision);
  if (found === undefined) throw new LocalDeployError(`${options.name} has no revision ${revision}.`);
  const summary = found.sbom;
  if (summary === undefined) throw new LocalDeployError(`Revision ${revision} of ${options.name} has no recorded SBOM (an image you supplied is not scanned).`);
  const directory = recordDirectory(options.projectRoot, options.name);
  let text = recordedCopy(directory, summary.file, summary.sha256), source: "record" | "image" = "record";
  if (text === undefined) {
    source = "image";
    text = await dockerOk(options.docker ?? spawnDocker(), ["run", "--rm", "--network", "none", "--entrypoint", "cat", found.image, SBOM_FILE_IN_IMAGE]);
    if (Buffer.byteLength(text) > LOCAL_SBOM_MAX_BYTES) throw new LocalDeployError(`The SBOM of revision ${revision} is larger than 16 MiB.`);
    if (sbomDigest(text) !== summary.sha256) throw new LocalDeployError(`The image's SBOM for revision ${revision} does not match the recorded digest.`);
  }
  return { revision, sbom: parseSbom(text), text, sha256: summary.sha256, source };
}
