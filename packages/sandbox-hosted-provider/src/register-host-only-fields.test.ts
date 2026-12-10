/**
 * Lead ruling 289 Q8 (PPOLL-SANDBOX-c): `inheritEnv`, `secretEnv` and `root` apply only to the local and docker
 * sandboxes. The `e2b` and `daytona` remote providers refuse a policy that sets one, with an error that names it, before
 * any machine is created. At PPOLL-SANDBOX-b's final (c7ad4a32a) such a policy ran on a machine without the field,
 * silently: the host's environment, its variables and the host folder never reached it. A field the policy holds through
 * its class counts, as every other policy field does; one only `Object.prototype` holds is absent (the pollution
 * conformance file, pollution-red/ppoll-sandbox-hosted.test.ts, checks that for each of the three). Lead ruling 393
 * (LOW-2): core's remote sandbox refuses the same fields for every registered provider before its factory runs, and the
 * third-party row pins that its message is the mapping helpers', word for word (core keeps its own copy of the rule,
 * since a package may not import another package's sources). Lead ruling 455 (L2): the helpers read the three fields as
 * core's sandbox reads them, so a Proxy policy that answers one only through its `get` trap is refused by each helper as
 * by core (one row per helper; before, the helpers took it as unset and dropped the field). The services are the
 * package's in-process stand-ins; no network, no key.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, registerRemoteSandboxProvider, resetRemoteSandboxProvidersForTests, type SandboxPolicy } from "@omega/core";
import { daytonaOptionsFromPolicy, e2bOptionsFromPolicy, registerHostedSandboxProviders } from "./register.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";

let e2b: FakeE2B;
let daytona: FakeDaytona;
const saved = { e2b: process.env.E2B_API_KEY, daytona: process.env.DAYTONA_API_KEY };
const FIELDS = { inheritEnv: true, secretEnv: [["PPOLL", "SANDBOX", "C", "NAME"].join("_")], root: "/workspace" } as const;
const PROVIDERS = [
  ["e2b", () => e2b.sandboxes.size],
  ["daytona", () => daytona.sandboxes.size]
] as const;
const refusal = (field: string): string => `Remote sandbox policy sets ${field}, which applies only to mode 'local' or 'docker'`;
/** What `build` throws, or a note that it returned (the field was not refused). */
const thrown = (build: () => unknown): string => {
  try {
    build();
  } catch (error) {
    return (error as Error).message;
  }
  return "returned options: the field was not refused";
};
/** A remote policy that holds `mode` and `provider` and answers `field` only through its `get` trap, with no property behind it. */
const getTrapOnly = (provider: string, field: string, value: unknown): SandboxPolicy =>
  new Proxy({ mode: "remote", provider } as SandboxPolicy, {
    get: (target, key, receiver) => (key === field ? value : Reflect.get(target, key, receiver))
  });
/**
 * Lead ruling 455 (L2): `helper` refuses a Proxy policy that answers each field only through its `get` trap, with the
 * error it gives that field as an own property (the same named error, which never shows the value). Controls: the
 * own field is refused, and a plain policy without the fields still builds `options`.
 */
const expectGetTrapOnlyRefused = (
  helper: (policy: SandboxPolicy) => unknown,
  provider: string,
  plain: SandboxPolicy,
  options: unknown
): void => {
  for (const [field, value] of Object.entries(FIELDS)) {
    const policy = getTrapOnly(provider, field, value);
    expect(Object.hasOwn(policy, field)).toBe(false);
    expect((policy as unknown as Record<string, unknown>)[field]).toEqual(value);
    const named = thrown(() => helper({ mode: "remote", provider, [field]: value } as SandboxPolicy));
    expect(named).toContain(refusal(field));
    const refused = thrown(() => helper(policy));
    expect.soft(refused, field).toBe(named);
    for (const shown of [value].flat()) expect.soft(refused, field).not.toContain(String(shown));
  }
  expect(helper(plain)).toEqual(options);
};

