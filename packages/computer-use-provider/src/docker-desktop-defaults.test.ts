/**
 * PPOLL-DOCKER-DEFAULTS (lead rulings 381 and 434): the computer-use desktop container's limits and image are what its
 * options hold, themselves or through their own class or base object (core's `ownField` rule, P-POLL B2 H4).
 * `options.memory ?? "768m"` asked Object.prototype when the options held no `memory`, so a prototype-pollution bug
 * elsewhere in the process (a JSON merge that wrote `__proto__.memory`) sized every desktop container; `image`,
 * `dockerPath` and the agent's `desktop` options likewise. Outcome only: each case asserts the
 * `docker run` arguments (dockerRunArguments, and the argv DockerDesktop hands its runner, a recording fake that starts
 * nothing) or the desktop the agent builds, with Object.prototype polluted in the project's three modes (a data property,
 * an enumerable one as a JSON merge leaves it, and an accessor), each installed in the case and removed in its `finally`,
 * and clean-prototype controls, among them options built on an `Object.create` base or as a class with getters, passed
 * as the object itself. No Docker, no model call, no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createComputerUseAgent } from "./agent.js";
import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop, dockerRunArguments, OMEGA_COMPUTER_USE_IMAGE, type DockerDesktopOptions } from "./docker-desktop.js";

// Every case hands the desktop a recording runner. Were one dropped (an options field read wrongly), the desktop would fall
// back to the real spawn runner and run a container CLI on this host; this stand-in refuses instead, so such a case fails
// without starting anything.
vi.mock("./command-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./command-runner.js")>()),
  spawnCommandRunner: async (argv: readonly string[]) => {
    throw new Error(`the desktop used the real spawn runner (for ${argv[0] ?? "nothing"}): the options' runner was dropped`);
  }
}));

const CONTROL = "control, clean prototype";
const MODES = ["value", "JSON merge", "accessor"] as const;
type Mode = (typeof MODES)[number];
const planted: string[] = [];

/** `run` with each of `values` on Object.prototype (a data property, enumerable as a JSON merge writes it, or an accessor); always removed after. */
async function withInherited<T>(mode: Mode, values: Readonly<Record<string, unknown>>, run: () => Promise<T> | T): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  for (const [field, value] of Object.entries(values)) {
    expect(Object.hasOwn(proto, field)).toBe(false);
    Object.defineProperty(proto, field, mode === "accessor"
      ? { get: () => value, set: () => undefined, configurable: true }
      : { value, writable: true, enumerable: mode === "JSON merge", configurable: true });
    planted.push(field);
  }
  try {
    return await run();
  } finally {
    for (const field of planted.splice(0)) delete proto[field];
  }
}
afterEach(() => {
  for (const field of ["memory", "cpus", "pidsLimit", "image", "dockerPath", "desktop", "options"]) expect(Object.hasOwn(Object.prototype, field)).toBe(false);
});

/** Limits Object.prototype carries for every desktop (not credentials). */
const INHERITED_LIMITS = Object.freeze({ memory: "7g", cpus: 7, pidsLimit: 7777 });
const SCREEN = Object.freeze({ width: 1024, height: 768 });
const flag = (argv: readonly string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
};
const limitsOf = (argv: readonly string[]) => ({ memory: flag(argv, "--memory"), swap: flag(argv, "--memory-swap"), cpus: flag(argv, "--cpus"), pidsLimit: flag(argv, "--pids-limit"), image: argv.at(-1) });

/** A runner that records each call and answers as a ready desktop would; it starts nothing. */
function recordingRunner(): { readonly runner: CommandRunner; readonly calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const runner: CommandRunner = async (argv) => {
    calls.push(argv);
    return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false } satisfies CommandResult;
  };
  return { runner, calls };
}

/** The `docker run` call a started DockerDesktop makes with `options`, then stopped. */
async function bootArgv(options: DockerDesktopOptions): Promise<readonly string[]> {
  const { runner, calls } = recordingRunner();
  const desktop = new DockerDesktop({ runner, name: "ppoll-desktop", readyPollMs: 1, ...options });
  await desktop.start();
  await desktop.stop();
  return calls.find((argv) => argv[1] === "run")!;
}

