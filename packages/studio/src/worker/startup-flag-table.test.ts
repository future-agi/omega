// One startup table serves parent classification, both bootstrap twins and G1.
// The extracted worker controls execute its actual packet twin and startup loop, without hooks or a worker process.
// Native worker coverage lives in caller-guard-bootstrap.test.ts; these descriptor controls are not native evidence.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BootstrapPacket } from "../boundary/contracts.js";
import { decodeBootstrapArgument, encodeBootstrapArgument, isStudioInspectToken, validateBootstrapPacketShape } from "../boundary/policy.js";
import { importProjectDependency, PUBLISHED_CORE } from "../module-scope.js";
import { withProjectCoreEntries } from "./project-core-entry-scope.js";
import * as policy from "./launch-policy.js";

// Independent contract oracle, not another production allowlist. A new row must update this contract deliberately.
const expectedNames = [
  "--max-old-space-size", "--max-semi-space-size", "--stack-size", "--max-http-header-size",
  "--enable-source-maps", "--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--trace-uncaught",
  "--unhandled-rejections", "--dns-result-order", "--inspect"
];
let root: string;
let entryUrl: string;
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-startup-table-")));
  const entry = path.join(root, "entry.mjs");
  entryUrl = pathToFileURL(entry).href;
  await writeFile(entry, "export const workflow = {};\n");
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
  }));
  const core = path.join(root, "node_modules", PUBLISHED_CORE);
  await mkdir(core, { recursive: true });
  await writeFile(path.join(core, "package.json"), JSON.stringify({
    name: PUBLISHED_CORE, type: "module", exports: { ".": { import: "./index.mjs" } }
  }));
  await writeFile(path.join(core, "index.mjs"), "export const startupFlagTableProbe = true;\n");
});
afterAll(async () => { if (root !== undefined) await rm(root, { recursive: true, force: true }); });

