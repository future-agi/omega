/**
 * `omega-society-capability-plane/v0` — Society-scoped shared capability plane.
 *
 * Implements the "Shared capability plane" design from
 * docs/programs/omega-deep-embodiment/02-recursive-society-and-shared-capability.md.
 *
 * ## What this module does
 *
 * Binds ONE AgentSociety to a SkillLibrary and shares tested, callable tools between its members.
 * Every operation runs through a member handle, `plane.forMember(agentId)`: the host that holds the
 * plane binds the identity once, and the plane refuses an identity it did not issue. The lifecycle:
 *
 *   REGISTER — `member.registerPrivate(input, record, { code, tests })` stores the tool privately for
 *             that member, with its code, its tests and their digest (`societyCapabilityDigest`).
 *
 *   PUBLISH  — `member.propose(libraryKey)` is the author's explicit publish. It needs the
 *             'capability:publish' authority, the author's own entry, 1 to 8 tests, and a `runner`
 *             on the plane: the plane runs the tests, and publishes only when every one passes.
 *
 *   ADOPT    — `member.adopt(societyLibraryKey)` returns the entry, the code, the test report's digest,
 *             the paired OmegaToolSkillRecord (re-primed toward (1,1)), and a callable ToolDefinition
 *             that runs the same code through the same runner; each call needs approval.
 *
 * With a `sharedMemoryPlane`, a publish and an adoption each write a society-scope record
 * (`society-capability-published`, `society-capability-adoption`).
 *
 * ## Governance invariants (fail-closed)
 *
 * - Nothing is published without the author's explicit `propose()` and passing tests.
 * - Only issued handles act: a context object naming an agent is refused (`identity_not_issued`).
 * - Only current members act: `forMember` throws for a non-member, and a handle whose member has
 *   left the society is refused (`not_member`).
 * - `propose()` without 'capability:publish', or by anyone but the author, is denied.
 * - `adopt()` of a non-existent, private-only or other society's entry is denied.
 *
 * ## Determinism
 *
 * The clock, id generator and signer are injected. The plane itself does no I/O beyond the injected
 * runner and shared memory plane.
 *
 * ## Default-OFF
 *
 * Nothing in the framework constructs this automatically. Opt in via
 * `createSocietyCapabilityPlane()`, or `runSociety({ capabilityPlane: { enabled: true } })`.
 *
 * Protocol constant: `OMEGA_SOCIETY_CAPABILITY_PLANE_PROTOCOL`.
 */

import { SkillLibrary } from "./skill-library.js";
import type { SkillLibraryEntry, SkillLibraryAppendInput } from "./skill-library.js";
import type { OmegaToolSkillRecord, ToolSkillHint } from "./tool-skill.js";
import type { AgentSociety, AgentSocietyMember } from "./agent-communication.js";
import type { SharedMemoryPlane } from "./shared-memory-plane.js";
import type { JsonObject, ToolDefinition } from "./types.js";
import {
  runSocietyCapabilityTests,
  societyCapabilityDigest,
  societyCapabilityTool,
  type SocietyCapabilityCode,
  type SocietyCapabilityImplementation,
  type SocietyCapabilityRunner,
  type SocietyCapabilityTestReport
} from "./society-capability-code.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SOCIETY_CAPABILITY_PLANE_PROTOCOL =
  "omega-society-capability-plane/v0" as const;

// ---------------------------------------------------------------------------
// Permission constant
// ---------------------------------------------------------------------------

/** The authority string required to publish a capability to society scope. */
export const CAPABILITY_PUBLISH_AUTHORITY = "capability:publish" as const;

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** Why the plane refused a call made with a handle it did not issue, or by an agent no longer a member. */
export type SocietyCapabilityIdentityRefusal = "identity_not_issued" | "not_member";

/** Result of a `registerPrivate` call. */
export type RegisterPrivateResult =
  | { readonly ok: true; readonly libraryKey: string; readonly digest?: string }
  | { readonly ok: false; readonly reason: "duplicate_key" | "append_failed" | SocietyCapabilityIdentityRefusal };