describe("the desktop container's memory, CPU and process limits are its options' own (PPOLL-DOCKER-DEFAULTS)", () => {
  it(`${CONTROL}: options that name no limit give --memory 768m, --cpus 1, --pids-limit 256 and the default image`, async () => {
    expect(limitsOf(dockerRunArguments({ name: "n", image: OMEGA_COMPUTER_USE_IMAGE, screen: SCREEN }))).toEqual({ memory: "768m", swap: undefined, cpus: "1", pidsLimit: "256", image: OMEGA_COMPUTER_USE_IMAGE });
    expect(limitsOf(await bootArgv({}))).toEqual({ memory: "768m", swap: undefined, cpus: "1", pidsLimit: "256", image: OMEGA_COMPUTER_USE_IMAGE });
  });

  it(`${CONTROL}: limits and an image the options set themselves are honoured`, async () => {
    const own = { memory: "1g", cpus: 2, pidsLimit: 64 };
    expect(limitsOf(dockerRunArguments({ name: "n", image: "own.invalid/desktop:2", screen: SCREEN, ...own }))).toEqual({ memory: "1g", swap: undefined, cpus: "2", pidsLimit: "64", image: "own.invalid/desktop:2" });
    expect(limitsOf(await bootArgv({ ...own, image: "own.invalid/desktop:2" }))).toEqual({ memory: "1g", swap: undefined, cpus: "2", pidsLimit: "64", image: "own.invalid/desktop:2" });
  });

  it.each(MODES)("[dockerRunArguments] Object.prototype.memory, cpus and pidsLimit (%s): arguments that name none keep the defaults", async (mode) => {
    const clean = dockerRunArguments({ name: "n", image: OMEGA_COMPUTER_USE_IMAGE, screen: SCREEN });
    const seen = await withInherited(mode, INHERITED_LIMITS, () => dockerRunArguments({ name: "n", image: OMEGA_COMPUTER_USE_IMAGE, screen: SCREEN }));
    expect(seen).toEqual(clean);
  });

  it.each(MODES)("[DockerDesktop] Object.prototype.memory, cpus, pidsLimit and image (%s): the started container keeps the defaults", async (mode) => {
    const clean = await bootArgv({});
    const seen = await withInherited(mode, { ...INHERITED_LIMITS, image: "inherited.invalid/desktop:1" }, () => bootArgv({}));
    expect(seen).toEqual(clean);
  });

  it.each(MODES)("[DockerDesktop] Object.prototype.dockerPath (%s): the container CLI stays docker", async (mode) => {
    const seen = await withInherited(mode, { dockerPath: "/nonexistent/ppoll-inherited-cli" }, () => bootArgv({}));
    expect(seen[0]).toBe("docker");
  });

  it.each(MODES)("[DockerDesktop] Object.prototype.options (%s): the desktop keeps the options it was built with", async (mode) => {
    const clean = await bootArgv({});
    const seen = await withInherited(mode, { options: { ...INHERITED_LIMITS, image: "inherited.invalid/desktop:1" } }, () => bootArgv({}));
    expect(seen).toEqual(clean);
  });

  it.each(MODES)("[DockerDesktop] own limits while Object.prototype carries others (%s): the own ones win", async (mode) => {
    const own = { memory: "1g", cpus: 2, pidsLimit: 64 };
    const seen = await withInherited(mode, INHERITED_LIMITS, () => bootArgv(own));
    expect(limitsOf(seen)).toEqual({ memory: "1g", swap: undefined, cpus: "2", pidsLimit: "64", image: OMEGA_COMPUTER_USE_IMAGE });
  });
});

/** Fields an `Object.create` base or a class's getters hold for a desktop (ruling 434: they count as the options' own). */
const BASE_FIELDS = Object.freeze({ memory: "3g", cpus: 3, pidsLimit: 333, image: "base.invalid/desktop:3", dockerPath: "/opt/base-cli/docker" });

