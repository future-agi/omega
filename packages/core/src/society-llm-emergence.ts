/**
 * `omega-society-llm-emergence/v0` — the LLM-bidding seam for emergent society formation.
 *
 * Problem (from the competitive analysis): society formation and orchestration are
 * config-driven — roles, members, and assignments are appointed by static policy, with
 * ZERO LLM involvement. There is no point at which a model actually reasons about which
 * candidate belongs in which role. That is appointment, not emergence.
 *
 * This module supplies the missing seam: given a goal and a pool of candidate members,
 * each candidate is asked an INJECTED model to score its own fit for each role
 * (model-driven role-bidding / negotiation). Those model-produced bids are then handed
 * to the already-built role-market in `society-emergence.ts` (`formSociety`), which owns
 * ALL ranking and assignment. We do NOT reimplement the market — we only produce the
 * bids the market consumes.
 *
 * Composition:
 * - The caller injects a `RoleBiddingModel` — a deterministic function that, per
 *   (goal, role, candidate), returns a `{ fitScore, rationale }` bid, OR abstains
 *   (returns `null`/`undefined`), OR throws. This is the seam a real `ModelProvider`
 *   plugs into; in tests it is a deterministic fake (no spend).
 * - We adapt that `RoleBiddingModel` into the `ModelProvider` shape that `formSociety`
 *   already calls (`generate` → JSON `{ fitScore, rationale }`), so the existing market's
 *   parsing, ranking, tie-breaking, and fail-closed rules apply unchanged.
 * - `formSociety` performs the assignment: the highest model-scored candidate wins each
 *   role; a candidate the model scores HIGH beats a low-scored one.
 *
 * Fail-closed:
 * - A model that abstains (returns null) or throws for a candidate ⇒ that bid is marked
 *   failed (`providerOk:false`), exactly as `formSociety` already treats a provider error.
 *   If every candidate's bid for a REQUIRED role fails, the market returns `status:"blocked"`
 *   with no fabricated assignment.
 * - Determinism: the same deterministic `RoleBiddingModel` + same input ⇒ the same society
 *   (we pass through `planId`/`createdAt` overrides so the whole plan is reproducible).
 *
 * Honest residual: this proves the LLM-bidding SEAM and the assignment LOGIC
 * deterministically with a fake model. Real emergent QUALITY — whether a frontier model
 * actually scores fit sensibly — needs a real model run (spend) and is not validated here.
 *
 * @module society-llm-emergence
 */

import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import {
  formSociety,
  oneLine,
  type FormSocietyInput,
  type FormedSocietyPlan,
  type SocietyCandidate,
  type SocietyRole,
} from "./society-emergence.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SOCIETY_LLM_EMERGENCE_PROTOCOL = "omega-society-llm-emergence/v0" as const;

// ---------------------------------------------------------------------------
// The LLM-bidding seam
// ---------------------------------------------------------------------------

/** The context handed to the bidding model for a single (role, candidate) decision. */
export interface RoleBidContext {
  /** The goal the society is forming around. */
  readonly goal: string;
  /** The role being bid on. */
  readonly role: SocietyRole;
  /** The candidate scoring its own fit. */
  readonly candidate: SocietyCandidate;
}

/**
 * A single model-produced bid: how well a candidate fits a role, with a rationale.
 * `fitScore` is clamped to 0–100 by the downstream market parser.
 */
export interface RoleBid {
  /** 0–100 fit score the model assigns this candidate for this role. */
  readonly fitScore: number;
  /** The model's reasoning for the score; surfaced in the assignment record. */
  readonly rationale: string;
}

/**
 * The injected model seam. Returns a `RoleBid`, or abstains (`null`/`undefined`), or
 * throws. Abstain and throw both fail-close that bid in the market. May be sync or async
 * so a real async `ModelProvider` and a synchronous deterministic fake both fit.
 *
 * This is the structural peer-connection interface for role-bidding: nothing here knows
 * about networks or vendors — it is purely "given context, produce a bid". A real LLM
 * adapter and a deterministic fake are interchangeable.
 */
