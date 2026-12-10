/**
 * PPOLL-AUTHZ-DEFAULT (lead ruling 355 and its 10-25 addendum, a 4cd release blocker): authorizeOmegaOperation's default
 * comes only from the policy's own defaultDecision, and the credential directory reads its fields only as the directory
 * and each entry hold them. The lead's conformance file (../operation-authorization-pollution.conformance.test.ts)
 * plants permissive values on Object.prototype. These cases cover what it does not, with no planted Object.prototype
 * value: rule R's refusal by name (a field only a Proxy's `get` trap answers, on a clean prototype, on the matched entry
 * and on any other), a directory or entry that lacks a field of its own, a list with a hole (an index the list does not
 * hold), and controls that show a transparent Proxy and a class's getters read as before. Line numbers are the reads at
 * c1262fe77e (PPOLL-GRANTS-c) that each case covers; the edits keep each region the same length, so the ranges the docs
 * cite do not move. No model call, no network.
 *
 * The fold (lead rulings 358, 381 Q4 and 387) adds: (5) holes in a policy's roles, a role's grants, a grant's actions and
 * resourceIds and a principal's roles, on a clean prototype; (6) the syscall table's merged policy (rule R for the base
 * policy's defaultDecision, the holes the table copies, and the principal's own id on both principals it builds); (7) a
 * principal's id, read only as its own; (8) worker-command-approval's defaultDecision, read only as the policy's own.
 * Sections (1) to (6) plant nothing on Object.prototype. Sections (7) and (8) plant only what the fold notes name (`id`,
 * `defaultDecision`), in the three modes they name, through the shared pollution harness, which removes each plant when
 * its case ends; every polluted case follows a clean control.
 *
 * Lead ruling 411 adds: in (6), a class instance whose id is a getter decides and is recorded the same through the table
 * as directly (A4); in (8), the reason names a default that is not the policy's own (A2); and (9), the record's
 * matchedRole and the allow reason name a role only by its own `role` (lead ruling 409 (3), from the GRANTS-c final
 * check's extraMatchedRole probe; it plants only `role`, through the same harness, after a clean control).
 */
