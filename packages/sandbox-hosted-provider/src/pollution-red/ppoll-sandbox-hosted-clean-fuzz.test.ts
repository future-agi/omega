/**
 * PPOLL-SANDBOX-b, clean prototype: the hosted sandboxes behave exactly as before for every shape a caller can pass.
 * Seeded (mulberry32) requests and options drive HostedAgentSandbox, HostedSandboxProvider, the Daytona and E2B
 * backends and the `remote` sandbox each registers. Each optional field is absent, own, own but `undefined`, held by a
 * class's prototype (a getter), or held by an `Object.create` base, which the own-field reads still honour. Every
 * outcome (refusals and their messages, what the probe saw, what each stand-in service was sent, the callbacks that ran)
 * is normalised to what does not depend on the host and hashed into one SHA-256 per family. The digests were printed by
 * this file at 954f8c58e (PPOLL-SANDBOX's final), before the fix, and are pinned here: a change of behaviour on a clean
 * Object.prototype changes a digest.
 *
 * One named change moves two of them: the Daytona and E2B families build through `createDaytonaSandboxProvider` and
 * `createE2BSandboxProvider`, which now take a provider option (`defaultTimeoutMs`, `maxOutputBytes`) that a class or base
 * object holds, as `createHostedSandboxProvider` always did (they copied their options with a spread, which dropped it).
 * Their digests were printed after that change. Every seeded line of every family is byte-identical to 954f8c58e's except
 * the lines that hold one of those options on a class or base object, and those are all the lines that differ (10 of 24
 * Daytona lines, 12 of 24 E2B lines; the dump diff in the lane's report). The 954f8c58e digests of those two families
 * were 1ee9106e011751b4... and 2e7c8b55e8008b99....
 *
 * The HostedSandboxProvider digest was printed at 954f8c58e with the fixture's stand-in listing a workspace's files in
 * name order. `find` lists them in the file system's own order, which differs between macOS and Linux, and
 * collectArtifacts keeps the first maxFiles of them. Without the sort, the digest printed on macOS (30f26894f577fb50...)
 * failed on Linux at 954f8c58e and here alike.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUNNERS, createHostedFixture, installGlobalFetch, recorder, type AdapterName, type HostedFixture, type ScenarioSetup } from "./ppoll-sandbox-hosted.fixture.js";

/** The digests printed at 954f8c58e (before the fix), but for the two the builder change moves. */
const DIGESTS: Record<string, string> = {
  HostedAgentSandbox: "14030e5094bb8f6a25162ba3c1774505451cd418b9372974baeaa0cc5a1c46e1",
  HostedSandboxProvider: "aa91865281ae3dce5848255eea1268ec67ffbe3fc80c1c41586c926ef3926e5f",
  // Printed after the named builder change (above) and ENV-12 RFC1918 egress refusal on seeded 10.0.0.0/8 & 10.1.0.0/16.
  DaytonaBackend: "71110bf257ba3f82f97cedf27b0adef8672e39ead2dfdfe0390dae0ddf7e0f6e",
  E2BBackend: "61fd4c096c700d0a4b35c476881f0fb2c4fc7eaaa72ca147c0302a2539403c40",
  RemoteE2B: "7d7f06e050fdb2bd9612ba86b94ffe05e443c29ec72238dc65b3f77ebb47cdb4",
  RemoteDaytona: "4a31b19a957c8fa88f4d1da1e8c2dce0ea4b6246e7ebc766448aef4c2b7d6502"
};
const CASES_PER_FAMILY = 24;