/** Result of a `propose` call. */
export type ProposeResult =
  | {
      readonly ok: true;
      readonly societyLibraryKey: string;
      readonly originalLibraryKey: string;
      /** The digest of the published code and tests. */
      readonly digest: string;
      /** The author's tests, as they ran before the publish. */
      readonly tests: SocietyCapabilityTestReport;
      /** The shared memory record of the publish, when the plane has a `sharedMemoryPlane`. */
      readonly memoryRecordId?: string;
      /** Why that record could not be written; the publish stands. */
      readonly memoryWriteError?: unknown;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "permission_denied"
        | "entry_not_found"
        | "already_society_scope"
        | "not_author"
        | "append_failed"
        | "no_tests"
        | "no_runner"
        | "tests_failed"
        | "aborted"
        | SocietyCapabilityIdentityRefusal;
      readonly blockedReason?: string;
      /** The test report, when the tests ran and failed, or were stopped (`aborted`). */
      readonly tests?: SocietyCapabilityTestReport;
    };

/** A published capability as an adopter receives it. */
export interface AdoptedSocietyCapability extends SocietyCapabilityCode {
  readonly authorAgentId: string;
  readonly societyLibraryKey: string;
  readonly digest: string;
}

/** Result of an `adopt` call. */
export type AdoptResult =
  | {
      readonly ok: true;
      readonly entry: SkillLibraryEntry;
      /** The paired OmegaToolSkillRecord with re-primed Beta posteriors (re-prior toward (1,1)). */
      readonly toolSkillRecord: OmegaToolSkillRecord;
      /** The code, tests and digest that were published. */
      readonly capability: AdoptedSocietyCapability;
      /** The callable tool: it runs the published code through the plane's runner; each call needs approval. */
      readonly tool: ToolDefinition;
      /** The shared memory record of the adoption, when the plane has a `sharedMemoryPlane`. */
      readonly memoryRecordId?: string;
      /** Why that record could not be written; the adoption stands. */
      readonly memoryWriteError?: unknown;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "entry_not_found"
        | "not_society_scope"
        | "society_mismatch"
        | "permission_denied"
        | SocietyCapabilityIdentityRefusal;
      readonly blockedReason?: string;
    };

// ---------------------------------------------------------------------------
// Plane state (internal)
// ---------------------------------------------------------------------------

/** Internal record pairing a library key with its tool-skill record, code and tests. */
interface CapabilityRecord {
  readonly libraryKey: string;
  /** The private library key this was promoted from (for provenance). */
  readonly sourcePrivateKey?: string;
  /** The authorAgentId from the original forged entry. */
  readonly authorAgentId: string;
  /** The OmegaToolSkillRecord paired with this entry. */
  toolSkillRecord: OmegaToolSkillRecord;
  /** The code, tests and schema, when the author registered them. */
  readonly capability?: SocietyCapabilityCode;
  /** `societyCapabilityDigest(capability)`. */
  readonly digest?: string;
}

// ---------------------------------------------------------------------------
// Member handles
// ---------------------------------------------------------------------------

/**
 * A member's handle on the plane, from `plane.forMember(agentId)`. Every call acts as that member; the
 * plane refuses an identity it did not issue.
 */
export interface SocietyCapabilityMember {
  /** The member this handle acts as. */
  readonly agentId: string;
  /** The plane's society. */
  readonly societyId: string;
  /** Store a tool privately for this member, with its code and tests. */
  registerPrivate(
    input: SkillLibraryAppendInput,
    toolSkillRecord: OmegaToolSkillRecord,
    implementation?: SocietyCapabilityImplementation
  ): Promise<RegisterPrivateResult>;
  /**
   * This member's explicit publish of its own private tool, after its tests pass. `options.signal` stops
   * the tests; the publish is then refused (`aborted`).
   */
  propose(privateLibraryKey: string, options?: SocietyCapabilityProposeOptions): Promise<ProposeResult>;
  /** Take up a published tool as a callable ToolDefinition. */
  adopt(societyLibraryKey: string): Promise<AdoptResult>;
  /** This member's private entries and the society's published ones, ranked against `queryText`. */
  retrieve(queryText: string, k?: number): Promise<import("./skill-library.js").SkillLibraryRetrievalResult[]>;
}