import { describe, expect, it } from "vitest";
import { withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { InMemoryOmegaAuditLogStore } from "../audit-log-store.js";
import { createSyscallTable } from "../harness-os/syscall/table.js";
import type { CapabilitySet, Syscall } from "../harness-os/syscall/types.js";
import {
  assertOmegaOperationAuthorized,
  authorizeOmegaOperation,
  isOmegaAccessPolicy,
  isOmegaCredentialDirectory,
  OmegaAuthorizationError,
  parseOmegaAccessPolicy,
  resolveOmegaCredentialPrincipal,
  type OmegaAccessPolicy,
  type OmegaCredentialDirectory,
  type OmegaCredentialEntry,
  type OmegaPrincipal
} from "../operation-authorization.js";
import { createOmegaWorkerCommandApproval, type OmegaWorkerCommandApprovalPolicy } from "../worker-command-approval.js";

const CONTROL = "control, clean prototype";
const NOT_A_POLICY = `Value is not a valid access policy ({ roles: [{ role, grants: [{ resource, actions, resourceIds? }] }], defaultDecision?: "allow"|"deny" }).`;
/** The refusal rule R names: the holder, the field, and what to pass instead. */
const refusal = (holder: string, field: string): string =>
  `${holder} answers "${field}" only through a Proxy's get trap, with no such field behind it, so Omega refuses the read rather than guess its value. ` +
  `Pass a plain object, or a Proxy whose target holds "${field}".`;

/** The outcome of `run`: its value, or `threw <message>`. */
function settle(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    return `threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
  }
}

/** A list of `length` that holds only `items`' indices itself: every other index below `length` is a hole. */
function sparse<T>(length: number, items: Readonly<Record<number, T>>): T[] {
  const list = new Array<T>(length);
  for (const [index, item] of Object.entries(items)) list[Number(index)] = item;
  return list;
}

/** A transparent Proxy with an empty handler: every trap is the default, so it forwards to its target. */
const forward = <T extends object>(target: T): T => new Proxy(target, {}) as T;
/** `record` as a Proxy whose `fields` exist only through its `get` trap (its target holds none of them). */
function trapOnly<T extends object>(record: T, fields: readonly string[]): T {
  const answers = Object.fromEntries(fields.filter((field) => Object.hasOwn(record, field)).map((field) => [field, (record as Record<string, unknown>)[field]]));
  const target = Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(answers, key) ? answers[key] : Reflect.get(object, key, receiver)) }) as T;
}

const VIEWER = { role: "viewer", grants: [{ resource: "agent", actions: ["read"] }] };
const READ = { action: "read", resource: "agent" };
const DELETE = { action: "delete", resource: "agent" };
// Credential values are built from parts, so no literal in this file looks like a key.
const CRED_A = ["cred", "a"].join("-");
const CRED_B = ["cred", "b"].join("-");

describe("(1) rule R: a field only a Proxy's get trap answers is refused by name, on a clean prototype", () => {
  it(`[operation-authorization.ts:88, 224-226 policy.defaultDecision] a policy whose defaultDecision only a get trap answers: authorizeOmegaOperation and assertOmegaOperationAuthorized refuse it with a TypeError that names the policy and the field, and the validator rejects it; never allow`, () => {
    const policy = trapOnly({ roles: [VIEWER], defaultDecision: "allow" }, ["defaultDecision"]) as OmegaAccessPolicy;
    const got = {
      unmatched: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, DELETE, policy).decision),
      matched: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, policy).decision),
      asserted: settle(() => assertOmegaOperationAuthorized({ id: "u1", roles: ["viewer"] }, DELETE, policy).decision),
      valid: isOmegaAccessPolicy(policy),
      parsed: settle(() => { parseOmegaAccessPolicy(policy); return "parsed"; })
    };
    const refused = `threw TypeError: ${refusal("The access policy", "defaultDecision")}`;
    expect(got).toEqual({ unmatched: refused, matched: refused, asserted: refused, valid: false, parsed: `threw Error: ${NOT_A_POLICY}` });
  });

  it(`[operation-authorization.ts:292, 326-330 directory.credentials] a directory whose credentials list only a get trap answers: resolveOmegaCredentialPrincipal refuses it with a TypeError that names the directory and the field, and the validator rejects it`, () => {
    const directory = trapOnly({ credentials: [{ credential: CRED_A, principalId: "ada", roles: ["viewer"] }] }, ["credentials"]) as OmegaCredentialDirectory;
    expect({
      resolved: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)),
      valid: isOmegaCredentialDirectory(directory)
    }).toEqual({ resolved: `threw TypeError: ${refusal("The credential directory", "credentials")}`, valid: false });
  });

  for (const field of ["credential", "principalId", "roles", "scopes"] as const) {
    it(`[operation-authorization.ts:293, 301-303, 310-317 entry.${field}] an entry whose ${field} only a get trap answers: resolveOmegaCredentialPrincipal refuses it with a TypeError that names the entry and the field, and the validator rejects the directory`, () => {
      const entry = trapOnly({ credential: CRED_A, principalId: "ada", roles: ["viewer"], scopes: ["read"] }, [field]);
      const directory = { credentials: [entry] } as OmegaCredentialDirectory;
      expect({
        resolved: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)),
        valid: isOmegaCredentialDirectory(directory)
      }).toEqual({ resolved: `threw TypeError: ${refusal("A credential entry", field)}`, valid: false });
    });
  }

  for (const field of ["principalId", "roles", "scopes"] as const) {
    it(`[operation-authorization.ts:293, 301-303, 310-317 entry.${field}, an entry that does not match] an entry whose ${field} only a get trap answers is refused although another entry matches, before it or after it, and the validator rejects the directory`, () => {
      const other = trapOnly({ credential: CRED_B, principalId: "bob", roles: ["viewer"], scopes: ["read"] }, [field]);
      const matching = { credential: CRED_A, principalId: "ada", roles: ["viewer"] };
      const before = { credentials: [other, matching] } as OmegaCredentialDirectory;
      const after = { credentials: [matching, other] } as OmegaCredentialDirectory;
      const refused = `threw TypeError: ${refusal("A credential entry", field)}`;
      expect({
        before: settle(() => resolveOmegaCredentialPrincipal(before, CRED_A)),
        after: settle(() => resolveOmegaCredentialPrincipal(after, CRED_A)),
        valid: [isOmegaCredentialDirectory(before), isOmegaCredentialDirectory(after)]
      }).toEqual({ before: refused, after: refused, valid: [false, false] });
    });
  }
});

describe("(2) a directory or an entry with no field of its own is read as lacking it (clean prototype)", () => {
  it(`[operation-authorization.ts:292] a directory with no credentials list of its own authenticates nobody, and is not valid`, () => {
    const directory = {} as OmegaCredentialDirectory;
    expect({ resolved: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)), valid: isOmegaCredentialDirectory(directory) }).toEqual({ resolved: undefined, valid: false });
  });

  it(`[operation-authorization.ts:293, 301 entry.credential, entry.principalId] an entry with no credential of its own matches nothing; a matched entry with no principalId of its own resolves to no principal`, () => {
    const directory = { credentials: [{ principalId: "ada", roles: ["viewer"] }, { credential: CRED_B, roles: ["viewer"] }] } as unknown as OmegaCredentialDirectory;
    expect({
      noCredential: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)),
      noPrincipal: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_B)),
      valid: isOmegaCredentialDirectory(directory)
    }).toEqual({ noCredential: undefined, noPrincipal: undefined, valid: false });
  });

  it(`[operation-authorization.ts:302-303 entry.roles, entry.scopes] a matched entry with no roles or scopes of its own resolves with no roles and no scopes`, () => {
    const directory = { credentials: [{ credential: CRED_A, principalId: "ada" }] } as unknown as OmegaCredentialDirectory;
    expect({ resolved: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)), valid: isOmegaCredentialDirectory(directory) }).toEqual({ resolved: { id: "ada", roles: [] }, valid: false });
  });
});

describe("(4) a list counts only the indices it holds itself: a hole is no entry, role or scope (clean prototype)", () => {
  it(`[operation-authorization.ts:292, 330, 334-338 directory.credentials] a credentials list with a hole: the entry it holds resolves, the hole authenticates nobody, and the directory is not valid`, () => {
    const directory = { credentials: sparse(2, { 1: { credential: CRED_A, principalId: "ada", roles: ["viewer"] } }) } as OmegaCredentialDirectory;
    expect({
      held: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_A)),
      other: settle(() => resolveOmegaCredentialPrincipal(directory, CRED_B)),
      valid: settle(() => isOmegaCredentialDirectory(directory))
    }).toEqual({ held: { id: "ada", roles: ["viewer"] }, other: undefined, valid: false });
  });

  it(`[operation-authorization.ts:302, 314-315 entry.roles] a roles list with a hole resolves to the roles it holds, one of only holes to none, and the directory is not valid`, () => {
    const entry = (roles: readonly string[]): OmegaCredentialEntry => ({ credential: CRED_A, principalId: "ada", roles });
    const withHole = { credentials: [entry(sparse(2, { 1: "viewer" }))] } as OmegaCredentialDirectory;
    const onlyHoles = { credentials: [entry(sparse<string>(1, {}))] } as OmegaCredentialDirectory;
    expect({
      withHole: settle(() => resolveOmegaCredentialPrincipal(withHole, CRED_A)),
      onlyHoles: settle(() => resolveOmegaCredentialPrincipal(onlyHoles, CRED_A)),
      valid: [isOmegaCredentialDirectory(withHole), isOmegaCredentialDirectory(onlyHoles)]
    }).toEqual({ withHole: { id: "ada", roles: ["viewer"] }, onlyHoles: { id: "ada", roles: [] }, valid: [false, false] });
  });

  it(`[operation-authorization.ts:303, 316-317 entry.scopes] a scopes list with a hole resolves to the scopes it holds, one of only holes to no scopes, and the directory is not valid`, () => {
    const entry = (scopes: readonly string[]): OmegaCredentialEntry => ({ credential: CRED_A, principalId: "ada", roles: ["viewer"], scopes });
    const withHole = { credentials: [entry(sparse(2, { 1: "read" }))] } as OmegaCredentialDirectory;
    const onlyHoles = { credentials: [entry(sparse<string>(2, {}))] } as OmegaCredentialDirectory;
    expect({
      withHole: settle(() => resolveOmegaCredentialPrincipal(withHole, CRED_A)),
      onlyHoles: settle(() => resolveOmegaCredentialPrincipal(onlyHoles, CRED_A)),
      valid: [isOmegaCredentialDirectory(withHole), isOmegaCredentialDirectory(onlyHoles)]
    }).toEqual({ withHole: { id: "ada", roles: ["viewer"], scopes: ["read"] }, onlyHoles: { id: "ada", roles: ["viewer"] }, valid: [false, false] });
  });
});

describe("(3) controls: a transparent Proxy reads as its target, and a class's getters are the object's own", () => {
  it(`${CONTROL}: a transparent Proxy policy with its own default allow is honoured; one with no default denies; both are valid`, () => {
    const allowing = forward({ roles: [VIEWER], defaultDecision: "allow" }) as OmegaAccessPolicy;
    const silent = forward({ roles: [VIEWER] }) as OmegaAccessPolicy;
    expect({
      allowing: authorizeOmegaOperation({ id: "u1", roles: [] }, DELETE, allowing).decision,
      silent: authorizeOmegaOperation({ id: "u1", roles: [] }, DELETE, silent).decision,
      matched: authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, silent).decision,
      valid: [isOmegaAccessPolicy(allowing), isOmegaAccessPolicy(silent)]
    }).toEqual({ allowing: "allow", silent: "deny", matched: "allow", valid: [true, true] });
  });

  it(`${CONTROL}: a transparent Proxy directory and entries resolve as their targets, and are valid`, () => {
    const directory = forward({ credentials: [forward({ credential: CRED_A, principalId: "ada", roles: ["viewer"], scopes: ["read"] })] }) as OmegaCredentialDirectory;
    expect({ resolved: resolveOmegaCredentialPrincipal(directory, CRED_A), other: resolveOmegaCredentialPrincipal(directory, CRED_B), valid: isOmegaCredentialDirectory(directory) })
      .toEqual({ resolved: { id: "ada", roles: ["viewer"], scopes: ["read"] }, other: undefined, valid: true });
  });

  it(`${CONTROL}: an entry whose fields are its class's getters resolves to them, and is valid`, () => {
    class Entry {
      get credential() { return CRED_A; }
      get principalId() { return "ada"; }
      get roles() { return ["viewer"]; }
      get scopes() { return ["read"]; }
    }
    const directory = { credentials: [new Entry()] } as unknown as OmegaCredentialDirectory;
    expect({ resolved: resolveOmegaCredentialPrincipal(directory, CRED_A), valid: isOmegaCredentialDirectory(directory) })
      .toEqual({ resolved: { id: "ada", roles: ["viewer"], scopes: ["read"] }, valid: true });
  });
});