// Exercise the actual private projectCoreNativeLaunch through its existing public admission path, not a test export,
// copied parser, mock or old-core skip. Conditional exports require a valid launch on EVERY call, even after import caching.
function load(execArgv: readonly string[], nodeOptions = "") {
  return withProjectCoreEntries({ kind: "project", path: root }, () => importProjectDependency(entryUrl, {
    execArgv, nodeOptions, preserveSymlinks: "", preserveSymlinksMain: ""
  }));
}
async function admitted(execArgv: readonly string[], nodeOptions = ""): Promise<void> {
  const namespaces = await load(execArgv, nodeOptions);
  expect(namespaces).toHaveLength(1);
  expect(namespaces[0]?.["startupFlagTableProbe"]).toBe(true);
}
async function refused(execArgv: readonly string[], nodeOptions = ""): Promise<void> {
  await expect(load(execArgv, nodeOptions)).rejects.toMatchObject({
    name: "ModuleScopeError", code: "ERR_OMEGA_MODULE_SCOPE", message: "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core."
  });
}
function inspector(port: number): policy.PermittedStartupOption {
  const profile = policy.validateStartup({
    stage: "fork", inheritedExecArgv: [], explicitExecArgv: [], inheritedNodeOptions: undefined,
    suppliedNodeOptions: undefined, effectiveNodeOptions: undefined, studioInspectPort: port
  });
  expect(profile.permitted).toHaveLength(1);
  return profile.permitted[0]!;
}
// The policy encoder AND worker's own validator must accept a parent token. We execute the real
// builtins-only twin plus the exact step-3 loop, not a copied allowlist or a mock of packet validation.
function block(source: string, begin: string, end: string): string {
  const start = source.indexOf(begin);
  const stop = source.indexOf(end, start);
  if (start < 0 || stop <= start) throw new Error("SETUP_FAILURE: worker bootstrap seam missing");
  return source.slice(start, stop);
}
type WorkerAdmission = (element: string, execArgv: readonly string[], nodeOptions: string) => BootstrapPacket;
let workerAdmission: WorkerAdmission;
beforeAll(() => {
  const source = readFileSync(new URL("./worker-main.ts", import.meta.url), "utf8");
  const packetTwin = block(source, "// twin:begin bootstrap-packet\n", "// twin:end bootstrap-packet\n");
  const startupLoop = block(source, "  // 3. Startup options:", "  // 4. Hook profile:");
  const harness = packetTwin + `
function exercise(element: string, execArgv: readonly string[], options: string): BootstrapPacket {
  const decoded = decodePacketElement(element, BOOTSTRAP_LIMITS.policyBytes);
  const packet = validatePacket(decoded.value);
  if (canonicalPacketText(packet) !== decoded.text) fail("POLICY_INVALID", "Noncanonical packet.");
  const process = { execArgv, env: { NODE_OPTIONS: options } };
${startupLoop}
  return packet;
}`;
  // Only trusted repository source is compiled. No worker top-level code, broker or continuation runs here.
  const js = ts.transpileModule(harness, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
  workerAdmission = new Function("path", "Buffer", "TextDecoder", "fail", js + "\nreturn exercise;")(path, Buffer, TextDecoder, fail) as WorkerAdmission;
});
function packet(tokens: readonly string[], inspect = false): BootstrapPacket {
  const runtime = path.resolve(root, "runtime");
  return { schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [root, runtime], installedRuntimeDir: runtime,
    permittedStartupTokens: tokens, hookFreeze: true, inspect };
}
function rawPacket(value: unknown): string {
  return "--omega-studio-bootstrap=" + Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
async function admittedThroughBootstrap(option: policy.PermittedStartupOption, nodeOptions: boolean): Promise<void> {
  const canonical = policy.canonicalStartupToken(option);
  const inspect = option.kind === "studio-inspect";
  const input = packet(inspect ? [] : [canonical], inspect);
  const encoded = encodeBootstrapArgument(input);
  const parentPacket = decodeBootstrapArgument(encoded);
  expect(parentPacket).toEqual(input);
  const argv = nodeOptions ? [] : [canonical];
  const env = nodeOptions ? canonical : "";
  const workerPacket = workerAdmission(encoded, argv, env);
  expect(workerPacket).toEqual(parentPacket);
  // G1 receives precisely the descriptor whose startup the real worker loop just admitted.
  await admitted(argv, env);
}

function samples(name: keyof typeof policy.STARTUP_FLAG_TABLE): readonly string[] {
  const flag = policy.STARTUP_FLAG_TABLE[name];
  switch (flag.kind) {
    case "numeric": return [...new Set([1, Math.min(64, flag.max), flag.max])].map((value) => `${name}=${value}`);
    case "boolean": return [name];
    case "unhandled-rejections":
    case "dns-result-order": return flag.values.map((value) => `${name}=${value}`);
    case "studio-inspect": return [0, 9229, flag.maxPort].map((port) => policy.canonicalStartupToken(inspector(port)));
  }
}

describe("startup union regressions (existing APIs, independently of the new table export)", () => {
  it.each(["--max-http-header-size=16384", "--trace-deprecation"])("launch policy retains %s in both sources", (token) => {
    expect(policy.classifyStartupArgv([token], "fork", "options.execArgv").map(policy.canonicalStartupToken)).toEqual([token]);
    expect(policy.classifyNodeOptions(token, "fork", "effective.NODE_OPTIONS").map(policy.canonicalStartupToken)).toEqual([token]);
  });
  it("G1 admits a canonical execArgv stack size, but still refuses it in NODE_OPTIONS", async () => {
    const token = policy.canonicalStartupToken(policy.classifyStartupArgv(["--stack-size=984"], "fork", "options.execArgv")[0]!);
    await admitted([token]);
    await refused([], token);
    expect(() => policy.classifyNodeOptions(token, "fork", "effective.NODE_OPTIONS")).toThrow(policy.StudioLaunchRefusal);
  });
  it.each(["ipv4first", "verbatim", "ipv6first"])("G1 admits canonical DNS order %s in both sources", async (value) => {
    const token = policy.canonicalStartupToken(policy.classifyStartupArgv([`--dns-result-order=${value}`], "fork", "options.execArgv")[0]!);
    await admitted([token]);
    await admitted([], token);
  });
});

describe("one startup flag table: parent/packet/worker/G1 parity", () => {
  it("owns exactly the union and is immutable, including its rows and enumerations", () => {
    expect(policy.STARTUP_FLAG_TABLE, "explicit table API contract, not an import/setup failure").toBeDefined();
    expect(Object.keys(policy.STARTUP_FLAG_TABLE).sort()).toEqual([...expectedNames].sort());
    expect(Object.isFrozen(policy.STARTUP_FLAG_TABLE)).toBe(true);
    for (const flag of Object.values(policy.STARTUP_FLAG_TABLE)) {
      expect(Object.isFrozen(flag)).toBe(true);
      if (flag.kind === "dns-result-order" || flag.kind === "unhandled-rejections") expect(Object.isFrozen(flag.values)).toBe(true);
    }
  });

  it("EVERY row, enum value and numeric boundary passes parent -> packet -> worker -> G1", async () => {
    expect(policy.STARTUP_FLAG_TABLE).toBeDefined();
    for (const name of Object.keys(policy.STARTUP_FLAG_TABLE) as (keyof typeof policy.STARTUP_FLAG_TABLE)[]) {
      const flag = policy.STARTUP_FLAG_TABLE[name];
      expect(process.allowedNodeEnvironmentFlags.has(name), name).toBe(flag.nodeOptions);
      for (const token of samples(name)) {
        const option = flag.kind === "studio-inspect" ? inspector(Number(token.slice(token.lastIndexOf(":") + 1))) :
          policy.classifyStartupArgv([token], "fork", "options.execArgv")[0]!;
        const canonical = policy.canonicalStartupToken(option);
        expect(canonical, name).toBe(token);
        await admittedThroughBootstrap(option, false);
        if (flag.nodeOptions) {
          await admittedThroughBootstrap(option, true);
          if (flag.kind === "studio-inspect") {
            // The descriptor can contain Studio's token; no raw user input is allowed to mint an inspector.
            expect(() => policy.classifyStartupArgv([canonical], "fork", "options.execArgv")).toThrow(policy.StudioLaunchRefusal);
            expect(() => policy.classifyNodeOptions(canonical, "fork", "effective.NODE_OPTIONS")).toThrow(policy.StudioLaunchRefusal);
            expect(policy.rebuildNodeOptions([option])).toBeUndefined();
          } else {
            const options = policy.classifyNodeOptions(canonical, "fork", "effective.NODE_OPTIONS");
            expect(options).toEqual([option]);
            expect(policy.rebuildNodeOptions(options)).toBe(canonical);
          }
        } else {
          expect(() => policy.classifyNodeOptions(canonical, "fork", "effective.NODE_OPTIONS")).toThrow(policy.StudioLaunchRefusal);
          await refused([], canonical);
        }
      }
    }
  });

  it("G1 has no independent neutral/inspector list; only conditions and the Studio-tsx pair remain special", () => {
    const source = readFileSync(new URL("../module-scope.ts", import.meta.url), "utf8");
    const start = source.indexOf("function projectCoreNativeLaunch(");
    const end = source.indexOf("// Bridge export targets", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const admission = source.slice(start, end);
    expect(source).not.toContain("RESOLUTION_NEUTRAL_FLAGS");
    expect(admission).toContain("resolutionNeutralStartupToken(arg, args !== startup.execArgv)");
    // Flag names only (a `typeof arg === "string"` check is not a flag).
    expect([...admission.matchAll(/arg(?: === |\.startsWith\()"([^"]+)"/g)].map((match) => match[1]).filter((name) => name.startsWith("-")))
      .toEqual(["--import", "--conditions", "-C", "--conditions=", "-C="]);
  });

  it("the unsupported explanation names exactly the table, without echoing an operand", () => {
    let caught: unknown;
    try { policy.classifyStartupArgv(["--not-a-startup-flag=__private_fixture_operand__"], "fork", "options.execArgv"); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(policy.StudioLaunchRefusal);
    const message = (caught as Error).message;
    const explanation = message.slice(message.indexOf("Studio's worker starts only"));
    expect(explanation.match(/--[a-z][a-z-]*/g)?.sort()).toEqual([...expectedNames].sort());
    expect(message).not.toContain("__private_fixture_operand__");
  });

  it("keeps the new parent flags at every existing stage and raw input source", () => {
    const stages = ["cli-start", "fork", "restart", "env-revision"] as const;
    for (const stage of stages) {
      for (const token of ["--max-http-header-size=16384", "--trace-deprecation"]) {
        for (const raw of [
          { inheritedExecArgv: [token] }, { explicitExecArgv: [token] }, { inheritedNodeOptions: token },
          { suppliedNodeOptions: token }, { effectiveNodeOptions: token }
        ]) expect(() => policy.validateStartup({
          stage, inheritedExecArgv: [], explicitExecArgv: [], inheritedNodeOptions: undefined,
          suppliedNodeOptions: undefined, effectiveNodeOptions: undefined, ...raw
        })).not.toThrow();
      }
    }
  });

  it("keeps bounds, malformed values and unlisted neutral-looking options refused in both layers", async () => {
    const tokens = [
      "--max-old-space-size=0", "--max-old-space-size=1048577", "--max-semi-space-size=1025", "--stack-size=65501",
      "--max-http-header-size=0", "--max-http-header-size=1000000000", "--max-http-header-size=01", "--max-http-header-size=16384B",
      "--trace-deprecation=true", "--unhandled-rejections=ignore", "--dns-result-order=random", "--expose-gc",
      "--inspect=0.0.0.0:9229", "--inspect=127.0.0.1:65536", "--inspect=127.0.0.1:-1", "--inspect=127.0.0.1:01",
      "--inspect", "--inspect-brk=127.0.0.1:9229", "--inspect-wait=127.0.0.1:9229", "--inspect-port=9229", "--debug-port=9229",
      "--import=data:text/javascript,export{}", "--require=synthetic.cjs", "--loader=synthetic.mjs", "--experimental-vm-modules"
    ];
    for (const token of tokens) {
      expect(() => policy.classifyStartupArgv([token], "fork", "options.execArgv"), token).toThrow(policy.StudioLaunchRefusal);
      expect(() => policy.classifyNodeOptions(token, "fork", "effective.NODE_OPTIONS"), token).toThrow(policy.StudioLaunchRefusal);
      await refused([token]);
      await refused([], token);
    }
  });

  it("retains B2 underscore canonicalization and G1's exact-name refusal", async () => {
    for (const raw of ["--max_old_space_size=64", "--max_http_header_size=16384", "--trace_deprecation"]) {
      const canonical = policy.canonicalStartupToken(policy.classifyStartupArgv([raw], "fork", "options.execArgv")[0]!);
      expect(canonical).not.toBe(raw);
      await admitted([canonical]);
      await admitted([], canonical);
      await refused([raw]);
      await refused([], raw);
    }
  });
});


describe("bootstrap table derivation and fail-closed controls", () => {
  it.each(["--max-http-header-size=16384", "--trace-deprecation"])("both existing bootstrap APIs retain the newly admitted %s", (token) => {
    // This regression does not depend on a new generator API; r1 fails at its actual packet rejection.
    const input = packet([token]);
    expect(validateBootstrapPacketShape(input)).toEqual(input);
    const encoded = encodeBootstrapArgument(input);
    expect(workerAdmission(encoded, [token], "")).toEqual(input);
    expect(workerAdmission(encoded, [], token)).toEqual(input);
  });

  it("both builtins-only predicates are generated verbatim from the one authoritative table", () => {
    expect(policy.bootstrapStartupTokenSource, "table-driven bootstrap generator API").toBeTypeOf("function");
    const expected = policy.bootstrapStartupTokenSource();
    for (const file of ["../boundary/policy.ts", "./worker-main.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      const actual = block(source, "// generated:begin startup-tokens\n", "// generated:end startup-tokens\n") + "// generated:end startup-tokens\n";
      expect(actual, file).toBe(expected);
      expect(source, file).not.toContain("const STARTUP_TOKEN:");
      expect(source, file).not.toContain("const STUDIO_INSPECT_TOKEN:");
    }
  });

  it("keeps packet shape, uniqueness, canonical transport and inspector authority independent of table membership", () => {
    const valid = packet(["--no-warnings"]);
    const bad = [
      { ...valid, schema: "other" }, { ...valid, generation: 0 }, { ...valid, extra: true },
      { ...valid, admittedRoots: [root, root] }, { ...valid, installedRuntimeDir: path.resolve(root, "elsewhere") },
      { ...valid, hookFreeze: false }, { ...valid, inspect: "true" },
      { ...valid, permittedStartupTokens: ["--no-warnings", "--no-warnings"] },
      { ...valid, permittedStartupTokens: ["--inspect=127.0.0.1:0"], inspect: true },
      { ...valid, permittedStartupTokens: ["--import=synthetic.mjs"] },
      { ...valid, permittedStartupTokens: ["--conditions=types"] },
      { ...valid, permittedStartupTokens: [42] }
    ];
    for (const input of bad) {
      expect(() => validateBootstrapPacketShape(input)).toThrow();
      expect(() => workerAdmission(rawPacket(input), [], "")).toThrow(expect.objectContaining({ code: "POLICY_INVALID" }));
    }
    const spaced = "--omega-studio-bootstrap=" + Buffer.from(JSON.stringify(valid, null, 1)).toString("base64url");
    expect(() => decodeBootstrapArgument(spaced)).toThrow();
    expect(() => workerAdmission(spaced, [], "")).toThrow(expect.objectContaining({ code: "POLICY_INVALID" }));
    const encoded = encodeBootstrapArgument(valid);
    for (const [argv, env] of [[["--trace-deprecation"], ""], [[], "--trace-deprecation"]] as const) {
      expect(() => workerAdmission(encoded, argv, env)).toThrow(expect.objectContaining({ code: "STARTUP_OPTIONS_UNSUPPORTED" }));
    }
    expect(() => workerAdmission(encoded, [], '"--no-warnings"')).toThrow(expect.objectContaining({ code: "STARTUP_INPUT_AMBIGUOUS" }));
    for (const token of ["--inspect=127.0.0.1:0", "--inspect=127.0.0.1:9229"]) {
      expect(() => workerAdmission(encodeBootstrapArgument(packet([], false)), [token], "")).toThrow();
      expect(workerAdmission(encodeBootstrapArgument(packet([], true)), [token], "").inspect).toBe(true);
    }
  });

  it("does not let the generated bootstrap predicates widen canonical values or inspector bounds", () => {
    const tokens = [
      "--max-old-space-size=1048577", "--max-semi-space-size=1025", "--stack-size=65501",
      "--max-http-header-size=0", "--max-http-header-size=1000000000", "--max-http-header-size=01",
      "--max-http-header-size=16\n", "--trace-deprecation=true", "--trace-deprecation\n",
      "--max_http_header_size=16384", "--trace_deprecation", "--dns-result-order=random",
      "--require=synthetic.cjs", "--loader=synthetic.mjs", "--experimental-vm-modules", "--expose-gc"
    ];
    for (const token of tokens) {
      expect(() => validateBootstrapPacketShape(packet([token])), token).toThrow();
      expect(() => workerAdmission(rawPacket(packet([token])), [token], ""), token).toThrow(expect.objectContaining({ code: "POLICY_INVALID" }));
    }
    for (const token of ["--inspect=0.0.0.0:9229", "--inspect=127.0.0.1:65536", "--inspect=127.0.0.1:01", "--inspect=127.0.0.1:-1",
      "--inspect=127.0.0.1:1\n", "--inspect=127.0.0.1:", "--inspect-brk=127.0.0.1:9229"]) {
      expect(isStudioInspectToken(token), token).toBe(false);
      expect(() => workerAdmission(encodeBootstrapArgument(packet([], true)), [token], ""), token).toThrow(expect.objectContaining({ code: "STARTUP_OPTIONS_UNSUPPORTED" }));
    }
  });
});