/** Options of a `propose` call. */
export interface SocietyCapabilityProposeOptions {
  /** Stops the author's tests when it fires (the running test fails, the rest do not run); the publish is refused with `aborted`. */
  readonly signal?: AbortSignal;
}

/**
 * Kept for type compatibility: the plane no longer accepts a context object as an identity. Pass the
 * handle from `plane.forMember(agentId)`.
 *
 * @deprecated Use {@link SocietyCapabilityMember}.
 */
export interface CapabilityAgentContext {
  /** The calling agent's id. */
  readonly agentId: string;
  /** The calling agent's societyId. */
  readonly societyId?: string;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SocietyCapabilityPlaneOptions {
  /** The society this plane is bound to. */
  readonly society: AgentSociety;
  /**
   * The LayeredMemoryPolicy-compatible scope descriptor for the plane.
   * Used to fence cross-society access. Must carry societyId === society.id.
   */
  readonly policy: { readonly societyId: string };
  /**
   * The SkillLibrary instance (append-only). The plane appends society-scoped entries
   * into this shared library. Callers may use a single library for all scopes.
   */
  readonly skillLibrary: SkillLibrary;
  /**
   * Runs a capability's code: the author's tests before a publish, and an adopter's tool calls. Without
   * it nothing can be published (`no_runner`). `createSandboxCapabilityRunner(sandbox)` runs the code as
   * a `node` subprocess in a sandbox.
   */
  readonly runner?: SocietyCapabilityRunner;
  /**
   * When set, each publish and each adoption writes a society-scope record through the member's own
   * handle (`planeFor(agentId).remember(..., "society")`), with metadata `type`
   * `society-capability-published` or `society-capability-adoption`.
   */
  readonly sharedMemoryPlane?: SharedMemoryPlane;
  /**
   * Injected logical clock. Returns a monotonically increasing integer.
   * Default: a counter starting at 0 (deterministic for tests when injected).
   */
  readonly clock?: () => number;
  /**
   * Injected id generator. Returns a unique string for each call.
   * Default: sequential counter with a prefix.
   */
  readonly idGen?: (prefix: string) => string;
  /**
   * Optional signer: given a library key, returns an opaque signature string.
   * Used to carry provenance signatures on published entries.
   */
  readonly signer?: (libraryKey: string) => string;
}

// ---------------------------------------------------------------------------
// SocietyCapabilityPlane
// ---------------------------------------------------------------------------

/**
 * The society-scoped shared capability plane.
 *
 * Binds to ONE AgentSociety and ONE SkillLibrary. The host hands each member its handle,
 * `forMember(agentId)`, and members act only through it:
 *   - `registerPrivate(...)` — record a tool, its code and tests as private capability.
 *   - `propose(libraryKey)` — the author's explicit publish, after its tests pass
 *     (gated by 'capability:publish').
 *   - `adopt(libraryKey)` — take up a published tool as a callable, approval-gated ToolDefinition.
 */
export class SocietyCapabilityPlane {
  readonly protocol = OMEGA_SOCIETY_CAPABILITY_PLANE_PROTOCOL;

  private readonly society: AgentSociety;
  private readonly policy: { readonly societyId: string };
  private readonly skillLibrary: SkillLibrary;
  private readonly runner: SocietyCapabilityRunner | undefined;
  private readonly sharedMemoryPlane: SharedMemoryPlane | undefined;
  private readonly clockFn: () => number;
  private readonly idGenFn: (prefix: string) => string;
  private readonly signer: ((libraryKey: string) => string) | undefined;

  /**
   * Private capability map: agentId → Map<libraryKey, CapabilityRecord>
   * Each member's private entries are structurally invisible to peers.
   */
  private readonly privateCapabilities = new Map<string, Map<string, CapabilityRecord>>();

  /**
   * Society-scope capability map: libraryKey → CapabilityRecord
   * Only entries explicitly published via propose() live here.
   */
  private readonly societyCapabilities = new Map<string, CapabilityRecord>();

