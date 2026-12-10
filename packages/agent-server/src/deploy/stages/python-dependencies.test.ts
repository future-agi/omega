import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_BUILD_CONFIG } from "../build-config.js";
import { dependencyImage } from "./generator.js";
import { pythonDependenciesStage } from "./python-dependencies.js";
import type { StagePlan } from "./types.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-python-deps-")); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
const put = (name: string, body: string) => writeFile(path.join(root, name), body);
const plan = () => pythonDependenciesStage.plan({ root, build: EMPTY_BUILD_CONFIG });
const requiredPlan = (): StagePlan => {
  const result = plan();
  expect(result).toBeDefined();
  return result!;
};
const image = (stage = requiredPlan()) => dependencyImage({
  from: "omega-serve-runtime:local", fromId: "sha256:runtime", plans: [stage], labels: {}
});
const pep621 = '[project]\nname = "sample"\nversion = "1.0.0"\ndependencies = ["httpx>=0.27"]\n';
const HELPER = "omega-pep621.py";
const FIX = "Add requirements.txt or move dependencies to [project].";
const PINNED_PYTHON = process.env.OMEGA_TEST_PINNED_PYTHON;

// Executes only the generated exporter, never an install or project code.
// Other cases retain their Python >=3.11 fixture; grammar requires the explicit pip pin below.
async function exportInBuilder(source: string, older = false, python = PINNED_PYTHON || process.env.OMEGA_TEST_PYTHON || "python3") {
  await put("pyproject.toml", source);
  const stage = requiredPlan();
  expect(stage.files[HELPER]).toBeDefined();
  const builder = await mkdtemp(path.join(tmpdir(), "omega-pep621-builder-"));
  try {
    for (const [name, contents] of Object.entries(stage.files)) await writeFile(path.join(builder, name), contents);
    const args = older
      ? ["-I", "-B", "-c", `import sys\nsys.version_info = (3, 10, 0, 'final', 0)\n${stage.files[HELPER]}`]
      : ["-I", "-B", HELPER];
    const result = spawnSync(python, args, { cwd: builder, encoding: "utf8", timeout: 10_000 });
    if (result.error) throw result.error;
    return { stage, status: result.status, stderr: result.stderr, stdout: result.stdout,
      requirements: result.status === 0 ? await readFile(path.join(builder, "requirements.txt"), "utf8") : undefined };
  } finally { await rm(builder, { recursive: true, force: true }); }
}