beforeAll(async () => {
  e2b = await startFakeE2B();
  daytona = await startFakeDaytona();
});
afterAll(async () => {
  await e2b.close();
  await daytona.close();
});
beforeEach(() => {
  process.env.E2B_API_KEY = e2b.apiKey;
  process.env.DAYTONA_API_KEY = daytona.apiKey;
  registerHostedSandboxProviders({ daytonaApiUrl: daytona.url, e2bApiUrl: e2b.url, e2bEnvdUrl: (id) => `${e2b.url}/envd/${id}` });
});
afterEach(() => {
  resetRemoteSandboxProvidersForTests();
  for (const [key, value] of [["E2B_API_KEY", saved.e2b], ["DAYTONA_API_KEY", saved.daytona]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("lead ruling 289 Q8: a remote policy that sets inheritEnv, secretEnv or root is refused, naming the field", () => {
  for (const [provider, machines] of PROVIDERS) {
    for (const [field, value] of Object.entries(FIELDS)) {
      it(`${provider}: ${field} is refused before any machine is created`, async () => {
        const before = machines();
        const sandbox = createSandbox({ mode: "remote", provider, [field]: value } as SandboxPolicy);
        try {
          await expect(sandbox.run({ command: "sh", args: ["-c", "echo ran"] })).rejects.toThrow(refusal(field));
          await expect(sandbox.writeFile("a.txt", "a")).rejects.toThrow(refusal(field));
          expect(machines()).toBe(before);
        } finally {
          await sandbox.dispose?.();
        }
      });
    }

    it(`${provider}: a field the policy's class holds is refused too`, async () => {
      class Policy {
        readonly mode = "remote" as const;
        readonly provider = provider;
        get root(): string { return "/workspace"; }
      }
      const before = machines();
      const sandbox = createSandbox(new Policy());
      try {
        await expect(sandbox.run({ command: "true" })).rejects.toThrow(refusal("root"));
        expect(machines()).toBe(before);
      } finally {
        await sandbox.dispose?.();
      }
    });

    it(`${provider}: control, a policy without them runs on a machine`, async () => {
      const sandbox = createSandbox({ mode: "remote", provider, image: "ppoll-c-image", timeoutMs: 20_000 });
      try {
        const ran = await sandbox.run({ command: "sh", args: ["-c", "echo ran"] });
        expect(ran).toMatchObject({ exitCode: 0, stdout: "ran\n" });
        expect(machines()).toBeGreaterThan(0);
      } finally {
        await sandbox.dispose?.();
      }
    });
  }

  it("e2bOptionsFromPolicy and daytonaOptionsFromPolicy refuse each field, and map a policy without them as before", () => {
    for (const [field, value] of Object.entries(FIELDS)) {
      const policy = { mode: "remote", provider: "e2b", [field]: value } as SandboxPolicy;
      expect(() => e2bOptionsFromPolicy(policy)).toThrow(refusal(field));
      expect(() => daytonaOptionsFromPolicy({ ...policy, provider: "daytona" })).toThrow(refusal(field));
    }
    expect(e2bOptionsFromPolicy({ mode: "remote", provider: "e2b", image: "tpl", env: { A: "1" }, network: "none" }))
      .toEqual({ template: "tpl", env: { A: "1" }, allowInternetAccess: false });
    expect(daytonaOptionsFromPolicy({ mode: "remote", provider: "daytona", image: "snap", network: "none" }))
      .toEqual({ snapshot: "snap", networkBlockAll: true });
  });

  it("lead ruling 455: e2bOptionsFromPolicy refuses a Proxy policy that answers a field only through its get trap, as core's sandbox does", () => {
    expectGetTrapOnlyRefused(e2bOptionsFromPolicy, "e2b", { mode: "remote", provider: "e2b", image: "tpl", env: { A: "1" }, network: "none" },
      { template: "tpl", env: { A: "1" }, allowInternetAccess: false });
  });

  it("lead ruling 455: daytonaOptionsFromPolicy refuses a Proxy policy that answers a field only through its get trap, as core's sandbox does", () => {
    expectGetTrapOnlyRefused(daytonaOptionsFromPolicy, "daytona", { mode: "remote", provider: "daytona", image: "snap", network: "none" },
      { snapshot: "snap", networkBlockAll: true });
  });

  it("lead ruling 393: a provider anyone else registers is refused each field with the helpers' message, word for word, before its factory runs", async () => {
    let built = 0;
    registerRemoteSandboxProvider("ppoll-low2-third-party", () => {
      built += 1;
      return createSandbox({ mode: "none" });
    });
    for (const [field, value] of Object.entries(FIELDS)) {
      const policy = { mode: "remote", provider: "ppoll-low2-third-party", [field]: value } as SandboxPolicy;
      let helper = "";
      try {
        e2bOptionsFromPolicy(policy);
      } catch (error) {
        helper = (error as Error).message;
      }
      expect(helper).toContain(refusal(field));
      const sandbox = createSandbox(policy);
      try {
        const refused = await sandbox.run({ command: "true" }).then(() => "resolved", (error: unknown) => (error as Error).message);
        expect(refused).toBe(helper);
      } finally {
        await sandbox.dispose?.();
      }
    }
    expect(built).toBe(0);
  });

  it("the refusal says why and what to do", () => {
    expect(() => e2bOptionsFromPolicy({ mode: "remote", provider: "e2b", secretEnv: ["X"] })).toThrow(
      "Remote sandbox policy sets secretEnv, which applies only to mode 'local' or 'docker': a hosted machine never gets host variables; set the variables it needs in env. Remove secretEnv from the remote policy."
    );
  });
});