export type RoleBiddingModel = (context: RoleBidContext) => RoleBid | null | undefined | Promise<RoleBid | null | undefined>;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface FormSocietyWithModelInput {
  /** The goal the society forms around. */
  readonly goal: string;
  /** Candidate agents eligible to bid. */
  readonly candidates: readonly SocietyCandidate[];
  /** Named roles to fill. */
  readonly roles: readonly SocietyRole[];
  /** The injected bidding model — required (this module's whole point is model-driven bids). */
  readonly model: RoleBiddingModel;
  /** Optional id for the underlying bidding provider (defaults to a stable label). */
  readonly modelId?: string;
  /** Optional plan id override (deterministic tests). */
  readonly planId?: string;
  /** Optional createdAt override (deterministic tests). */
  readonly createdAt?: string;
  /**
   * Milliseconds each bid may take before it fails (`providerOk: false`). Forwarded to `formSociety`.
   * Defaults to formSociety's 60 000 ms. A whole number from 1 to 2147483647; anything else throws `RangeError`.
   */
  readonly bidTimeoutMs?: number;
  /**
   * Lowest fit score (0–100) that may fill a role; forwarded to `formSociety`. A role whose best bid scores
   * below it is left unfilled (a required one blocks formation, as does leaving every role unfilled:
   * `no_fit_for_any_role`). Unset, a role is filled even at score 0.
   */
  readonly minimumFitScore?: number;
  /**
   * Seat more members once each role has taken its best bid: every empty role first, then a second member of a role
   * only for the plan's parallel subtasks of that role (`parallelSubtasks`). Forwarded to `formSociety`; see its
   * `seatEveryFitCandidate`.
   */
  readonly seatEveryFitCandidate?: {
    readonly minimumFitScore: number;
    readonly maxSeats?: number;
    readonly parallelSubtasks?: Readonly<Record<string, number>>;
  };
}

/**
 * The result of model-driven society formation. Carries this module's protocol plus the
 * formed-society plan produced by the composed market (`formSociety`).
 */
export interface LlmFormedSocietyResult {
  readonly protocol: typeof OMEGA_SOCIETY_LLM_EMERGENCE_PROTOCOL;
  /** The plan produced by the composed role-market. */
  readonly plan: FormedSocietyPlan;
  /** Number of candidate×role bids the model was asked to produce. */
  readonly bidsRequested: number;
  /** Number of bids the model actually returned (did not abstain/error). */
  readonly bidsReturned: number;
}

// ---------------------------------------------------------------------------
// Provider adapter: RoleBiddingModel → ModelProvider that formSociety consumes
// ---------------------------------------------------------------------------

/**
 * Recover the (goal, role, candidate) context from the bid prompt that
 * `society-emergence.buildBidPrompt` produced. The market builds a stable prompt with
 * labelled lines; we parse them back so the injected model sees structured context rather
 * than a raw prompt string. We keep the original `roles`/`candidates` so the model
 * receives the full objects (not just the prompt-truncated fields).
 */
function contextFromRequest(
  request: ModelRequest,
  roles: readonly SocietyRole[],
  candidates: readonly SocietyCandidate[],
  goal: string,
): RoleBidContext | undefined {
  const prompt = typeof request.messages[0]?.content === "string" ? request.messages[0].content : "";
  const roleMatch = /^ROLE: (.+)$/m.exec(prompt);
  const candidateMatch = /^CANDIDATE: (.+)$/m.exec(prompt);
  const idMatch = /^CANDIDATE ID: (.+)$/m.exec(prompt);
  if (roleMatch?.[1] === undefined || (candidateMatch?.[1] === undefined && idMatch?.[1] === undefined)) {
    return undefined;
  }
  // The prompt shows each field on one line; match on the same one-line form. The candidate is found by id
  // (names may repeat), falling back to the name for a prompt without an id line.
  const roleName = roleMatch[1].trim();
  const role = roles.find((r) => oneLine(r.name) === roleName);
  const candidate = idMatch?.[1] !== undefined
    ? candidates.find((c) => oneLine(c.id) === idMatch[1]!.trim())
    : candidates.find((c) => oneLine(c.name) === candidateMatch![1]!.trim());
  if (role === undefined || candidate === undefined) {
    return undefined;
  }
  return { goal, role, candidate };
}

/**
 * Adapt a `RoleBiddingModel` into the `ModelProvider` shape `formSociety` already calls.
 *
 * The provider's `generate`:
 * - reconstructs the bid context from the market's prompt,
 * - invokes the injected model,
 * - emits the model's bid as the exact JSON the market parses (`{ fitScore, rationale }`),
 * - and THROWS when the model abstains or errors — so the market's existing fail-closed
 *   path (providerOk:false → possible "blocked") triggers without us reimplementing it.
 *
 * A side-channel counter records how many bids the model actually returned vs abstained,
 * purely for the result summary; it does not affect assignment.
 */