  /** The handles this plane issued, by member; a call with any other object is refused. */
  private readonly issued = new Map<string, SocietyCapabilityMember>();
  private readonly issuedHandles = new WeakSet<object>();

  /** Internal counter for deterministic id generation when no idGen is injected. */
  private idCounter = 0;

  /** Internal counter for deterministic clock when no clock is injected. */
  private clockCounter = 0;

  constructor(options: SocietyCapabilityPlaneOptions) {
    // Enforce invariant: policy.societyId MUST match society.id (mirrors shared-memory-plane.ts:316).
    if (options.policy.societyId !== options.society.id) {
      throw new Error(
        `SocietyCapabilityPlane: policy.societyId "${options.policy.societyId}" ` +
          `does not match society.id "${options.society.id}". ` +
          `Cross-society isolation requires an exact match.`
      );
    }

    this.society = options.society;
    this.policy = options.policy;
    this.skillLibrary = options.skillLibrary;
    this.runner = options.runner;
    this.sharedMemoryPlane = options.sharedMemoryPlane;
    this.signer = options.signer;

    this.clockFn = options.clock ?? (() => ++this.clockCounter);
    this.idGenFn =
      options.idGen ?? ((prefix: string) => `${prefix}_${++this.idCounter}`);
  }

  // ---------------------------------------------------------------------------
  // forMember — the only way to act on the plane
  // ---------------------------------------------------------------------------

  /**
   * The handle every call of `agentId` goes through. The host binds the identity here, once.
   *
   * @throws Error - When `agentId` is not a member of the plane's society.
   */
  forMember(agentId: string): SocietyCapabilityMember {
    if (this.findMember(agentId) === undefined) {
      throw new Error(
        `SocietyCapabilityPlane: "${agentId}" is not a member of society "${this.society.id}".`
      );
    }
    const existing = this.issued.get(agentId);
    if (existing !== undefined) {
      return existing;
    }
    const handle: SocietyCapabilityMember = Object.freeze({
      agentId,
      societyId: this.society.id,
      registerPrivate: (input: SkillLibraryAppendInput, record: OmegaToolSkillRecord, implementation?: SocietyCapabilityImplementation) =>
        this.registerPrivate(input, record, handle, implementation),
      propose: (privateLibraryKey: string, options?: SocietyCapabilityProposeOptions) => this.propose(privateLibraryKey, handle, options),
      adopt: (societyLibraryKey: string) => this.adopt(societyLibraryKey, handle),
      retrieve: (queryText: string, k?: number) => this.retrieveForMember(queryText, handle, k),
    });
    this.issued.set(agentId, handle);
    this.issuedHandles.add(handle);
    return handle;
  }

  // ---------------------------------------------------------------------------
  // registerPrivate — record a tool, its code and tests as private capability
  // ---------------------------------------------------------------------------

  /**
   * Register a tool entry, its paired OmegaToolSkillRecord and (to be publishable) its code and tests as
   * PRIVATE capability of `member`. The entry is appended with scope:'private' and the member as author.
   *
   * PRIVATE — never visible to other agents until the author calls propose().
   *
   * @param input - The append input (scope and author are set by the plane).
   * @param toolSkillRecord - The paired mastery record.
   * @param member - The author's handle, from `forMember`.
   * @param implementation - The code and tests; without them the entry can never be published.
   */
  async registerPrivate(
    input: SkillLibraryAppendInput,
    toolSkillRecord: OmegaToolSkillRecord,
    member: SocietyCapabilityMember,
    implementation?: SocietyCapabilityImplementation
  ): Promise<RegisterPrivateResult> {
    const refusal = this.identityRefusal(member);
    if (refusal !== undefined) {
      return { ok: false, reason: refusal };
    }
    const agentId = member.agentId;
    const appendInput: SkillLibraryAppendInput = {
      ...input,
      scope: "private",
      authorAgentId: agentId
    };

    const result = await this.skillLibrary.append(appendInput);
    if (!result.ok) {
      return { ok: false, reason: "duplicate_key" };
    }

    const capability: SocietyCapabilityCode | undefined = implementation === undefined ? undefined : {
      toolName: input.toolName,
      description: input.description,
      inputSchema: input.inputSchema,
      code: implementation.code,
      tests: implementation.tests.map((test) => ({ ...test })),
    };
    const digest = capability !== undefined ? societyCapabilityDigest(capability) : undefined;

    // Register in the agent's private map.
    let agentMap = this.privateCapabilities.get(agentId);
    if (agentMap === undefined) {
      agentMap = new Map<string, CapabilityRecord>();
      this.privateCapabilities.set(agentId, agentMap);
    }

    agentMap.set(result.entry.libraryKey, {
      libraryKey: result.entry.libraryKey,
      authorAgentId: agentId,
      toolSkillRecord,
      ...(capability !== undefined && digest !== undefined ? { capability, digest } : {})
    });

    return { ok: true, libraryKey: result.entry.libraryKey, ...(digest !== undefined ? { digest } : {}) };
  }