/** The `docker run` call a DockerDesktop built from exactly `options` (no spread) makes when started, then stopped, and every call its runner saw. */
async function bootOf(options: DockerDesktopOptions, calls: readonly (readonly string[])[]): Promise<readonly string[]> {
  const desktop = new DockerDesktop(options);
  await desktop.start();
  await desktop.stop();
  expect(calls.length, "the options' runner ran every CLI call").toBeGreaterThan(0);
  return calls.find((argv) => argv[1] === "run")!;
}
const baseKept = (argv: readonly string[]) => {
  expect(argv[0], "dockerPath").toBe(BASE_FIELDS.dockerPath);
  expect(flag(argv, "--memory"), "memory").toBe("3g");
  expect(flag(argv, "--cpus"), "cpus").toBe("3");
  expect(flag(argv, "--pids-limit"), "pidsLimit").toBe("333");
  expect(argv.at(-1), "image").toBe(BASE_FIELDS.image);
};

describe("options held through their own class or base object count as the options' own (PPOLL-DOCKER-DEFAULTS, ruling 434)", () => {
  it(`${CONTROL}: dockerRunArguments with Object.create({ memory: "3g" }) gives --memory 3g`, () => {
    const options = Object.assign(Object.create({ memory: "3g" }) as { memory?: string }, { name: "n", image: OMEGA_COMPUTER_USE_IMAGE, screen: SCREEN });
    expect(flag(dockerRunArguments(options), "--memory")).toBe("3g");
  });

  it(`${CONTROL}: dockerRunArguments with memory, cpus, pidsLimit and image on an Object.create base keeps each`, () => {
    const options = Object.assign(Object.create({ memory: "3g", cpus: 3, pidsLimit: 333, image: BASE_FIELDS.image }) as { image: string }, { name: "n", screen: SCREEN });
    expect(limitsOf(dockerRunArguments(options))).toEqual({ memory: "3g", swap: undefined, cpus: "3", pidsLimit: "333", image: BASE_FIELDS.image });
  });

  it(`${CONTROL}: dockerRunArguments with memory, cpus, pidsLimit and image as class getters keeps each`, () => {
    class RunOptions {
      readonly name = "n";
      readonly screen = SCREEN;
      get memory(): string { return "3g"; }
      get cpus(): number { return 3; }
      get pidsLimit(): number { return 333; }
      get image(): string { return BASE_FIELDS.image; }
    }
    expect(limitsOf(dockerRunArguments(new RunOptions()))).toEqual({ memory: "3g", swap: undefined, cpus: "3", pidsLimit: "333", image: BASE_FIELDS.image });
  });

  it(`${CONTROL}: DockerDesktop options on an Object.create base keep memory, cpus, pidsLimit, image, dockerPath and runner`, async () => {
    const { runner, calls } = recordingRunner();
    const options = Object.create({ ...BASE_FIELDS, runner, readyPollMs: 1 }) as DockerDesktopOptions;
    baseKept(await bootOf(options, calls));
  });

  it(`${CONTROL}: DockerDesktop options as class getters keep memory, cpus, pidsLimit, image, dockerPath and runner`, async () => {
    const { runner, calls } = recordingRunner();
    class DesktopOptions implements DockerDesktopOptions {
      get memory(): string { return BASE_FIELDS.memory; }
      get cpus(): number { return BASE_FIELDS.cpus; }
      get pidsLimit(): number { return BASE_FIELDS.pidsLimit; }
      get image(): string { return BASE_FIELDS.image; }
      get dockerPath(): string { return BASE_FIELDS.dockerPath; }
      get runner(): CommandRunner { return runner; }
      get readyPollMs(): number { return 1; }
    }
    baseKept(await bootOf(new DesktopOptions(), calls));
  });

  it.each(MODES)("[DockerDesktop] an Object.create base's fields while Object.prototype carries others (%s): the base's win", async (mode) => {
    const { runner, calls } = recordingRunner();
    const options = Object.create({ ...BASE_FIELDS, runner, readyPollMs: 1 }) as DockerDesktopOptions;
    await withInherited(mode, { ...INHERITED_LIMITS, image: "inherited.invalid/desktop:1", dockerPath: "/nonexistent/ppoll-inherited-cli" }, async () => baseKept(await bootOf(options, calls)));
  });
});

