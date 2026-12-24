// Python dependency metadata is layered before source; TOML is parsed only inside the image builder.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { requireBundleInput } from "../bundle-secret-files.js";
import { STAGE_DIR_IN_IMAGE, type ImageStage, type StagePlan } from "./types.js";

const VENV = `${STAGE_DIR_IN_IMAGE}/python/venv`;
const PIP = `${VENV}/bin/python -m pip --disable-pip-version-check --no-input --no-cache-dir`;
const HELPER = "omega-pep621.py";
const EXPORT = String.raw`import sys
if sys.version_info < (3, 11):
    raise SystemExit("pyproject.toml parsing needs Python 3.11+; add requirements.txt")
import re
import tomllib
from urllib.parse import urlsplit
from pip._vendor.packaging.requirements import Requirement, InvalidRequirement
FIX = "Add requirements.txt or move dependencies to [project]."
try:
    with open("pyproject.toml", "rb") as source:
        project = tomllib.load(source).get("project")
except (OSError, tomllib.TOMLDecodeError, UnicodeError, RecursionError):
    raise SystemExit(FIX)
deps = project.get("dependencies") if isinstance(project, dict) else None
dynamic = project.get("dynamic", []) if isinstance(project, dict) else []
if not isinstance(deps, list) or not isinstance(dynamic, list) or "dependencies" in dynamic:
    raise SystemExit(FIX)
for item in deps:
    if not isinstance(item, str) or item.splitlines() != [item] or any((ord(c) < 32 and c != "\t") or ord(c) == 127 for c in item):
        raise SystemExit(FIX)
    try:
        requirement = Requirement(item)
        url = requirement.url
        if url and (urlsplit(url).scheme.lower() in ("", "file") or re.match(r"^[A-Za-z]:[\\/]", url)):
            raise ValueError("local artifact")
    except (InvalidRequirement, ValueError):
        raise SystemExit(FIX)
with open("requirements.txt", "w", encoding="utf-8", newline="\n") as output:
    output.write("\n".join(item.strip() for item in deps) + ("\n" if deps else ""))
`;

function metadata(root: string, name: string): string | undefined {
  const file = path.join(root, name);
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (before === undefined) return undefined;
  if (!before.isFile()) throw new Error(`${name} must be regular project metadata, not a symlink or directory.`);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${name} as regular project metadata (symlinks are not supported).`);
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(`${name} must be a regular metadata file of at most 1 MiB.`);
    if (stat.dev !== before.dev || stat.ino !== before.ino) throw new Error(`${name} changed while reading metadata; retry.`);
    requireBundleInput(file, stat);
    const bytes = readFileSync(fd);
    if (bytes.length > 1024 * 1024) throw new Error(`${name} exceeds the 1 MiB metadata limit.`);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${name} must contain valid UTF-8 metadata.`);
    return text;
  } finally { closeSync(fd); }
}

function needsSource(line: string): boolean {
  const value = line.trim();
  if (value === "" || value.startsWith("#")) return false;
  if (/^(?:\.{1,2}(?:[\\/\s]|$)|[\/~]|file:|[A-Za-z]:[\\/]|-e|--editable|-[rc]|--requirement|--constraint)/i.test(value) ||
      /@\s*(?:file:|[./~]|[A-Za-z]:[\\/])/i.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  return /^[^\s;]+[\\/]/.test(value) || /^[^\s;]+\.(?:whl|zip|tar(?:\.[a-z0-9]+)?|tgz)(?:\s|#|$)/i.test(value);
}

export const pythonDependenciesStage: ImageStage = {
  id: "python",
  plan({ root }): StagePlan | undefined {
    const requirements = metadata(root, "requirements.txt");
    const project = metadata(root, "pyproject.toml");
    if (requirements === undefined && project === undefined) return undefined;
    const lock = metadata(root, "requirements.lock");
    const selected = lock !== undefined ? "requirements.lock" : requirements !== undefined ? "requirements.txt" : "pyproject.toml";
    const files: Record<string, string> = {};
    if (requirements !== undefined) files["requirements.txt"] = requirements;
    if (project !== undefined) files["pyproject.toml"] = project;
    if (lock !== undefined) files["requirements.lock"] = lock;
    if (selected === "pyproject.toml") files[HELPER] = EXPORT;
    else if (files[selected]!.split(/\r?\n/).some(needsSource)) {
      throw new Error("Use a self-contained requirements.txt export without local projects, editable installs or included files.");
    }
    const input = selected === "pyproject.toml" ? "requirements.txt" : selected;
    const ignored = ["uv.lock", "poetry.lock"].filter((name) => lstatSync(path.join(root, name), { throwIfNoEntry: false }) !== undefined);
    const base = [
      "RUN apt-get update \\",
      " && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends python3 python3-venv \\",
      " && rm -rf /var/lib/apt/lists/*"
    ];
    const builder = [
      ...(selected === "pyproject.toml" ? ['RUN python3 -I -c \'import sys; sys.exit(0 if sys.version_info >= (3, 11) else "pyproject.toml parsing needs Python 3.11+; add requirements.txt")\''] : []),
      `RUN umask 022 && python3 -m venv ${VENV}`,
      `RUN ${PIP} install --upgrade pip==24.3.1`,
      ...(selected === "pyproject.toml" ? [`RUN ${VENV}/bin/python -I -B ${HELPER}`] : []),
      `RUN ${PIP} install -r ${input} && chmod -R a+rX,go-w ${VENV}`
    ];
    const final = [`COPY --from=python ${VENV} ${VENV}`, `ENV PATH="${VENV}/bin:$PATH"`];
    return {
      id: "python", files, base, builder, final,
      key: JSON.stringify(["python-dependencies-v1", files, base, builder, final]),
      summary: `python: dependencies from ${selected}` + (ignored.length === 0 ? "" :
        `; ${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} not honoured; installing from ${selected} ranges. Add requirements.txt (e.g. uv export / poetry export) to pin.`)
    };
  }
};