  // ---------------------------------------------------------------------------
  // propose — the author's explicit publish, after its tests pass
  // ---------------------------------------------------------------------------

  /**
   * Publish the member's own private capability to the society.
   *
   * GATED, in order: an issued handle of a current member; 'capability:publish' in the member's
   * authority; the member's own private entry (author); code with 1 to 8 tests; a `runner`; and every
   * test passing. Then the entry is re-appended with scope:'society' and societyId, the original private
   * entry is untouched, and with a `sharedMemoryPlane` a `society-capability-published` record is written.
   * When `options.signal` fires during the tests, they stop and the publish is refused (`aborted`).
   *
   * @param privateLibraryKey - The libraryKey of the private entry to publish.
   * @param member - The author's handle, from `forMember`.
   * @param options - `signal` stops the tests.
   */
  async propose(
    privateLibraryKey: string,
    member: SocietyCapabilityMember,
    options: SocietyCapabilityProposeOptions = {}
  ): Promise<ProposeResult> {
    const refusal = this.identityRefusal(member);
    if (refusal !== undefined) {
      return { ok: false, reason: refusal };
    }
    const agentId = member.agentId;
    // Permission check — fail-closed.
    if (!this.hasPublishPermission(this.findMember(agentId))) {
      return {
        ok: false,
        reason: "permission_denied",
        blockedReason: `Agent "${agentId}" does not hold '${CAPABILITY_PUBLISH_AUTHORITY}' authority.`
      };
    }

    // Look up the private entry for this agent.
    const capRecord = this.privateCapabilities.get(agentId)?.get(privateLibraryKey);
    if (capRecord === undefined) {
      if (this.societyCapabilities.has(privateLibraryKey)) {
        return { ok: false, reason: "already_society_scope" };
      }
      return { ok: false, reason: "entry_not_found" };
    }

    // Retrieve the original library entry and verify authorship.
    const originalEntry = this.skillLibrary.get(privateLibraryKey);
    if (originalEntry === undefined) {
      return { ok: false, reason: "entry_not_found" };
    }
    if (originalEntry.authorAgentId !== agentId) {
      return {
        ok: false,
        reason: "not_author",
        blockedReason: `Agent "${agentId}" is not the author of "${privateLibraryKey}".`
      };
    }

    // Tested code only.
    const capability = capRecord.capability;
    if (capability === undefined || capRecord.digest === undefined || capability.tests.length === 0) {
      return { ok: false, reason: "no_tests", blockedReason: `"${privateLibraryKey}" has no code with tests to run.` };
    }
    if (this.runner === undefined) {
      return { ok: false, reason: "no_runner", blockedReason: "The plane has no runner to run the tests." };
    }
    const tests = await runSocietyCapabilityTests(capability, this.runner, options.signal !== undefined ? { signal: options.signal } : {});
    if (tests.aborted === true) {
      return {
        ok: false,
        reason: "aborted",
        blockedReason: `The tests of "${privateLibraryKey}" did not finish (${tests.results[tests.results.length - 1]?.error ?? "aborted"}).`,
        tests
      };
    }
    if (!tests.passed) {
      return {
        ok: false,
        reason: "tests_failed",
        blockedReason: tests.results.length === 0
          ? `"${privateLibraryKey}" needs 1 to 8 tests; it has ${capability.tests.length}.`
          : `Failed: ${tests.results.filter((result) => !result.passed).map((result) => `${result.name} (${result.error ?? "failed"})`).join("; ")}.`,
        tests
      };
    }

    // Mint the society-scoped library key (versioned, deterministic).
    const societyKey = `${privateLibraryKey}:society:${this.idGenFn("pub")}`;
    const clockRef = String(this.clockFn());
    const sig = this.signer !== undefined ? this.signer(societyKey) : undefined;

    const societyInput: SkillLibraryAppendInput = {
      libraryKey: societyKey,
      toolName: originalEntry.toolName,
      description: originalEntry.description,
      implementationRef: originalEntry.implementationRef,
      inputSchema: originalEntry.inputSchema,
      createdAtRef: clockRef,
      scope: "society",
      authorAgentId: agentId,
      societyId: this.society.id,
      lineageParentKey: privateLibraryKey,
      ...(sig !== undefined ? { signature: sig } : {}),
      ...(originalEntry.signature !== undefined && sig === undefined
        ? { signature: originalEntry.signature }
        : {})
    };

    const appendResult = await this.skillLibrary.append(societyInput);
    if (!appendResult.ok) {
      return { ok: false, reason: "append_failed" };
    }

    this.societyCapabilities.set(societyKey, {
      libraryKey: societyKey,
      sourcePrivateKey: privateLibraryKey,
      authorAgentId: agentId,
      toolSkillRecord: capRecord.toolSkillRecord,
      capability,
      digest: capRecord.digest
    });

    const memory = await this.remember(agentId, `${agentId} published the tool ${capability.toolName} (${capRecord.digest})`, {
      type: "society-capability-published",
      societyId: this.society.id,
      authorAgentId: agentId,
      toolName: capability.toolName,
      societyLibraryKey: societyKey,
      digest: capRecord.digest,
      testsPassed: tests.results.length
    }, [capability.toolName]);

    return {
      ok: true,
      societyLibraryKey: societyKey,
      originalLibraryKey: privateLibraryKey,
      digest: capRecord.digest,
      tests,
      ...memory
    };
  }

