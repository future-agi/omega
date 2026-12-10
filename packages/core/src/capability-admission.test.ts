import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";
import type { OutcomeProbe } from "./capability-empowerment.js";
import { admitToolByEmpowerment } from "./capability-admission.js";
import {
  FileForgedToolStore,
  makeForgedToolRecord,
  compileForgedToolDefinition,
  type ForgedToolRecord,
} from "./forged-tool-persistence.js";

const bashExecute = (script: string): ExecuteResult => {
  const r = spawnSync("bash", ["-lc", script], { encoding: "utf8", timeout: 20000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

describe("capability-admission — the empowerment→persistence compounding loop (real, end-to-end)", () => {
  let dir: string;
  let storePath: string;
  let toolFile: string;

  // ONE source of truth: the proven code body (a BOUND function, the form compileImplementation requires). It is
  // BOTH (a) materialized to a real tool file and executed as a subprocess to MEASURE empowerment, and (b)
  // persisted verbatim and recompiled later for REUSE. nm -> cm^-1 = round(1e7/nm). 633->15798, 532->18797.
  const REAL_BODY = "const convert = (input) => ({ cm: Math.round(1e7 / input.nm) });";
  const NOOP_BODY = "const convert = (input) => ({ cm: 0 });"; // present, but never achieves the target outcomes

  const candidate: ForgedToolRecord = makeForgedToolRecord({
    name: "nm_to_wavenumber",
    description: "Convert wavelength in nm to wavenumber in cm^-1.",
    inputSchemaProperties: { nm: { type: "number" } },
    code: REAL_BODY,
    capability: "spectral unit conversion",
  });

  // Each probe invokes the tool FILE (like a real container tool) and checks the achieved outcome.
  const probe = (nm: number, expected: number): OutcomeProbe => ({
    id: `convert-${nm}nm`,
    script: `test "$(node '${join("__DIR__", "tool.js")}' ${nm} 2>/dev/null)" = "${expected}"`,
  });

  // Port FACTORY: an environment WITH a given tool body present (materialized to tool.js), or WITHOUT it (no
  // file → node fails → outcome unreachable). This is the real action-space difference a tool makes.
  const envWith = (body: string | null): ExecutePort => async (script) => {
    if (body === null) {
      if (existsSync(toolFile)) unlinkSync(toolFile);
    } else {
      writeFileSync(toolFile, `${body}\nprocess.stdout.write(String(convert({ nm: Number(process.argv[2]) }).cm));\n`);
    }
    return bashExecute(script.replace(/__DIR__/g, dir));
  };

  const probes = [probe(633, 15798), probe(532, 18797)];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omega-admit-"));
    storePath = join(dir, "forged-tools.json");
    toolFile = join(dir, "tool.js");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("ADMITS a real capability tool: gated by execution, then PERSISTED to disk (state actually changes)", async () => {
    const store = new FileForgedToolStore(storePath);
    expect(store.load()).toHaveLength(0);

    const res = await admitToolByEmpowerment({
      candidate,
      store,
      probes,
      executeWithout: envWith(null),
      executeWith: envWith(REAL_BODY),
    });

    expect(res.admitted).toBe(true);
    expect(res.delta.dReachable).toBe(2);
    expect(res.delta.newlyReached).toEqual(["convert-633nm", "convert-532nm"]);
    expect(res.reason).toContain("admitted");

    // Anti-theater proof #1: the tool is now REAL DATA ON DISK, not a prompt nudge.
    expect(existsSync(storePath)).toBe(true);
    expect(readFileSync(storePath, "utf8")).toContain("nm_to_wavenumber");
    expect(store.load()).toHaveLength(1);
  });

  it("COMPOUNDS across runs: a cold store load recompiles the tool and it is CALLABLE (capability survived)", async () => {
    // A brand-new process/attempt/sibling: a fresh store object reading the SAME file written above.
    const coldStore = new FileForgedToolStore(storePath);
    const loaded = coldStore.load();
    expect(loaded).toHaveLength(1);

    const def = compileForgedToolDefinition(loaded[0]!);
    expect(def).not.toBeNull();

    // Anti-theater proof #2: the persisted tool RUNS and gives the right answer on a later attempt that did zero
    // re-derivation. This is capability compounding, executed — not a stored string nobody can use.
    const out = (await def!.execute({ nm: 633 })) as { cm: number };
    expect(out.cm).toBe(15798);
    const out2 = (await def!.execute({ nm: 532 })) as { cm: number };
    expect(out2.cm).toBe(18797);
  });

  it("REFUSES a no-op tool: no empowerment gain ⇒ NOT persisted (the toolkit does not fill with junk)", async () => {
    const store = new FileForgedToolStore(join(dir, "store2.json"));
    const noop = makeForgedToolRecord({ name: "useless", description: "does nothing useful", code: NOOP_BODY });
    const res = await admitToolByEmpowerment({
      candidate: noop,
      store,
      probes,
      executeWithout: envWith(null),
      executeWith: envWith(NOOP_BODY), // present, runs, but achieves none of the target outcomes
    });
    expect(res.admitted).toBe(false);
    expect(res.delta.dReachable).toBe(0);
    expect(res.reason).toContain("theater");
    expect(store.load()).toHaveLength(0);
  });
});