describe("Python dependency metadata planning", () => {
  it("keeps a project with neither Python metadata file unchanged", () => {
    expect(plan()).toBeUndefined();
  });

  it("does not activate for orphan lockfiles", async () => {
    await put("requirements.lock", "httpx==0.27.2\n");
    await put("uv.lock", "version = 1\n");
    await put("poetry.lock", "# ignored\n");
    expect(plan()).toBeUndefined();
  });

  it("does not activate for a Node manifest alone", async () => {
    await put("package.json", '{"dependencies":{"example":"1.0.0"}}');
    expect(plan()).toBeUndefined();
  });

  it("plans requirements.txt without any Node or Studio manifest", async () => {
    const raw = "httpx==0.27.2\n";
    await put("requirements.txt", raw);
    const stage = requiredPlan();
    expect(stage.id).toBe("python");
    expect(stage.files["requirements.txt"]).toBe(raw);
    expect(stage.files[HELPER]).toBeUndefined();
    expect(stage.builder!.join("\n")).toMatch(/-r requirements\.txt/);
    expect(stage.summary).toContain("requirements.txt");
  });

  it("plans pyproject-only dependencies as builder metadata, not project source", async () => {
    await put("pyproject.toml", pep621);
    await put("agent.py", 'raise RuntimeError("must not import")\n');
    const stage = requiredPlan();
    expect(stage.files["pyproject.toml"]).toBe(pep621);
    expect(stage.files[HELPER]).toContain("import tomllib");
    expect(stage.files["requirements.txt"]).toBeUndefined();
    const spec = image(stage);
    expect(Object.keys(spec.files).every((name) => name.startsWith("stages/python/"))).toBe(true);
    expect(Object.keys(spec.files).some((name) => /agent\.py|package\.json/.test(name))).toBe(false);
    expect(spec.dockerfile).not.toMatch(/pip[^\n]*install\s+\.|COPY\s+\.\s|PYTHONPATH/);
    expect(spec.dockerfile).not.toContain("project.tar.gz");
    const builder = stage.builder!.join("\n");
    expect(builder).toContain(`-I -B ${HELPER}`);
    expect(builder.indexOf("install --upgrade pip==24.3.1")).toBeLessThan(builder.indexOf(`-I -B ${HELPER}`));
    expect(builder.indexOf(`-I -B ${HELPER}`)).toBeLessThan(builder.indexOf("install -r requirements.txt"));
    expect(stage.summary).toContain("pyproject.toml");
    expect(stage.summary).not.toMatch(/reproducible|frozen|locked/i);
  });

  it("plans pyproject with no host interpreter and no network call", async () => {
    await put("pyproject.toml", pep621);
    const previous = process.env.PATH;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("plan must not fetch"); });
    try {
      process.env.PATH = "";
      expect(requiredPlan().files[HELPER]).toContain("import tomllib");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });

  it("gives requirements.txt precedence while binding both raw metadata files", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    await put("pyproject.toml", '[tool.poetry.dependencies]\npython = "^3.11"\n');
    const first = requiredPlan();
    expect(first.builder!.join("\n")).toMatch(/-r requirements\.txt/);
    expect(first.files[HELPER]).toBeUndefined();
    await put("pyproject.toml", '[tool.poetry.dependencies]\npython = "^3.12"\n');
    expect(requiredPlan().key).not.toBe(first.key);
  });

  it("prefers pip-compatible requirements.lock over both metadata inputs", async () => {
    await put("requirements.txt", "httpx>=0.27\n");
    await put("pyproject.toml", pep621);
    await put("requirements.lock", "httpx==0.27.2\n");
    const first = requiredPlan();
    expect(first.files["requirements.lock"]).toBe("httpx==0.27.2\n");
    expect(first.files[HELPER]).toBeUndefined();
    expect(first.builder!.join("\n")).toMatch(/-r requirements\.lock/);
    expect(first.summary).toContain("requirements.lock");
    await put("requirements.lock", "httpx==0.28.0\n");
    expect(requiredPlan().key).not.toBe(first.key);
  });

  it("allows requirements.lock to supply dependencies for a Poetry-only pyproject", async () => {
    await put("pyproject.toml", '[tool.poetry]\nname = "sample"\n');
    await put("requirements.lock", "httpx==0.27.2\n");
    expect(requiredPlan().builder!.join("\n")).toContain("-r requirements.lock");
  });

  it("warns once through the summary for both ignored manager locks", async () => {
    await put("pyproject.toml", pep621);
    await put("uv.lock", "version = 1\n");
    await put("poetry.lock", "# another format\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const spec = image();
    expect(spec.summaries).toHaveLength(1);
    const summary = spec.summaries[0]!;
    expect(summary).toContain("uv.lock");
    expect(summary).toContain("poetry.lock");
    expect(summary.match(/not honoured/g)).toHaveLength(1);
    expect(summary).toMatch(/installing from pyproject\.toml ranges/);
    expect(summary).toMatch(/Add requirements\.txt/);
    expect(summary).toMatch(/uv export/);
    expect(summary).toMatch(/poetry export/);
    expect(summary).not.toMatch(/[\r\n]/);
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("names requirements.txt when a single uv lock is ignored", async () => {
    await put("requirements.txt", "httpx>=0.27\n");
    await put("uv.lock", "version = 1\n");
    expect(requiredPlan().summary).toContain("uv.lock is not honoured; installing from requirements.txt ranges");
  });

  it("names the selected requirements.lock when a poetry lock is ignored", async () => {
    await put("requirements.txt", "httpx>=0.27\n");
    await put("requirements.lock", "httpx==0.27.2\n");
    await put("poetry.lock", "# ignored\n");
    expect(requiredPlan().summary).toContain("poetry.lock is not honoured; installing from requirements.lock ranges");
  });

  it("executes tomllib on authors arrays and multiline descriptions without importing source", async () => {
    await put("agent.py", 'raise RuntimeError("must not import")\n');
    const result = await exportInBuilder(`[project]\nname = "sample"\nauthors = [{name = "Example Author"}]\ndescription = """A multiline description.\n[project]\ndependencies = ["wrong"]\n"""\ndependencies = ["httpx>=0.27"]\n[tool.example]\nconfig = {enabled = true}\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.requirements).toBe("httpx>=0.27\n");
    expect(result.stage.files["agent.py"]).toBeUndefined();
    await expect(readFile(path.join(root, "requirements.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves quoted markers, URL fragments, comments and multiline arrays in the builder", async () => {
    const result = await exportInBuilder(String.raw`# dependencies = ["wrong"]
[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"
[project] # project metadata
name = "sample"
dependencies = [
  'httpx>=0.27; python_version >= "3.11"', # real comment
  "demo @ https://example.invalid/demo.whl#sha256=abc",
  "typing-extensions; python_version < \"3.12\"",
]
[project.optional-dependencies]
dev = ["pytest"]
`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.requirements).toBe('httpx>=0.27; python_version >= "3.11"\ndemo @ https://example.invalid/demo.whl#sha256=abc\ntyping-extensions; python_version < "3.12"\n');
  });

  it("accepts an explicitly empty PEP621 dependency list", async () => {
    const result = await exportInBuilder("[project]\ndependencies = []\n");
    expect(result.status, result.stderr).toBe(0);
    expect(result.requirements).toBe("");
  });

  it("accepts legal leading and horizontal PEP508 whitespace", async () => {
    const result = await exportInBuilder('[project]\ndependencies = [" httpx>=0.27", "typing-extensions\\t>=4"]\n');
    expect(result.status, result.stderr).toBe(0);
    expect(result.requirements).toBe("httpx>=0.27\ntyping-extensions\t>=4\n");
  });

  it("refuses missing PEP621 dependencies at build time with the exact fix", async () => {
    const result = await exportInBuilder('[tool.poetry.dependencies]\nhttpx = "^0.27"\n');
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(FIX);
    expect(result.stderr).not.toContain("Traceback");
  });

  it("gives one clear line when the builder Python is older than 3.11", async () => {
    const result = await exportInBuilder(pep621, true);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("pyproject.toml parsing needs Python 3.11+; add requirements.txt");
    expect(result.stderr).not.toContain("Traceback");
  });

  it.each([
    ["dynamic dependencies", '[project]\ndynamic = ["dependencies"]\n'],
    ["malformed TOML", '[project\ndependencies = ["httpx"]\n'],
    ["inline dependency tables", '[project]\ndependencies = { httpx = "*" }\n'],
    ["non-string dependencies", '[project]\ndependencies = [42]\n'],
    ["duplicate dependencies", '[project]\ndependencies = ["httpx"]\ndependencies = ["other"]\n'],
    ["unterminated array", '[project]\ndependencies = ["httpx"\n'],
    ["requirements directives in a string", '[project]\ndependencies = ["-r other.txt"]\n'],
    ["escaped newline in a dependency", '[project]\ndependencies = ["httpx\\nother"]\n'],
    ["local direct reference", '[project]\ndependencies = ["demo @ file:./demo"]\n'],
    ["Unicode line separator", '[project]\ndependencies = ["httpx\\u0085--index-url https://example.invalid"]\n'],
    ["relative wheel reference", '[project]\ndependencies = ["demo @ dist/demo.whl"]\n']
  ])("refuses invalid PEP621 in the builder: %s", async (_name, source) => {
    const result = await exportInBuilder(source);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(FIX);
    expect(result.stderr).not.toContain("Traceback");
  });

  it.skipIf(!PINNED_PYTHON)(
    `refuses invalid PEP621 in the builder: malformed requirement grammar${PINNED_PYTHON ? "" : " [SKIPPED: set OMEGA_TEST_PINNED_PYTHON to a Python 3.11+ venv with pip 24.3.1]"}`,
    async () => {
      const version = spawnSync(PINNED_PYTHON!, ["-I", "-B", "-c",
        'import sys, pip; assert sys.version_info >= (3, 11); print(pip.__version__)'],
      { encoding: "utf8", timeout: 10_000 });
      if (version.error) throw version.error;
      expect(version.status, version.stderr).toBe(0);
      expect(version.stdout.trim(), "OMEGA_TEST_PINNED_PYTHON must provide pip 24.3.1").toBe("24.3.1");
      const result = await exportInBuilder('[project]\ndependencies = ["httpx>>=0.27"]\n', false, PINNED_PYTHON!);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(FIX);
      expect(result.stderr).not.toContain("Traceback");
    },
  );

  it.each([
    ["table replacing a value", '[project]\ndependencies = ["httpx"]\n[project.dependencies]\nfoo = "bar"\n'],
    ["value replacing a table", '[project.dependencies]\nfoo = "bar"\n[project]\ndependencies = ["httpx"]\n']
  ])("refuses conflicting TOML namespaces in the builder: %s", async (_name, source) => {
    const result = await exportInBuilder(source);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(FIX);
  });

  it.each([
    ["local project", ".\n"], ["editable project", "-e.\n"],
    ["included requirements", "-r other.txt\n"], ["included constraints", "-c constraints.txt\n"],
    ["local direct reference", "demo @ file:./demo\n"],
    ["relative wheel", "dist/demo-1.0-py3-none-any.whl\n"],
    ["bare file URL", "file:///data/dist/demo-1.0-py3-none-any.whl\n"],
    ["bare wheel", "demo-1.0-py3-none-any.whl\n"],
    ["relative archive", "dist/demo-1.0.tar.gz\n"],
    ["Windows local path", "C:\\dist\\demo.whl\n"]
  ])("refuses source-dependent requirements: %s", async (_name, source) => {
    await put("requirements.txt", source);
    expect(plan).toThrow(/self-contained requirements\.txt/);
  });

  it("refuses a local wheel selected through requirements.lock", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    await put("requirements.lock", "dist/demo-1.0-py3-none-any.whl\n");
    expect(plan).toThrow(/self-contained requirements\.txt/);
  });

  it("keeps remote URLs and ordinary requirements installable", async () => {
    const source = "https://example.invalid/demo.whl\nhttpx>=0.27\ndemo @ https://example.invalid/demo.tar.gz\n";
    await put("requirements.txt", source);
    expect(requiredPlan().files["requirements.txt"]).toBe(source);
  });

  it("refuses symlinked dependency metadata without following it", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "omega-python-outside-"));
    try {
      await writeFile(path.join(outside, "requirements.txt"), "httpx==0.27.2\n");
      await symlink(path.join(outside, "requirements.txt"), path.join(root, "requirements.txt"));
      expect(plan).toThrow(/requirements\.txt/);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it("refuses invalid UTF-8 rather than aliasing different raw bytes in the key", async () => {
    await writeFile(path.join(root, "requirements.txt"), Buffer.from([0xff]));
    expect(plan).toThrow(/UTF-8/);
  });

  it("refuses oversized dependency metadata", async () => {
    await put("requirements.txt", "#".repeat(1024 * 1024 + 1));
    expect(plan).toThrow(/1 MiB/);
  });

  it("refuses a metadata directory instead of treating it as empty", async () => {
    await mkdir(path.join(root, "requirements.txt"));
    expect(plan).toThrow(/requirements\.txt/);
  });

  it("keeps cache keys stable across mtimes, source and ignored lock bytes", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    await put("uv.lock", "version = 1\n");
    const first = requiredPlan();
    await utimes(path.join(root, "requirements.txt"), new Date(0), new Date(0));
    await put("agent.py", "print('changed')\n");
    await put("uv.lock", "version = 2\n");
    expect(requiredPlan().key).toBe(first.key);
    expect(image().key).toBe(image(first).key);
  });

  it("changes the cache key for raw requirements and raw pyproject bytes", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    const first = requiredPlan().key;
    await put("requirements.txt", "httpx==0.27.2\n# raw byte change\n");
    expect(requiredPlan().key).not.toBe(first);
    await rm(path.join(root, "requirements.txt"));
    await put("pyproject.toml", pep621);
    const second = requiredPlan().key;
    await put("pyproject.toml", `${pep621}# raw byte change\n`);
    expect(requiredPlan().key).not.toBe(second);
  });

  it("uses the same real venv path in builder and final PATH, with Python in base", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    const stage = requiredPlan();
    const builder = stage.builder!.join("\n");
    const venv = /python3 -m venv (\/[^\s&]+)/.exec(builder)?.[1];
    expect(venv).toBeDefined();
    expect(stage.base!.join("\n")).toMatch(/apt-get install[^\n]*python3[^\n]*python3-venv/);
    expect(stage.final).toContain(`COPY --from=python ${venv} ${venv}`);
    expect(stage.final).toContain(`ENV PATH="${venv}/bin:$PATH"`);
    expect(builder).toContain(`${venv}/bin/python -m pip`);
    expect(builder).toContain("--no-cache-dir");
    expect(builder).toContain("--no-input");
    expect(builder).toContain("--disable-pip-version-check");
    expect(builder).toMatch(/pip==\d+\.\d+(?:\.\d+)?/);
    const lines = image(stage).dockerfile;
    expect(lines.indexOf("apt-get install")).toBeLessThan(lines.indexOf("FROM base AS python"));
    expect(lines.indexOf("COPY stages/python/ ./")).toBeLessThan(lines.indexOf("-m pip"));
    expect(lines.trimEnd()).toMatch(/USER node$/);
  });

  it("binds installer version, flags and layout in the stage cache identity", async () => {
    await put("requirements.txt", "httpx==0.27.2\n");
    const stage = requiredPlan();
    expect(stage.key).toContain("--no-cache-dir");
    expect(stage.key).toContain("--no-input");
    expect(stage.key).toContain("--disable-pip-version-check");
    expect(stage.key).toMatch(/pip==\d+\.\d+(?:\.\d+)?/);
    expect(stage.key).toContain("/srv/omega/");
    expect(stage.key).toContain("python-dependencies-v1");
  });
});

describe("Pydantic OTLP dependency ownership", () => {
  it.each(["requirements.txt", "requirements.lock", "pyproject.toml"])("preserves user-declared instrumentation in %s without injection", async (selected) => {
    if (selected === "requirements.lock") await put("requirements.txt", "pydantic-ai-slim>=2\n");
    const source = selected === "pyproject.toml"
      ? '[project]\ndependencies = ["pydantic-ai-slim==2.63.0", "traceai-pydantic-ai==0.2.0"]\n'
      : "pydantic-ai-slim==2.63.0\ntraceai-pydantic-ai==0.2.0\n";
    await put(selected, source);
    const stage = requiredPlan();
    expect(stage.files[selected]).toBe(source);
    expect(stage.files["omega-bridge-tracing.txt"]).toBeUndefined();
    expect(stage.builder!.filter((line) => line.includes("install -r"))).toEqual([
      expect.stringContaining(`install -r ${selected === "pyproject.toml" ? "requirements.txt" : selected} && chmod`)
    ]);
    expect(stage.key).toContain("traceai-pydantic-ai==0.2.0");
    expect(stage.key).not.toContain("pydantic-otlp-v1");
  });

  it.each([false, true])("keeps hash-mode metadata byte-exact without an unhashed injected requirement (tracing=%s)", async (tracing) => {
    await put("requirements.txt", "pydantic-ai-slim>=2\n");
    const source = "--require-hashes\npydantic-ai-slim==2.63.0 --hash=sha256:" + "1".repeat(64) + "\n" +
      (tracing ? "traceai-pydantic-ai==0.2.0 --hash=sha256:2977faa0d90bf442ec63ea0a324f16905a11b378f9db5aadbb4043b06945070b\n" : "");
    await put("requirements.lock", source);
    const stage = requiredPlan();
    expect(stage.files).toEqual({ "requirements.txt": "pydantic-ai-slim>=2\n", "requirements.lock": source });
    expect(stage.builder!.filter((line) => line.includes("install -r"))).toEqual([
      expect.stringContaining("install -r requirements.lock && chmod")
    ]);
    // Planning-only fixture: the placeholder SDK hash is not a downloaded-wheel claim.
    expect(stage.builder!.join("\n")).not.toContain("omega-bridge-tracing");
  });
});