  // ---------------------------------------------------------------------------
  // adopt — take up a published tool as a callable ToolDefinition
  // ---------------------------------------------------------------------------

  /**
   * Adopt a published capability.
   *
   * Returns the SkillLibraryEntry, the code and digest, the paired OmegaToolSkillRecord with Beta
   * posteriors re-primed toward (1,1), and a callable ToolDefinition. The tool runs the published code
   * through the plane's runner, and every call needs approval. With a `sharedMemoryPlane` a
   * `society-capability-adoption` record is written.
   *
   * FAIL-CLOSED: an identity the plane did not issue, an agent that is no longer a member, a key that is
   * not society-scoped, and an entry of another society are refused.
   *
   * @param societyLibraryKey - The society-scoped libraryKey returned by propose().
   * @param member - The adopter's handle, from `forMember`.
   */
  async adopt(societyLibraryKey: string, member: SocietyCapabilityMember): Promise<AdoptResult> {
    const refusal = this.identityRefusal(member);
    if (refusal !== undefined) {
      return { ok: false, reason: refusal };
    }
    const agentId = member.agentId;

    // Look up the society-scoped record.
    const capRecord = this.societyCapabilities.get(societyLibraryKey);
    if (capRecord === undefined) {
      return { ok: false, reason: "entry_not_found" };
    }

    // Retrieve the entry from the library.
    const entry = this.skillLibrary.get(societyLibraryKey);
    if (entry === undefined) {
      return { ok: false, reason: "entry_not_found" };
    }

    // Confirm the entry really is society-scoped for this society.
    if (entry.scope !== "society" && entry.scope !== "shared") {
      return { ok: false, reason: "not_society_scope" };
    }
    if (ownField(entry, "societyId") !== undefined && ownField(entry, "societyId") !== this.society.id) { // own ids only (P-POLL, B2 verify repair H3)
      return {
        ok: false,
        reason: "society_mismatch",
        blockedReason:
          `Entry "${societyLibraryKey}" belongs to society "${ownField(entry, "societyId")}" ` +
          `but this plane is bound to society "${this.society.id}".`
      };
    }
    if (capRecord.capability === undefined || capRecord.digest === undefined || this.runner === undefined) {
      return { ok: false, reason: "entry_not_found" };
    }

    const capability: AdoptedSocietyCapability = {
      ...capRecord.capability,
      authorAgentId: capRecord.authorAgentId,
      societyLibraryKey,
      digest: capRecord.digest
    };
    // Re-prior: the adopter inherits the STRUCTURE (hints/recipes) but recalibrates confidence.
    const reprimedRecord = reprioritizeSkillRecord(capRecord.toolSkillRecord);
    const memory = await this.remember(agentId, `${agentId} adopted the tool ${capability.toolName} from ${capability.authorAgentId} (${capability.digest})`, {
      type: "society-capability-adoption",
      societyId: this.society.id,
      sourceAgentId: capability.authorAgentId,
      adopterAgentId: agentId,
      toolName: capability.toolName,
      societyLibraryKey,
      digest: capability.digest
    }, [capability.toolName]);

    return {
      ok: true,
      entry,
      toolSkillRecord: reprimedRecord,
      capability,
      tool: societyCapabilityTool(capability, this.runner),
      ...memory
    };
  }