function adaptModelToProvider(
  model: RoleBiddingModel,
  modelId: string,
  roles: readonly SocietyRole[],
  candidates: readonly SocietyCandidate[],
  goal: string,
  counters: { requested: number; returned: number },
): ModelProvider {
  return {
    id: modelId,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      counters.requested += 1;
      const context = contextFromRequest(request, roles, candidates, goal);
      if (context === undefined) {
        throw new Error("society-llm-emergence: could not reconstruct bid context from request");
      }
      const bid = await model(context);
      if (bid === null || bid === undefined) {
        // Fail-closed: an abstaining model is an error for the market — no fabricated bid.
        throw new Error(
          `society-llm-emergence: model abstained on role "${context.role.name}" for candidate "${context.candidate.id}"`,
        );
      }
      counters.returned += 1;
      const payload: JsonObject = { fitScore: bid.fitScore, rationale: bid.rationale };
      return { content: JSON.stringify(payload) };
    },
  };
}

// ---------------------------------------------------------------------------
// Core composition
// ---------------------------------------------------------------------------

/**
 * Form a society by driving an injected model to produce role bids, then letting the
 * already-built role-market (`formSociety`) assign. This module owns ONLY the bidding
 * seam; `formSociety` owns ranking, tie-breaking, and the fail-closed assignment logic.
 *
 * Determinism: with a deterministic `model` and explicit `planId`/`createdAt`, the entire
 * returned plan is reproducible.
 */
export async function formSocietyWithModel(
  input: FormSocietyWithModelInput,
): Promise<LlmFormedSocietyResult> {
  const modelId = input.modelId ?? "llm-role-bidder";
  const counters = { requested: 0, returned: 0 };

  const provider = adaptModelToProvider(
    input.model,
    modelId,
    input.roles,
    input.candidates,
    input.goal,
    counters,
  );

  const formInput: FormSocietyInput = {
    goal: input.goal,
    candidates: input.candidates,
    roles: input.roles,
    provider,
    ...(input.planId !== undefined ? { planId: input.planId } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    ...(input.bidTimeoutMs !== undefined ? { bidTimeoutMs: input.bidTimeoutMs } : {}),
    ...(input.minimumFitScore !== undefined ? { minimumFitScore: input.minimumFitScore } : {}),
    ...(input.seatEveryFitCandidate !== undefined ? { seatEveryFitCandidate: input.seatEveryFitCandidate } : {}),
  };

  // COMPOSE the real market — we do not reimplement assignment.
  const plan = await formSociety(formInput);

  return {
    protocol: OMEGA_SOCIETY_LLM_EMERGENCE_PROTOCOL,
    plan,
    bidsRequested: counters.requested,
    bidsReturned: counters.returned,
  };
}

// ---------------------------------------------------------------------------
// Deterministic fake model — for tests and demos, zero spend
// ---------------------------------------------------------------------------

/**
 * A per-(role,candidate) explicit score table for the deterministic fake model.
 * Keyed `"<roleName>::<candidateId>"`. Missing entries fall back to `defaultScore`.
 */
export interface FakeBiddingTable {
  /** Explicit scores keyed by `"<roleName>::<candidateId>"`. */
  readonly scores: Readonly<Record<string, number>>;
  /** Score for any (role,candidate) not present in `scores`. Default 0. */
  readonly defaultScore?: number;
  /**
   * Candidate ids the model ABSTAINS on for a given role, keyed `"<roleName>::<candidateId>"`.
   * An abstain fails that bid closed (no fabricated assignment).
   */
  readonly abstain?: readonly string[];
  /**
   * Candidate ids the model ERRORS on, keyed `"<roleName>::<candidateId>"`.
   * Errors also fail that bid closed.
   */
  readonly error?: readonly string[];
}

function tableKey(roleName: string, candidateId: string): string {
  return `${roleName}::${candidateId}`;
}

/**
 * Build a fully deterministic `RoleBiddingModel` from an explicit score table. No randomness,
 * no clock, no network — the same table + same input always yields the same bids, which makes
 * "high-scored candidate wins the role" and "abstain/error fails closed" falsifiable in tests
 * with zero spend.
 */
export function createFakeBiddingModel(table: FakeBiddingTable): RoleBiddingModel {
  const abstainSet = new Set(table.abstain ?? []);
  const errorSet = new Set(table.error ?? []);
  const fallback = table.defaultScore ?? 0;

  return (context: RoleBidContext): RoleBid | null => {
    const key = tableKey(context.role.name, context.candidate.id);
    if (errorSet.has(key)) {
      throw new Error(`fake-bidding-model: forced error for ${key}`);
    }
    if (abstainSet.has(key)) {
      return null;
    }
    const score = table.scores[key] ?? fallback;
    return {
      fitScore: score,
      rationale: `fake-bid score=${score} for ${context.candidate.id} on role ${context.role.name}`,
    };
  };
}