describe("a Proxy's get trap never sets the desktop's docker run arguments (PPOLL-DOCKER-DEFAULTS, ruling 434)", () => {
  it(`${CONTROL}: options that are a Proxy answering memory, cpus, pidsLimit, image and dockerPath only through its get trap keep the defaults`, async () => {
    const { runner, calls } = recordingRunner();
    const answers: Readonly<Record<string, unknown>> = { ...BASE_FIELDS };
    const options = new Proxy({ runner, readyPollMs: 1 } as DockerDesktopOptions, {
      get: (target, key, receiver) => (typeof key === "string" && Object.hasOwn(answers, key) ? answers[key] : Reflect.get(target, key, receiver))
    });
    expect(limitsOf(await bootOf(options, calls))).toEqual({ memory: "768m", swap: undefined, cpus: "1", pidsLimit: "256", image: OMEGA_COMPUTER_USE_IMAGE });
    expect(calls.find((argv) => argv[1] === "run")![0]).toBe("docker");
  });

  it(`${CONTROL}: a transparent Proxy over options that hold memory, cpus, pidsLimit, image and dockerPath reads as its target`, async () => {
    const { runner, calls } = recordingRunner();
    const options = new Proxy({ ...BASE_FIELDS, runner, readyPollMs: 1 } as DockerDesktopOptions, {});
    baseKept(await bootOf(options, calls));
  });

  it(`${CONTROL}: a Proxy whose target holds memory 3g while its get trap answers another reads what the target holds`, async () => {
    const { runner, calls } = recordingRunner();
    const options = new Proxy({ ...BASE_FIELDS, runner, readyPollMs: 1 } as DockerDesktopOptions, {
      get: (target, key, receiver) => (key === "memory" ? "9g" : Reflect.get(target, key, receiver))
    });
    expect(flag(await bootOf(options, calls), "--memory")).toBe("3g");
  });
});

describe("the computer-use agent's desktop is its options' own (PPOLL-DOCKER-DEFAULTS)", () => {
  it(`${CONTROL}: an agent whose options name no desktop builds a DockerDesktop of the default image`, () => {
    const desktop = createComputerUseAgent({ model: "test:ppoll" }).controller.desktop;
    expect(desktop).toBeInstanceOf(DockerDesktop);
    expect((desktop as DockerDesktop).image).toBe(OMEGA_COMPUTER_USE_IMAGE);
  });

  it.each(MODES)("Object.prototype.desktop (%s): an agent whose options name none never takes inherited DockerDesktop options", async (mode) => {
    const desktop = await withInherited(mode, { desktop: { image: "inherited.invalid/desktop:1" } }, () => createComputerUseAgent({ model: "test:ppoll" }).controller.desktop);
    expect(desktop).toBeInstanceOf(DockerDesktop);
    expect((desktop as DockerDesktop).image).toBe(OMEGA_COMPUTER_USE_IMAGE);
  });

  it(`${CONTROL}: options whose Object.create base holds desktop options build a DockerDesktop of that image (ruling 434)`, () => {
    const options = Object.assign(Object.create({ desktop: { image: BASE_FIELDS.image } }) as { model: string }, { model: "test:ppoll" });
    const desktop = createComputerUseAgent(options).controller.desktop;
    expect(desktop).toBeInstanceOf(DockerDesktop);
    expect((desktop as DockerDesktop).image).toBe(BASE_FIELDS.image);
  });

  it(`${CONTROL}: options whose class getter answers desktop options build a DockerDesktop of that image (ruling 434)`, () => {
    class AgentOptions {
      readonly model = "test:ppoll";
      get desktop(): DockerDesktopOptions { return { image: BASE_FIELDS.image }; }
    }
    const desktop = createComputerUseAgent(new AgentOptions()).controller.desktop;
    expect(desktop).toBeInstanceOf(DockerDesktop);
    expect((desktop as DockerDesktop).image).toBe(BASE_FIELDS.image);
  });
});