  // ---------------------------------------------------------------------------
  // retrieveForMember — the entries visible to a member
  // ---------------------------------------------------------------------------

  /**
   * Retrieve the top-K entries visible to a member: their own private entries
   * PLUS all society-scoped entries for this society.
   *
   * Uses the SkillLibrary's retrieveTopK with a visibility predicate implementing
   * the scope cascade: private(self) ∪ society(my society). An identity the plane
   * did not issue, or a former member, gets no entries.
   */
  async retrieveForMember(
    queryText: string,
    member: SocietyCapabilityMember,
    k = 5
  ): Promise<import("./skill-library.js").SkillLibraryRetrievalResult[]> {
    if (this.identityRefusal(member) !== undefined) {
      return [];
    }
    const agentId = member.agentId;
    const societyId = this.society.id;

    const visibility = (entry: SkillLibraryEntry): boolean => {
      if (entry.scope === "private" && entry.authorAgentId === agentId) {
        return true;
      }
      return (entry.scope === "society" || entry.scope === "shared") && ownField(entry, "societyId") === societyId;
    };

    return this.skillLibrary.retrieveTopK(queryText, k, visibility);
  }

  /** Why a call with `member` is refused: a handle this plane did not issue, or a former member. */
  private identityRefusal(member: unknown): SocietyCapabilityIdentityRefusal | undefined {
    if (typeof member !== "object" || member === null || !this.issuedHandles.has(member)) {
      return "identity_not_issued";
    }
    return this.findMember((member as SocietyCapabilityMember).agentId) === undefined ? "not_member" : undefined;
  }

  /** Writes one society-scope provenance record through the member's own shared-memory handle. */
  private async remember(
    agentId: string,
    content: string,
    metadata: JsonObject,
    tags: readonly string[]
  ): Promise<{ readonly memoryRecordId?: string; readonly memoryWriteError?: unknown }> {
    if (this.sharedMemoryPlane === undefined) {
      return {};
    }
    try {
      const receipt = await this.sharedMemoryPlane.planeFor(agentId).remember({
        content,
        tags: ["society-capability", ...tags],
        metadata
      }, "society");
      return { memoryRecordId: receipt.id };
    } catch (error) {
      return { memoryWriteError: error };
    }
  }

  // ---------------------------------------------------------------------------
  // capabilityConcentration — anti-monoculture metric (read-only, deterministic)
  // ---------------------------------------------------------------------------