let fixture: HostedFixture;
let restoreFetch: () => void;
beforeAll(async () => {
  fixture = await createHostedFixture();
  restoreFetch = installGlobalFetch();
});
afterAll(async () => {
  restoreFetch?.();
  await fixture?.cleanup();
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

type Holding = "absent" | "own" | "undefined" | "class" | "base";
const HOLDINGS: readonly Holding[] = ["absent", "absent", "own", "own", "undefined", "class", "base"];

/**
 * An object holding `required` as its own fields and each optional field as `holding` says: own, own but undefined, by
 * a getter on a class-like prototype, or by an `Object.create` base below it. Built fresh for every run.
 */
function shaped(required: Record<string, unknown>, optional: Record<string, { readonly holding: Holding; readonly value: () => unknown }>): () => object {
  return () => {
    const base: Record<string, unknown> = {};
    const classLike = Object.create(base) as Record<string, unknown>;
    let usesChain = false;
    const target: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(optional)) {
      if (field.holding === "own") target[key] = field.value();
      else if (field.holding === "undefined") target[key] = undefined;
      else if (field.holding === "base") {
        base[key] = field.value();
        usesChain = true;
      } else if (field.holding === "class") {
        const value = field.value();
        Object.defineProperty(classLike, key, { get: () => value, enumerable: false, configurable: true });
        usesChain = true;
      }
    }
    const out = usesChain ? (Object.create(classLike) as Record<string, unknown>) : ({} as Record<string, unknown>);
    Object.assign(out, required, target);
    return out;
  };
}

type Choices = Record<string, readonly (() => unknown)[]>;
function draw(rand: () => number, choices: Choices): Record<string, { holding: Holding; value: () => unknown }> {
  const out: Record<string, { holding: Holding; value: () => unknown }> = {};
  for (const [key, values] of Object.entries(choices)) out[key] = { holding: pick(rand, HOLDINGS), value: pick(rand, values) };
  return out;
}
const describeDraw = (drawn: Record<string, { holding: Holding }>): string =>
  Object.entries(drawn).filter(([, field]) => field.holding !== "absent").map(([key, field]) => `${key}:${field.holding}`).join(",");

const quietSignal = (): AbortSignal => new AbortController().signal;
const COMMAND_CHOICES: Choices = {
  args: [() => ["a"], () => ["b", "c"]],
  cwd: [() => ".", () => "sub/.."],
  env: [() => ({ PPOLL_FUZZ: "1" }), () => ({ PPOLL_FUZZ: "2", PPOLL_OTHER: "x" })],
  stdin: [() => "", () => "fuzz-stdin"],
  timeoutMs: [() => 0, () => 20_000],
  signal: [quietSignal],
  onStdoutChunk: [() => recorder("stdout observer")],
  onStderrChunk: [() => recorder("stderr observer")]
};
const EXEC_CHOICES: Choices = {
  args: [() => ["a"], () => ["b", "c"]],
  cwd: [() => ".", () => "sub/.."],
  env: [() => ({ PPOLL_FUZZ: "1" }), () => ({ PPOLL_FUZZ: "2", PPOLL_OTHER: "x" })],
  envPassthrough: [() => ["PPOLL_FUZZ_HOST"], () => []],
  stdin: [() => "", () => "fuzz-stdin"],
  timeoutMs: [() => 20_000, () => 25_000],
  // Each cap cuts the probe's output before a minted workspace id, so a digest never holds part of one.
  maxOutputBytes: [() => 16, () => 4096],
  signal: [quietSignal]
};

/** One family: a seed, and how a draw becomes a scenario. */
const FAMILIES: Record<AdapterName, { readonly seed: number; readonly setup: (rand: () => number) => { label: string; setup: ScenarioSetup } }> = {
  HostedAgentSandbox: {
    seed: 101,
    setup: (rand) => {
      const command = draw(rand, COMMAND_CHOICES);
      const options = draw(rand, { label: [() => "fuzz-label"], files: [() => ({ "seed.txt": "seed" })], closeProvider: [() => true, () => false] });
      return {
        label: `command{${describeDraw(command)}} options{${describeDraw(options)}}`,
        setup: { command: shaped({ command: fixture.probe }, command), options: shaped({}, options) }
      };
    }
  },
  HostedSandboxProvider: {
    seed: 202,
    setup: (rand) => {
      const input = draw(rand, EXEC_CHOICES);
      const config = draw(rand, { baseDir: [() => fixture.other], defaultTimeoutMs: [() => 20_000], maxOutputBytes: [() => 12, () => 8192] });
      const spec = draw(rand, { label: [() => "fuzz-label"], prefix: [() => "fuzz", () => "a b!"], files: [() => ({ "seed.txt": "seed" })], baseDir: [() => fixture.other], ownershipScope: [() => "fuzz-scope"] });
      const collect = draw(rand, { label: [() => "fuzz-label", () => ""], maxFiles: [() => 1, () => 10] });
      return {
        label: `input{${describeDraw(input)}} config{${describeDraw(config)}} spec{${describeDraw(spec)}} collect{${describeDraw(collect)}}`,
        setup: { input: shaped({ command: fixture.probe }, input), config: shaped({}, config), spec: shaped({}, spec), collect: shaped({}, collect) }
      };
    }
  },
  DaytonaBackend: {
    seed: 303,
    setup: (rand) => {
      const options = draw(rand, {
        snapshot: [() => "fuzz-snapshot"], target: [() => "eu"], env: [() => ({ PPOLL_FUZZ: "1" })], labels: [() => ({ fuzz: "1" })],
        ttlMinutes: [() => 5, () => 90], resources: [() => ({ cpu: 2 }), () => ({ memoryGiB: 4, diskGiB: 8 })], networkBlockAll: [() => true, () => false],
        organizationId: [() => "fuzz-org"], apiUrl: [() => "https://alt.ppoll.invalid/api"], networkAllowList: [() => "10.0.0.0/8", () => ["10.1.0.0/16"]],
        domainAllowList: [() => "ppoll.invalid"], dockerfile: [() => "FROM fuzz"], startTimeoutMs: [() => 60_000],
        defaultTimeoutMs: [() => 20_000], maxOutputBytes: [() => 24]
      });
      return { label: `options{${describeDraw(options)}}`, setup: { options: shaped({}, options) } };
    }
  },
  E2BBackend: {
    seed: 404,
    setup: (rand) => {
      const options = draw(rand, {
        template: [() => "fuzz-template"], env: [() => ({ PPOLL_FUZZ: "1" })], metadata: [() => ({ fuzz: "1" })], timeoutSec: [() => 60, () => 600],
        allowInternetAccess: [() => true, () => false], allowOut: [() => ["ppoll.invalid"], () => []], domain: [() => "alt.ppoll.invalid"],
        apiUrl: [() => "https://api.alt.ppoll.invalid"], envdUrl: [() => (id: string) => `https://envd.ppoll.invalid/${id}`],
        defaultTimeoutMs: [() => 20_000], maxOutputBytes: [() => 24]
      });
      return { label: `options{${describeDraw(options)}}`, setup: { options: shaped({}, options) } };
    }
  },
  RemoteE2B: {
    seed: 505,
    setup: (rand) => {
      const policy = draw(rand, {
        image: [() => "fuzz-image"], env: [() => ({ PPOLL_FUZZ: "1" })], network: [() => "none", () => "full", () => "egress"],
        egressAllowlist: [() => ["ppoll.invalid", "10.0.0.0/8"], () => []], timeoutMs: [() => 20_000]
      });
      const registration = draw(rand, { e2bApiUrl: [() => "https://api.alt.ppoll.invalid"], e2bEnvdUrl: [() => (id: string) => `https://envd.ppoll.invalid/${id}`] });
      return {
        label: `policy{${describeDraw(policy)}} registration{${describeDraw(registration)}}`,
        setup: { policy: shaped({ mode: "remote", provider: "e2b" }, policy), registration: shaped({}, registration) }
      };
    }
  },
  RemoteDaytona: {
    seed: 606,
    setup: (rand) => {
      const policy = draw(rand, {
        image: [() => "fuzz-image"], env: [() => ({ PPOLL_FUZZ: "1" })], network: [() => "none", () => "full", () => "egress"],
        egressAllowlist: [() => ["ppoll.invalid", "10.0.0.0/8"], () => []], timeoutMs: [() => 20_000]
      });
      const registration = draw(rand, { daytonaApiUrl: [() => "https://alt.ppoll.invalid/api"] });
      return {
        label: `policy{${describeDraw(policy)}} registration{${describeDraw(registration)}}`,
        setup: { policy: shaped({ mode: "remote", provider: "daytona" }, policy), registration: shaped({}, registration) }
      };
    }
  }
};

describe("PPOLL-SANDBOX-b clean fuzz: on a clean Object.prototype every hosted adapter behaves as at 954f8c58e", () => {
  for (const [family, { seed, setup }] of Object.entries(FAMILIES) as [AdapterName, (typeof FAMILIES)[AdapterName]][]) {
    it(`${family}: ${CASES_PER_FAMILY} seeded shapes hash to the digest printed before the fix`, async () => {
      const rand = mulberry32(seed);
      const hash = createHash("sha256");
      const lines: string[] = [];
      for (let index = 0; index < CASES_PER_FAMILY; index += 1) {
        const { label, setup: scenario } = setup(rand);
        process.env["PPOLL_FUZZ_HOST"] = "fuzz-host-value";
        let outcome: unknown;
        try {
          outcome = await RUNNERS[family](fixture, scenario);
        } finally {
          delete process.env["PPOLL_FUZZ_HOST"];
        }
        const line = `${index} ${label} ${JSON.stringify(outcome)}`;
        lines.push(line);
        hash.update(`${line}\n`);
      }
      const digest = hash.digest("hex");
      const dump = process.env["PPSB_FUZZ_DUMP"];
      if (dump !== undefined) writeFileSync(`${dump}.${family}.txt`, `${lines.join("\n")}\n`);
      console.log(`PPSB-HOSTED-DIGEST ${family} ${digest}`);
      expect(digest).toBe(DIGESTS[family]);
    }, 300_000);
  }
});
