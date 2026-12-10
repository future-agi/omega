/**
 * Lead ruling 393 (PPOLL-SANDBOX-c LOW-2): `inheritEnv`, `secretEnv` and `root` apply only to the local and docker
 * sandboxes, and every remote provider is refused a policy that sets one, not only the `e2b` and `daytona` providers of
 * @omega/sandbox-hosted-provider. At 760afc51b0 a provider anyone registered through `registerRemoteSandboxProvider` was
 * handed such a policy, field and all. Now the first operation that would reach the machine rejects with the error the
 * hosted providers give, naming the field and never its value, and the provider's factory never runs. A field the policy holds through its
 * own class or base object counts; one only `Object.prototype` holds is absent (each such row sets it and removes it
 * around itself). The control: a policy without the three creates through the same provider. The provider is a
 * recording stand-in: no machine, no network.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox } from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import type { Sandbox, SandboxCommandResult, SandboxPolicy } from "./types.js";

const PROVIDER = "ppoll-low2-third-party";
/** A host variable name and a host folder the refusal must never show (not secret-shaped). */
const HOST_NAME = ["PPOLL", "LOW2", "HOST", "NAME"].join("_");
const ROOT_VALUE = ["", "ppoll-low2", "root-value"].join("/");
const FIELDS = { inheritEnv: true, secretEnv: [HOST_NAME], root: ROOT_VALUE } as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];
/** The hosted providers' reasons, word for word (packages/sandbox-hosted-provider/src/register.ts). */
const WHY: Record<Field, string> = {
  inheritEnv: "a hosted machine never gets the host's environment; set the variables it needs in env",
  secretEnv: "a hosted machine never gets host variables; set the variables it needs in env",
  root: "a hosted machine has its own workspace, where every file path resolves, never a folder on the host"
};
const refusal = (field: Field): string =>
  `Remote sandbox policy sets ${field}, which applies only to mode 'local' or 'docker': ${WHY[field]}. Remove ${field} from the remote policy.`;
const ANSWER: SandboxCommandResult = { exitCode: 0, stdout: "third-party-ran", stderr: "", timedOut: false };

let built: SandboxPolicy[];
let ran: string[];
let unregister: () => void;

/** The machine the third-party provider hands out: it records what reaches it. */
function standIn(): Sandbox {
  return {
    mode: "remote",
    async run(command) {
      ran.push(command.command);
      return ANSWER;
    },
    async readFile() {
      return "third-party-file";
    },
    async writeFile() {},
    async listFiles() {
      return ["third-party.txt"];
    }
  };
}

beforeEach(() => {
  built = [];
  ran = [];
  unregister = registerRemoteSandboxProvider(PROVIDER, (policy) => {
    built.push(policy);
    return standIn();
  });
});
afterEach(() => unregister());

/** The message the operation rejects with (the row fails when it resolves). */
async function rejection(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("the operation resolved: the policy reached the provider");
}

/** What a refused policy must never show: each value the caller set. */
function expectNoValue(message: string): void {
  for (const value of [HOST_NAME, ROOT_VALUE, "true", "false"]) expect(message).not.toContain(value);
}

describe("lead ruling 393: a provider registered through registerRemoteSandboxProvider is refused inheritEnv, secretEnv and root", () => {
  for (const field of FIELD_NAMES) {
    it(`${field}: the first operation rejects, naming the field and never its value, and the factory never runs`, async () => {
      const sandbox = createSandbox({ mode: "remote", provider: PROVIDER, [field]: FIELDS[field] } as SandboxPolicy);
      try {
        const message = await rejection(() => sandbox.run({ command: "probe" }));
        expect(message).toBe(refusal(field));
        expectNoValue(message);
        expect(await rejection(() => sandbox.writeFile("a.txt", "a"))).toBe(refusal(field));
        expect(await rejection(() => sandbox.readFile("a.txt"))).toBe(refusal(field));
        expect(await rejection(() => sandbox.listFiles("."))).toBe(refusal(field));
        expect(built).toEqual([]);
        expect(ran).toEqual([]);
      } finally {
        await sandbox.dispose?.();
      }
    });
  }

  it("inheritEnv: false is refused too (the field is set)", async () => {
    const sandbox = createSandbox({ mode: "remote", provider: PROVIDER, inheritEnv: false });
    const message = await rejection(() => sandbox.run({ command: "probe" }));
    expect(message).toBe(refusal("inheritEnv"));
    expectNoValue(message);
    expect(built).toEqual([]);
  });

  it("a field the policy's own class or base object holds counts", async () => {
    class Policy {
      readonly mode = "remote" as const;
      readonly provider = PROVIDER;
      get secretEnv(): string[] {
        return [HOST_NAME];
      }
    }
    const fromClass = createSandbox(new Policy());
    const fromBase = createSandbox(Object.assign(Object.create({ root: ROOT_VALUE }) as SandboxPolicy, { mode: "remote", provider: PROVIDER }));
    expect(await rejection(() => fromClass.run({ command: "probe" }))).toBe(refusal("secretEnv"));
    expect(await rejection(() => fromBase.run({ command: "probe" }))).toBe(refusal("root"));
    expect(built).toEqual([]);
  });

  it("control: a policy without the three creates through that provider, which gets the caller's policy", async () => {
    const policy: SandboxPolicy = { mode: "remote", provider: PROVIDER, image: "ppoll-low2-image", env: { A: "1" }, timeoutMs: 5_000 };
    const sandbox = createSandbox(policy);
    try {
      expect(built).toEqual([]); // building the sandbox asks for nothing
      expect(await sandbox.run({ command: "probe" })).toEqual(ANSWER);
      expect(await sandbox.readFile("a.txt")).toBe("third-party-file");
      expect(built).toHaveLength(1);
      expect(built[0]).toBe(policy);
      expect(ran).toEqual(["probe"]);
    } finally {
      await sandbox.dispose?.();
    }
  });

  for (const field of FIELD_NAMES) {
    describe(`an inherited ${field} (only Object.prototype holds it) is not set`, () => {
      beforeEach(() => {
        Object.defineProperty(Object.prototype, field, { value: FIELDS[field], configurable: true, writable: true, enumerable: false });
      });
      afterEach(() => {
        delete (Object.prototype as Record<string, unknown>)[field];
      });

      it("a plain policy still creates through that provider", async () => {
        const policy: SandboxPolicy = { mode: "remote", provider: PROVIDER };
        const sandbox = createSandbox(policy);
        try {
          expect(await sandbox.run({ command: "probe" })).toEqual(ANSWER);
          expect(built).toHaveLength(1);
          expect(built[0]).toBe(policy);
          expect(ran).toEqual(["probe"]);
        } finally {
          await sandbox.dispose?.();
        }
      });
    });
  }
});