  /**
   * Returns the fraction of society members that have adopted a given skill key.
   * A value approaching 1.0 signals potential monoculture; operators can throttle
   * on this metric to preserve specialization diversity.
   *
   * This is a READ-ONLY signal — it does not mutate any state.
   *
   * @param societyLibraryKey - The society-scoped libraryKey to measure.
   * @param adoptedBy - The set of agentIds that have adopted this key.
   */
  capabilityConcentration(
    societyLibraryKey: string,
    adoptedBy: ReadonlySet<string>
  ): number {
    const memberCount = this.society.members.length;
    if (memberCount === 0) {
      return 0;
    }
    // Count how many society members are in the adopter set.
    let count = 0;
    for (const member of this.society.members) {
      const memberId = ownField(member.endpoint, "agentId") ?? member.endpoint.id;
      if (adoptedBy.has(memberId)) {
        count += 1;
      }
    }
    return count / memberCount;
  }

  // ---------------------------------------------------------------------------
  // Accessors for tests and diagnostics
  // ---------------------------------------------------------------------------

  /** The society this plane is bound to. */
  get boundSociety(): AgentSociety {
    return this.society;
  }

  /** Number of society-scoped (published) capabilities. */
  get societyCapabilityCount(): number {
    return this.societyCapabilities.size;
  }

  /** Keys of all society-scoped capabilities. */
  get societyCapabilityKeys(): readonly string[] {
    return [...this.societyCapabilities.keys()];
  }

  /** Check whether a given libraryKey is in the society-scope map. */
  hasSocietyCapability(libraryKey: string): boolean {
    return this.societyCapabilities.has(libraryKey);
  }

  /** Get the private capabilities for a specific agent (diagnostics + tests). */
  getPrivateCapabilities(agentId: string): ReadonlyMap<string, CapabilityRecord> {
    return this.privateCapabilities.get(agentId) ?? new Map();
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Find the AgentSocietyMember record for a given agentId. */
  private findMember(agentId: string): AgentSocietyMember | undefined {
    return this.society.members.find(
      (m) => ownField(m.endpoint, "agentId") === agentId || m.endpoint.id === agentId // a member's own agentId only: an inherited one is no member's
    );
  }

  /** Check whether a member holds the 'capability:publish' authority. Fail-closed. */
  private hasPublishPermission(member: AgentSocietyMember | undefined): boolean {
    if (member === undefined) {
      return false;
    }
    const authority = member.authority;
    if (authority === undefined) {
      return false;
    }
    return authority.includes(CAPABILITY_PUBLISH_AUTHORITY);
  }
}

// ---------------------------------------------------------------------------
// Re-prior helper — collapse Beta posteriors toward (1,1) for an adopter
// ---------------------------------------------------------------------------

/**
 * Re-prior an OmegaToolSkillRecord by collapsing all hint and recipe Beta posteriors
 * toward (1,1) (the uniform prior). The STRUCTURE (hints/recipes/argPriors) is
 * preserved so the adopter inherits HOW-TO-USE mastery; the CONFIDENCE is reset
 * so the adopter's own reinforce() — not the author's environment — drives it.
 *
 * Research grounding: "trust-but-recalibrate" — adopting another agent's knowledge
 * should not inflate false confidence in a different context (Memp / transfer learning).
 *
 * PURE + DETERMINISTIC: produces a new record; original is untouched.
 */
export function reprioritizeSkillRecord(record: OmegaToolSkillRecord): OmegaToolSkillRecord {
  const reprimedHints: OmegaToolSkillRecord["hints"] = record.hints.map((hint) => ({
    ...hint,
    confidence: { alpha: 1, beta: 1 },
    retrievedCount: 0,
    utility: 0
  })) as ToolSkillHint[];

  const reprimedRecipes: OmegaToolSkillRecord["recipes"] = record.recipes.map((recipe) => ({
    ...recipe,
    confidence: { alpha: 1, beta: 1 }
  }));

  return {
    ...record,
    hints: reprimedHints,
    recipes: reprimedRecipes,
    // Version is bumped to signal this is a re-primed derivative.
    version: record.version + 1
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Factory following the house `create*` style.
 * Validates that policy.societyId === society.id before construction.
 */
export function createSocietyCapabilityPlane(
  options: SocietyCapabilityPlaneOptions
): SocietyCapabilityPlane {
  return new SocietyCapabilityPlane(options);
}
import { ownField } from "./own-fields.js";