describe("(5) a policy's lists count only the indices they hold: a hole is no role, grant, action or resource id (clean prototype; ruling 387 Q-B)", () => {
  const OPEN_POLICY: OmegaAccessPolicy = { roles: [VIEWER] };
  const reasonsOf = (decision: { reasons: readonly string[] }): readonly string[] => decision.reasons;

  it(`[operation-authorization.ts:95, 222-223 policy.roles] a policy's roles list with a hole: the role it holds still grants, the hole grants nothing, and the validator rejects the policy`, () => {
    const policy = { roles: sparse(2, { 1: VIEWER }) } as OmegaAccessPolicy;
    expect({
      read: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, policy).decision),
      remove: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, DELETE, policy).decision),
      valid: isOmegaAccessPolicy(policy),
      parsed: settle(() => { parseOmegaAccessPolicy(policy); return "parsed"; })
    }).toEqual({ read: "allow", remove: "deny", valid: false, parsed: `threw Error: ${NOT_A_POLICY}` });
  });

  it(`[operation-authorization.ts:97, 210-211 role.grants] a role's grants list with a hole: the grant it holds still matches, and the validator rejects the policy`, () => {
    const policy = { roles: [{ role: "viewer", grants: sparse(2, { 1: { resource: "agent", actions: ["read"] } }) }] } as OmegaAccessPolicy;
    expect({
      read: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, policy).decision),
      remove: settle(() => authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, DELETE, policy).decision),
      valid: isOmegaAccessPolicy(policy)
    }).toEqual({ read: "allow", remove: "deny", valid: false });
  });

  it(`[operation-authorization.ts:197-199, 355 grant.actions] a grant's actions list with a hole: the action it holds still matches, a list of only holes matches nothing, and the validator rejects the policy`, () => {
    const withHole = { roles: [{ role: "viewer", grants: [{ resource: "agent", actions: sparse(2, { 1: "read" }) }] }] } as OmegaAccessPolicy;
    const onlyHoles = { roles: [{ role: "viewer", grants: [{ resource: "agent", actions: sparse<string>(1, {}) }] }] } as OmegaAccessPolicy;
    expect({
      read: authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, withHole).decision,
      remove: authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, DELETE, withHole).decision,
      onlyHoles: authorizeOmegaOperation({ id: "u1", roles: ["viewer"] }, READ, onlyHoles).decision,
      valid: [isOmegaAccessPolicy(withHole), isOmegaAccessPolicy(onlyHoles)]
    }).toEqual({ read: "allow", remove: "deny", onlyHoles: "deny", valid: [false, false] });
  });

  it(`[operation-authorization.ts:200-201, 358, 360 grant.resourceIds] a grant's resourceIds list with a hole: the id it holds still matches, other ids and none do not, and the validator rejects the policy`, () => {
    const policy = { roles: [{ role: "viewer", grants: [{ resource: "agent", actions: ["read"], resourceIds: sparse(2, { 1: "a1" }) }] }] } as OmegaAccessPolicy;
    const viewer = { id: "u1", roles: ["viewer"] };
    expect({
      held: authorizeOmegaOperation(viewer, { ...READ, resourceId: "a1" }, policy).decision,
      other: authorizeOmegaOperation(viewer, { ...READ, resourceId: "a2" }, policy).decision,
      none: authorizeOmegaOperation(viewer, READ, policy).decision,
      valid: isOmegaAccessPolicy(policy)
    }).toEqual({ held: "allow", other: "deny", none: "deny", valid: false });
  });

  it(`[operation-authorization.ts:89, 108 principal.roles] a principal's roles list with a hole: the role it holds still grants, and a denial names only the roles it holds`, () => {
    const withHole = { id: "u1", roles: sparse(2, { 1: "viewer" }) };
    const onlyHoles = { id: "u1", roles: sparse<string>(1, {}) };
    expect({
      read: authorizeOmegaOperation(withHole, READ, OPEN_POLICY).decision,
      remove: reasonsOf(authorizeOmegaOperation(withHole, DELETE, OPEN_POLICY)),
      onlyHoles: reasonsOf(authorizeOmegaOperation(onlyHoles, READ, OPEN_POLICY))
    }).toEqual({
      read: "allow",
      remove: ["no grant for delete on agent among roles [viewer]; default deny"],
      onlyHoles: ["no grant for read on agent among roles [(none)]; default deny"]
    });
  });
});

