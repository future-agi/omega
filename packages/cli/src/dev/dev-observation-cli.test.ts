import { afterEach, describe, expect, it, vi } from "vitest";
import { DEV_FLAGS, parseStudioDevArgs, studioDevCommand, studioDevUsage, validateOperatorObservation } from "./dev-command.js";
import { printStudioDevStart } from "./dev-print.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";
import { OBSERVATION_CODES, ObservationError } from "./dev-observation.js";
import { startStudioDev } from "./dev-start.js";

vi.mock("./dev-start.js", async (original) => ({
  ...await original<typeof import("./dev-start.js")>(), startStudioDev: vi.fn(), loadStudioWorkflow: vi.fn()
}));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: vi.fn() }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: vi.fn() }));
const tuple = { socketPath: "/operator-private/control.sock", operatorPid: 321, attemptId: "a".repeat(64), observerSha256: "b".repeat(64) };
const flags = ["--observe-operator-socket", tuple.socketPath, "--observe-operator-pid=321", `--observe-attempt-id=${tuple.attemptId}`, "--observe-observer-sha256", tuple.observerSha256];
const parse = (more: string[] = []) => parseStudioDevArgs([...flags, ...more], process.cwd(), {});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); process.exitCode = 0; });

describe("operator observation CLI", () => {
  it("observation-tty-refuses-even-no-open", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      for (const more of [[], ["--no-open"]]) {
        stderr.mockClear(); process.exitCode = 0;
        await studioDevCommand([...flags, ...more]);
        expect(process.exitCode).toBe(1);
        expect(stderr.mock.calls).toEqual([["OBS_SCOPE_REFUSED\n"]]);
        expect(startStudioDev).not.toHaveBeenCalled();
        expect(printStudioDevStart).not.toHaveBeenCalled();
        expect(runStudioDevInTerminal).not.toHaveBeenCalled();
        expect(stdout).not.toHaveBeenCalled();
      }
      expect(DEV_FLAGS.find((f) => f.names.includes("--observe-operator-socket"))!.help).toContain("non-TTY stdout");
      expect(studioDevUsage()).toContain("non-TTY stdout");
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      for (const more of [[], ["--no-open"]]) {
        process.exitCode = 0; stderr.mockClear();
        vi.mocked(startStudioDev).mockResolvedValueOnce({ server: {}, key: { origin: "existing" }, worker: {}, close: vi.fn(), wait: Promise.resolve() } as unknown as Awaited<ReturnType<typeof startStudioDev>>);
        await studioDevCommand([...flags, ...more]);
        expect(process.exitCode).toBe(0); expect(stderr).not.toHaveBeenCalled();
      }
      expect(startStudioDev).toHaveBeenCalledTimes(2);
      expect(printStudioDevStart).toHaveBeenCalledTimes(2);
      expect(runStudioDevInTerminal).not.toHaveBeenCalled();
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", descriptor);
    }
  });

  it("observation-cli-refusals-never-reflect-worker-text", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const marker = "synthetic-worker-diagnostic-must-not-be-reflected";
    // This tests CLI-owned refusal output, not frozen spawn.ts's untrusted stderr pipe.
    const delegated = new Error(marker);
    const message = vi.fn(() => { throw new Error("must-not-read-delegated-message"); });
    Object.defineProperty(delegated, "message", { get: message });
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      // Sensitivity control: the output spy detects an intentional synthetic copy.
      process.stderr.write(marker); expect(stderr.mock.calls).toEqual([[marker]]); stderr.mockClear();
      await studioDevCommand([...flags, "--port=" + marker]);
      expect(stderr.mock.calls).toEqual([["OBS_OPTIONS_REFUSED\n"]]);
      for (const code of OBSERVATION_CODES) {
        for (const phase of ["start", "wait", "print"] as const) {
          stderr.mockClear(); stdout.mockClear(); process.exitCode = 0;
          const fixed = new ObservationError(code);
          const refusal = phase === "start" ? fixed : delegated;
          const close = vi.fn().mockRejectedValue(delegated);
          const wait = phase === "wait" ? Promise.reject(refusal) : Promise.resolve();
          void wait.catch(() => undefined);
          if (phase === "start") vi.mocked(startStudioDev).mockRejectedValueOnce(refusal);
          else vi.mocked(startStudioDev).mockResolvedValueOnce({ server: {}, key: { origin: "existing" }, worker: {}, close, wait } as unknown as Awaited<ReturnType<typeof startStudioDev>>);
          if (phase === "print") vi.mocked(printStudioDevStart).mockImplementationOnce(() => { throw delegated; });
          await studioDevCommand(flags);
          expect(stderr.mock.calls).toEqual([[`${phase === "start" ? code : "OBS_TRANSPORT_REFUSED"}\n`]]);
          expect(stdout).not.toHaveBeenCalled(); expect(message).not.toHaveBeenCalled();
          expect(process.exitCode).toBe(1);
          if (phase !== "start") expect(close).toHaveBeenCalledOnce();
        }
      }
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", descriptor);
    }
  });

  it("observation-valid-flags-construct-client", () => {
    const args = parse(["--no-open", "--content-lane=off"]);
    expect(args.operatorObservation).toStrictEqual(tuple);
    expect(Reflect.ownKeys(args.operatorObservation!)).toEqual(["socketPath", "operatorPid", "attemptId", "observerSha256"]);
    expect(Object.isFrozen(args.operatorObservation)).toBe(true);
    expect(args.open).toBe(false);
    expect(args.contentLane).toBe("off");
    const separated = flags.flatMap((flag) => flag.includes("=") ? flag.split("=") : [flag]);
    expect(parseStudioDevArgs(separated, process.cwd(), {}).operatorObservation).toStrictEqual(tuple);
  });

  it("observation-options-refuse-before-listen", async () => {
    const invalid = [
      flags.slice(2), flags.slice(0, 2), [...flags, "--observe-operator-pid=321"],
      [...flags, "--token-file=/must-not-create"], [...flags, "--host=localhost"], [...flags, "--host=127.0.0.1 "],
      [...flags, "--host=::1"], [...flags, "--host=0.0.0.0"], [...flags, "--host=http://127.0.0.1"],
      ...["relative", "@abstract", "tcp://127.0.0.1:1", "/operator-private/../control.sock", "/operator-private//control.sock", "/operator-private/", "/operator-private/control.sock ", "/operator-private/\u0000socket"].map((p) => [flags[0]!, p, ...flags.slice(2)]),
      ...["", " 321", "0321", "0", "-1", "2147483648", "3e2"].map((p) => [flags[0]!, flags[1]!, `--observe-operator-pid=${p}`, ...flags.slice(3)]),
      [...flags.slice(0, 3), "--observe-attempt-id=" + "A".repeat(64), ...flags.slice(4)],
      [...flags, "--port=private-error-text"]
    ];
    for (const args of invalid) {
      expect(() => parseStudioDevArgs(args, process.cwd(), {})).toThrow(/^OBS_OPTIONS_REFUSED$/);
      await studioDevCommand(args);
      expect(process.exitCode).toBe(1);
    }
    expect(startStudioDev).not.toHaveBeenCalled();
    expect(validateOperatorObservation(tuple, "127.0.0.1")).toStrictEqual(tuple);
    for (const bad of [undefined, null, {}, { ...tuple, extra: true }, { ...tuple, operatorPid: "321" }, { ...tuple, socketPath: " /operator-private/control.sock" }]) {
      expect(() => validateOperatorObservation(bad, "127.0.0.1")).toThrow(/^OBS_OPTIONS_REFUSED$/);
    }
    const getter = { ...tuple }; Object.defineProperty(getter, "socketPath", { get() { throw new Error("must-not-invoke"); } });
    expect(() => validateOperatorObservation(getter, "127.0.0.1")).toThrow(/^OBS_OPTIONS_REFUSED$/);
    expect(parse().operatorObservation).toStrictEqual(tuple);
  });

  it("observation-cli-option-interactions", async () => {
    for (const reload of ["restart", "defer", "off"]) for (const port of ["0", "4191", "65535"]) {
      const args = parse([`--reload=${reload}`, `--port=${port}`, "--no-open", "--content-lane=off", "--inspect=127.0.0.1:0"]);
      expect(args).toMatchObject({ reload, port: Number(port), open: false, contentLane: "off", inspectPort: 0, host: "127.0.0.1" });
    }
    for (const inspect of ["0.0.0.0:9229", "::1:9229", "http://127.0.0.1:9229", "65536"]) expect(() => parse([`--inspect=${inspect}`])).toThrow("OBS_OPTIONS_REFUSED");
    const defaults = parseStudioDevArgs([], process.cwd(), {});
    expect(Object.hasOwn(defaults, "operatorObservation")).toBe(false);
    expect(Object.hasOwn(defaults, "inspectPort")).toBe(false);
    expect(defaults.reload).toBe("restart");
    vi.mocked(startStudioDev).mockRejectedValueOnce(new Error("synthetic-private-start-error"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await studioDevCommand(flags);
    expect(process.exitCode).toBe(1);
    expect(stderr.mock.calls.flat().join("")).toBe("OBS_TRANSPORT_REFUSED\n");
    const wait = Promise.reject(new Error("synthetic-private-wait-error")); void wait.catch(() => undefined);
    vi.mocked(startStudioDev).mockResolvedValueOnce({ server: {}, key: { origin: "existing" }, worker: {}, close: vi.fn().mockResolvedValue(undefined), wait } as unknown as Awaited<ReturnType<typeof startStudioDev>>);
    await studioDevCommand([...flags, "--no-open"]);
    expect(process.exitCode).toBe(1);
    expect(stderr.mock.calls.flat().join("")).not.toContain("synthetic-private");
    // C1 is intentionally fail-closed, not an assertion of interactive auto-open parity.
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const before = vi.mocked(startStudioDev).mock.calls.length;
      await studioDevCommand(flags);
      expect(vi.mocked(startStudioDev).mock.calls.length).toBe(before);
      expect(stderr.mock.calls.at(-1)?.[0]).toBe("OBS_SCOPE_REFUSED\n");
      vi.mocked(startStudioDev).mockResolvedValueOnce({ server: {}, key: { origin: "existing" }, worker: {}, close: vi.fn().mockResolvedValue(undefined), wait: Promise.resolve() } as unknown as Awaited<ReturnType<typeof startStudioDev>>);
      // A1: this existing positive is now explicitly the permitted non-TTY route.
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      await studioDevCommand([...flags, "--no-open"]);
      expect(vi.mocked(startStudioDev).mock.calls.length).toBe(before + 1);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", descriptor);
    }
  });
});