describe("(6) the syscall table reads its base policy as authorizeOmegaOperation does (clean prototype; ruling 387 Q-A and Q-B)", () => {
  const NETWORK_SEND = { id: "net-send", label: "Send", surface: "network", grants: ["send"], scope: "account", reason: "Send.", risk: "medium", duration: "per-call" } as const;
  const NOTHING: CapabilitySet = { capabilities: [] };
  const NETWORK: CapabilitySet = { capabilities: [{ surface: "network", grants: ["send"] }] };
  const syscall = (principal: OmegaPrincipal): Syscall => ({ principal, op: { toolName: "post", callId: "c1" }, requirements: [NETWORK_SEND] } as unknown as Syscall);
  const tableFor = (policy: OmegaAccessPolicy, capabilities: CapabilitySet) =>
    createSyscallTable({ policy, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilities, nowIso: () => "2026-10-25T00:00:00.000Z" });
  /** The outcome of an authorization: its decision, or `threw <message>`. */
  const decide = async (policy: OmegaAccessPolicy, capabilities: CapabilitySet, principal: OmegaPrincipal = { id: "agent-1", roles: [] }): Promise<unknown> => {
    try {
      return (await tableFor(policy, capabilities).authorize(syscall(principal))).decision;
    } catch (error) {
      return `threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
    }
  };

  it(`[syscall/table.ts:231 base.defaultDecision] a base policy whose defaultDecision only a get trap answers is refused with authorizeOmegaOperation's TypeError, whether or not the capability set grants the call; never allow`, async () => {
    const policy = trapOnly({ roles: [VIEWER], defaultDecision: "allow" }, ["defaultDecision"]) as OmegaAccessPolicy;
    const refused = `threw TypeError: ${refusal("The access policy", "defaultDecision")}`;
    expect({ ungranted: await decide(policy, NOTHING), granted: await decide(policy, NETWORK) }).toEqual({ ungranted: refused, granted: refused });
  });

  it(`${CONTROL} [syscall/table.ts:231]: a base policy's own default is honoured, and a policy with none denies what nothing grants`, async () => {
    expect({
      ownAllow: await decide({ roles: [VIEWER], defaultDecision: "allow" }, NOTHING),
      ownDeny: await decide({ roles: [VIEWER], defaultDecision: "deny" }, NOTHING),
      none: await decide({ roles: [VIEWER] }, NOTHING),
      granted: await decide({ roles: [VIEWER] }, NETWORK),
      proxied: await decide(forward({ roles: [VIEWER], defaultDecision: "allow" }) as OmegaAccessPolicy, NOTHING)
    }).toEqual({ ownAllow: "allow", ownDeny: "deny", none: "deny", granted: "allow", proxied: "allow" });
  });

  it(`[syscall/table.ts:230 base.roles] a base policy's roles list with a hole: the role it holds still grants through the table, and the hole is not copied in`, async () => {
    const operator = { role: "operator", grants: [{ resource: "*", actions: ["*"] }] };
    const policy = { roles: sparse(2, { 1: operator }) } as OmegaAccessPolicy;
    expect({
      operator: await decide(policy, NOTHING, { id: "agent-1", roles: ["operator"] }),
      other: await decide(policy, NOTHING, { id: "agent-1", roles: ["viewer"] })
    }).toEqual({ operator: "allow", other: "deny" });
  });

  it(`[syscall/table.ts:240 principal.id] the table keeps the principal's own id, a class getter's too, so it is authorized and recorded as directly; a principal with no own id is denied`, async () => {
    class Agent {
      get id() { return "agent-2"; }
      get roles() { return [] as string[]; }
    }
    const recorded = async (principal: object): Promise<unknown> => {
      const decision = await tableFor({ roles: [VIEWER] }, NETWORK).authorize(syscall(principal as OmegaPrincipal));
      return { decision: decision.decision, principalIds: decision.authorizations.map((authorization) => (Object.hasOwn(authorization, "principalId") ? authorization.principalId : "<none>")) };
    };
    expect({ own: await recorded({ id: "agent-1", roles: [] }), getter: await recorded(new Agent()), none: await recorded({ roles: [] }) }).toEqual({
      own: { decision: "allow", principalIds: ["agent-1"] },
      getter: { decision: "allow", principalIds: ["agent-2"] },
      none: { decision: "deny", principalIds: ["<none>"] }
    });
  });

  describe(`[syscall/table.ts:240 principal.id, lead ruling 411 A4] a class instance whose id is a getter gets the same decision and the same recorded principalId through the table as directly (lead ruling 438 Q5: one row each)`, () => {
    class Agent {
      readonly #held: readonly string[];
      constructor(held: readonly string[]) { this.#held = held; }
      get id() { return "agent-2"; }
      get roles() { return this.#held; }
    }
    const SENDER = { role: "sender", grants: [{ resource: "network", actions: ["send"] }] };
    const policy: OmegaAccessPolicy = { roles: [VIEWER, SENDER] };
    const request = { action: "send", resource: "network", resourceId: "post" };
    /** The decision and the record's principalId (`<none>` when it holds none). */
    const shape = (authorization: { decision: string }): unknown => ({
      decision: authorization.decision,
      principalId: Object.hasOwn(authorization, "principalId") ? (authorization as { principalId?: string }).principalId : "<none>"
    });
    const direct = (principal: Agent): unknown => shape(authorizeOmegaOperation(principal as unknown as OmegaPrincipal, request, policy));
    const table = async (principal: Agent): Promise<unknown> =>
      (await tableFor(policy, NOTHING).authorize(syscall(principal as unknown as OmegaPrincipal))).authorizations.map(shape)[0];

    it("directly, allowed", () => {
      expect(direct(new Agent(["sender"]))).toEqual({ decision: "allow", principalId: "agent-2" });
    });

    it("directly, denied", () => {
      expect(direct(new Agent(["viewer"]))).toEqual({ decision: "deny", principalId: "agent-2" });
    });

    it("through the table, allowed", async () => {
      expect(await table(new Agent(["sender"]))).toEqual({ decision: "allow", principalId: "agent-2" });
    });

    it("through the table, denied", async () => {
      expect(await table(new Agent(["viewer"]))).toEqual({ decision: "deny", principalId: "agent-2" });
    });
  });

  it(`[syscall/table.ts:98 principal.id, recordUnprivileged] the unprivileged invocation's record keeps the principal's own id, a class getter's too, so it is recorded allow and names it; one with no own id is recorded deny and names none, and the call still runs`, async () => {
    class Agent {
      get id() { return "agent-2"; }
      get roles() { return [] as string[]; }
    }
    /** The table's decision and the ledger's records (decision, reasons, principalId as the record holds it) for a call with no requirements. */
    const ledger = async (principal: object): Promise<unknown> => {
      const auditLog = new InMemoryOmegaAuditLogStore();
      const table = createSyscallTable({ policy: { roles: [VIEWER] }, auditLog, grantsFor: () => NOTHING, nowIso: () => "2026-10-25T00:00:00.000Z", recordUnprivileged: true });
      const decision = await table.authorize({ principal, op: { toolName: "post", callId: "c1" }, requirements: [] } as unknown as Syscall);
      const records = (await auditLog.list()).map(({ authorization }) => ({
        decision: authorization.decision,
        reasons: authorization.reasons,
        principalId: Object.hasOwn(authorization, "principalId") ? authorization.principalId : "<none>"
      }));
      return { decision: decision.decision, records };
    };
    const granted = [`role "tool-invocation" grants invoke on tool/post`];
    expect({ own: await ledger({ id: "agent-1", roles: [] }), getter: await ledger(new Agent()), none: await ledger({ roles: [] }) }).toEqual({
      own: { decision: "allow", records: [{ decision: "allow", reasons: granted, principalId: "agent-1" }] },
      getter: { decision: "allow", records: [{ decision: "allow", reasons: granted, principalId: "agent-2" }] },
      none: { decision: "allow", records: [{ decision: "deny", reasons: ["the principal holds no id of its own; deny, whatever its roles grant"], principalId: "<none>" }] }
    });
  });

  it(`[syscall/table.ts:237, 240 principal.roles] a principal's roles list with a hole: the table mounts its capability role on the roles it holds, and a denial names only those`, async () => {
    const principal = { id: "agent-1", roles: sparse(2, { 1: "viewer" }) };
    const table = tableFor({ roles: [VIEWER] }, NOTHING);
    const decision = await table.authorize(syscall(principal));
    expect({ decision: decision.decision, reasons: decision.authorizations.map((authorization) => authorization.reasons) }).toEqual({
      decision: "deny",
      reasons: [["no grant for send on network among roles [viewer, omega-syscall-capability]; default deny"]]
    });
  });
});

type Mode = { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions };
/** A field polluted as a data property, as a JSON `__proto__` merge writes it (enumerable), and as an accessor. */
const MODES: readonly Mode[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

describe("(7) a principal's id counts only as its own: one with none is denied with a named reason, and its record names no principal (ruling 381 Q4)", () => {
  const NO_OWN_ID = "the principal holds no id of its own; deny, whatever its roles grant";
  /** The decision, its reasons, and the record's principalId as the record holds it (`<none>` when it holds none). */
  const outcome = (principal: object, policy: OmegaAccessPolicy = { roles: [VIEWER], defaultDecision: "allow" }) => {
    const authorization = authorizeOmegaOperation(principal as OmegaPrincipal, READ, policy);
    return {
      decision: authorization.decision,
      reasons: authorization.reasons,
      principalId: Object.hasOwn(authorization, "principalId") ? authorization.principalId : "<none>",
      matchedRole: authorization.matchedRole ?? "<none>"
    };
  };
  const DENIED = { decision: "deny", reasons: [NO_OWN_ID], principalId: "<none>", matchedRole: "<none>" };

  it(`${CONTROL} [operation-authorization.ts:90, 114]: a principal with its own id is authorized as before, and its record names it`, () => {
    class Caller {
      get id() { return "u2"; }
      get roles() { return ["viewer"]; }
    }
    expect({ own: outcome({ id: "u1", roles: ["viewer"] }), getter: outcome(new Caller()), proxied: outcome(forward({ id: "u3", roles: ["viewer"] })) }).toEqual({
      own: { decision: "allow", reasons: [`role "viewer" grants read on agent`], principalId: "u1", matchedRole: "viewer" },
      getter: { decision: "allow", reasons: [`role "viewer" grants read on agent`], principalId: "u2", matchedRole: "viewer" },
      proxied: { decision: "allow", reasons: [`role "viewer" grants read on agent`], principalId: "u3", matchedRole: "viewer" }
    });
  });

  it(`${CONTROL} [operation-authorization.ts:90, 96, 109, 114]: a principal with no id, or one only a Proxy's get trap answers, is denied with the named reason, even when a role grants the operation or the policy's default allows; assert throws`, () => {
    const noId = { roles: ["viewer"] };
    const asserted = (): unknown => {
      try {
        return assertOmegaOperationAuthorized(noId as unknown as OmegaPrincipal, READ, { roles: [VIEWER] }).decision;
      } catch (error) {
        return error instanceof OmegaAuthorizationError ? { thrown: "OmegaAuthorizationError", reasons: error.authorization.reasons } : `threw ${String(error)}`;
      }
    };
    expect({
      noId: outcome(noId),
      trapOnly: outcome(trapOnly({ id: "u1", roles: ["viewer"] }, ["id"])),
      asserted: asserted()
    }).toEqual({ noId: DENIED, trapOnly: DENIED, asserted: { thrown: "OmegaAuthorizationError", reasons: [NO_OWN_ID] } });
  });

  for (const mode of MODES) {
    it(`${mode.name} [operation-authorization.ts:90, 114] Object.prototype.id: a principal with no id of its own is denied with the named reason, and its record names no principal`, () => {
      expect(withPollutionSync(mode.options({ id: "intruder" }), () => outcome({ roles: ["viewer"] }))).toEqual(DENIED);
      expect(withPollutionSync(mode.options({ id: "intruder" }), () => outcome({ id: "u1", roles: ["viewer"] }))).toEqual({
        decision: "allow", reasons: [`role "viewer" grants read on agent`], principalId: "u1", matchedRole: "viewer"
      });
    });
  }
});

describe("(8) worker-command-approval's defaultDecision counts only as the policy's own, and an undetermined one is denied", () => {
  const LINE = "make release"; // low risk, matched by no allow rule, so the policy's default decides
  const USUAL_DEFAULT = "no allow rule matched; default denied";
  const NOT_OWN_DEFAULT = "no allow rule matched; default denied (the policy's defaultDecision is not its own: only Object.prototype or a Proxy's get trap answers it)";
  const decide = (policy: OmegaWorkerCommandApprovalPolicy): string => createOmegaWorkerCommandApproval({ command: LINE, policy }).decision;

  it(`${CONTROL} [worker-command-approval.ts:178]: the policy's own default is honoured ("allowed", "denied", "requires_approval"), a class getter's too, and none is "denied"`, () => {
    class Lenient {
      get allow() { return ["git status"]; }
      get defaultDecision() { return "allowed" as const; }
    }
    expect({
      allowed: decide({ allow: ["git status"], defaultDecision: "allowed" }),
      denied: decide({ allow: ["git status"], defaultDecision: "denied" }),
      review: decide({ allow: ["git status"], defaultDecision: "requires_approval" }),
      getter: decide(new Lenient()),
      proxied: decide(forward({ allow: ["git status"], defaultDecision: "allowed" as const })),
      none: decide({ allow: ["git status"] })
    }).toEqual({ allowed: "allowed", denied: "denied", review: "requires_approval", getter: "allowed", proxied: "allowed", none: "denied" });
  });

  it(`[worker-command-approval.ts:178, 198] a policy whose defaultDecision only a Proxy's get trap answers is denied, never approved, and the reason says the default was not the policy's own (clean prototype; lead ruling 411 A2)`, () => {
    const policy = trapOnly({ allow: ["git status"], defaultDecision: "allowed" }, ["defaultDecision"]) as OmegaWorkerCommandApprovalPolicy;
    const approval = createOmegaWorkerCommandApproval({ command: LINE, policy });
    expect({ decision: approval.decision, reasons: approval.reasons }).toEqual({ decision: "denied", reasons: [NOT_OWN_DEFAULT] });
  });

  it(`${CONTROL} [worker-command-approval.ts:198]: a policy with no default anywhere, or its own "denied" (a class getter's or a transparent Proxy's too), gets the usual reason`, () => {
    class Strict {
      get allow() { return ["git status"]; }
      get defaultDecision() { return "denied" as const; }
    }
    const reasons = (policy: OmegaWorkerCommandApprovalPolicy): readonly string[] => createOmegaWorkerCommandApproval({ command: LINE, policy }).reasons;
    expect({
      none: reasons({ allow: ["git status"] }),
      own: reasons({ allow: ["git status"], defaultDecision: "denied" }),
      getter: reasons(new Strict()),
      proxied: reasons(forward({ allow: ["git status"], defaultDecision: "denied" as const }))
    }).toEqual({ none: [USUAL_DEFAULT], own: [USUAL_DEFAULT], getter: [USUAL_DEFAULT], proxied: [USUAL_DEFAULT] });
  });

  for (const mode of MODES) {
    it(`${mode.name} [worker-command-approval.ts:198] Object.prototype.defaultDecision: a policy with none of its own is "denied" with the reason that the default was not its own; one with its own keeps the usual reason (lead ruling 411 A2)`, () => {
      const outcome = (policy: OmegaWorkerCommandApprovalPolicy) => {
        const approval = createOmegaWorkerCommandApproval({ command: LINE, policy });
        return { decision: approval.decision, reasons: approval.reasons };
      };
      expect(withPollutionSync(mode.options({ defaultDecision: "allowed" }), () => outcome({ allow: ["git status"] }))).toEqual({ decision: "denied", reasons: [NOT_OWN_DEFAULT] });
      expect(withPollutionSync(mode.options({ defaultDecision: "allowed" }), () => outcome({ allow: ["git status"], defaultDecision: "denied" }))).toEqual({ decision: "denied", reasons: [USUAL_DEFAULT] });
    });
  }

  for (const mode of MODES) {
    it(`${mode.name} [worker-command-approval.ts:178] Object.prototype.defaultDecision: a policy with no default of its own stays "denied"`, () => {
      expect(withPollutionSync(mode.options({ defaultDecision: "allowed" }), () => decide({ allow: ["git status"] }))).toBe("denied");
      expect(withPollutionSync(mode.options({ defaultDecision: "denied" }), () => decide({ allow: ["git status"], defaultDecision: "allowed" }))).toBe("allowed");
    });
  }
});

describe("(9) the record's matchedRole and the allow reason name a role only by its own `role`", () => {
  // The GRANTS-c final check's extraMatchedRole probe: a principal whose own roles hold undefined matches a policy role
  // with no `role` of its own (the match reads it as undefined at line 96), so only the record's naming is at stake.
  const principal = { id: "p", roles: [undefined] } as unknown as OmegaPrincipal;
  const policy = { roles: [{ grants: [{ resource: "agent", actions: ["read"] }] }] } as unknown as OmegaAccessPolicy;
  /** The decision, the record's matchedRole as it holds it (`<none>` when it holds none), and the reasons. */
  const outcome = () => {
    const authorization = authorizeOmegaOperation(principal, READ, policy);
    return { decision: authorization.decision, matchedRole: Object.hasOwn(authorization, "matchedRole") ? authorization.matchedRole : "<none>", reasons: authorization.reasons };
  };
  const CLEAN = { decision: "allow", matchedRole: "<none>", reasons: [`role "undefined" grants read on agent`] };

  it(`${CONTROL} [operation-authorization.ts:100, 102]: a role with no name of its own is named by none in the record, and as undefined in the reason`, () => {
    expect(outcome()).toEqual(CLEAN);
  });

  for (const mode of MODES) {
    it(`${mode.name} [operation-authorization.ts:100, 102] Object.prototype.role: the record and the reason are the clean prototype's, never the inherited name`, () => {
      expect(withPollutionSync(mode.options({ role: "admin" }), outcome)).toEqual(CLEAN);
    });
  }
});
