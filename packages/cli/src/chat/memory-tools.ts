import { cleanRecalledEpisodeText } from "./memory-recall-clean.js";
/**
 * Chat MEMORY tools — `remember` / `recall`.
 *
 * Why this exists: the runtime ALREADY auto-recalls relevant memory into the prompt (a workspace-scoped record is
 * injected as "Relevant memory" in the system message and surfaces in future sessions). What was missing was a way
 * for the agent to deliberately WRITE a durable fact when the user says "remember X" — without this, the model
 * improvised a stray `memory/user.md` file that Omega never reads. `remember` writes at WORKSPACE scope (the scope
 * the runtime recalls), so "remember my name" → recalled next session in the same project.
 *
 * Reliability note: the workspace memory store is the RELIABLE path (exact content, auto-injected). The shared
 * brain is written too as a best-effort cross-terminal copy, but its recall is fuzzy/associative — not relied on
 * for exact fact lookup.
 */
import {
  checkMemoryDurability,
  defineTool,
  planMemoryRecallSearch,
  verifiablyDeleteMemory,
  withBitemporalEnvelope,
  type JsonObject,
  type MemoryRetrievalPolicy,
  type MemoryRetrievalStrategyRequest,
  type MemorySearchResult,
  type MemoryStore,
  type ToolDefinition, withBuiltInToolIdentity
} from "@omega/core";
import { MAX_EVENT_TIME_FACT_CHARS, proposeEventTimeEnvelope } from "@omega/memory";
import { holdsField, ownCopy, ownField, setOwn } from "../own-fields.js";
import { requiredStringArg } from "./utils.js"; import { memoryFileProblem } from "../memory-file-problem.js"; import { isTooBroadQuery, queryTooBroadRefusal } from "./query-terms.js";
import { isChatInsideOmega } from "./tool-call-ancestry.js";
import type { SocietyBrain } from "../society/brain.js"; import { everyRecord, unfilteredChatMemory } from "./chat-user-memory.js";
import { ALREADY_GONE, createShownMemories, erasingForThePerson, FORGET_STILL_STORED_NOTE, forgetIdsOf, forgetLeftoversNote, forgetMoreStoredNote, notDeletedReason, planForgetByIds, planForgetByQuery, stillStoredCopies, type ForgetPlan, type ForgetToolContext } from "./forget-tool.js"; import { rememberToolMaskedFields } from "./memory-masked-notice.js"; import { rememberToolSecretsField } from "./tool-secret-notice.js";
export interface ChatMemoryToolsDeps {
  readonly memory: MemoryStore;
  /**
   * Propose event-time envelopes for dated facts. Defaults to true. Only an own data value turns it off: `false`, or
   * the string "false", "off", "0" or "no" (trimmed, any case). Any other non-boolean, or an accessor (never invoked),
   * also turns it off and raises one value-free process warning per tool set. A fact longer than 4096 characters is
   * remembered without an envelope.
   */
  readonly autoEventTime?: boolean;
  /** Host-supplied metadata for remember writes; a supplied omegaTemporal is never replaced. */
  readonly rememberMetadata?: JsonObject;
  /** Optional cross-terminal copy (best-effort; fuzzy recall). */
  readonly brain?: SocietyBrain;
  /** MUST match the workspaceId the runtime uses for recall, or remembered facts won't be recalled. */
  readonly workspaceId: string;
  readonly agentId: string;
  readonly sessionId?: string;
  /** Use for chat surfaces whose active session can change after tools are registered. */
  readonly getSessionId?: () => string | undefined;
  /**
   * the chat's `--user`. With it, `remember` writes scope "user" with this owner inside the project and
   * skips the brain copy (it holds no owner); recall and forget search user scope too, as this owner.
   */
  readonly userId?: string; /** Is told how to show the facts that a call takes away. */ readonly cards?: CardSources;
  /** Told what `forget` erased in a run, as it was stored, for `/forget undo`. Absent: nothing can bring it back, and the answer says so. */
  readonly onForgotten?: (records: readonly MemoryRecord[], runId: string) => void;
  /** Where rules are kept, and what the person typed for the turn that runs. Without it, `remember` saves facts only. */
  /** In place of `keptRules` where nobody can answer: facts are saved as before, and `say` hears of the first one that the full screen would ask about. */ readonly unasked?: { readonly typedHere: () => string; readonly say: () => void };
  readonly keptRules?: { readonly place: RulePlace; readonly typedNow: () => string | undefined; readonly typedHere?: () => string; readonly onlyAsWhole?: boolean }; /** The id of the fact that the model's instructions call by a short name (few-facts.ts). */ readonly factNamed?: (name: string) => string | undefined;
}
export const ASSISTANT_REMEMBER_ORIGIN = "assistant-remember-tool";
const AUTO_EVENT_TIME_WARNING = "OMEGA_MEMORY_AUTO_EVENT_TIME_UNRECOGNISED";
const OFF_WORDS = new Set(["false", "off", "0", "no"]);
const POISON_MEMORY_REFUSAL =
  "Memory store refused instruction-shaped content; state it as a fact instead (for example, \"prefers pnpm\").";

function isPoisonMemoryWriteBlocked(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")
    || (error as { readonly code?: unknown }).code !== "MEMORY_WRITE_BLOCKED") {
    return false;
  }
  const blockedBy = (error as { readonly blockedBy?: unknown }).blockedBy;
  return Array.isArray(blockedBy) && blockedBy.some((detector) => (
    typeof detector === "string" && detector.startsWith("poison.")
  ));
}

/**
 * The conversation event-time switch, ON unless the caller clearly turned it off. Reads the own property descriptor
 * only (a Proxy `get` trap, an inherited value or a getter is never run). Returns "warn" for a value that is neither
 * absent, a boolean nor an opt-out word: off, but the caller should say so once.
 */
function autoEventTimeSwitch(deps: ChatMemoryToolsDeps): "on" | "off" | "warn" {
  const descriptor = Object.getOwnPropertyDescriptor(deps, "autoEventTime");
  if (descriptor === undefined) return ownField(deps, "autoEventTime") === false ? "off" : "on";
  if (!("value" in descriptor)) return "warn";
  const value: unknown = descriptor.value;
  if (value === undefined || value === true) return "on";
  if (value === false) return "off";
  return typeof value === "string" && OFF_WORDS.has(value.trim().toLowerCase()) ? "off" : "warn";
}
function activeSessionId(deps: ChatMemoryToolsDeps): string | undefined {
  return deps.getSessionId?.() ?? deps.sessionId;
}
/** The named chat user, or undefined (an empty id names no user). */
function chatUserId(deps: ChatMemoryToolsDeps): string | undefined {
  return deps.userId !== undefined && deps.userId.length > 0 ? deps.userId : undefined;
}

/**
 * The scoped query behind both `recall` and `forget`.
 *
 * `strategy` is a REQUIRED parameter, and it may be `undefined`. That looks redundant and is not: the
 * two callers need OPPOSITE answers, so there is no value this function could pick for a caller who
 * said nothing.
 *
 *  - `undefined` — take the product default (`"auto"`, resolved in
 *    `harness-os/memory-strategy/default-law.ts`). Written as an absent field rather than a literal
 *    `"auto"` so this file does not pin a copy of the default that stops tracking the real one.
 *  - `"off"` — run the pre-strategy composed law. What a DESTRUCTIVE selection needs (see `forget`).
 *
 * TypeScript will not let a third call site be added without answering the question, which is the
 * only durable way to keep the next `forget`-shaped tool from silently inheriting a ranking flip.
 */
function scopedRecallQuery(
  deps: ChatMemoryToolsDeps,
  query: string,
  strategy: MemoryRetrievalStrategyRequest | undefined
) {
  const sessionId = activeSessionId(deps);
  const userId = chatUserId(deps);
  const planned = planMemoryRecallSearch(query);
  // MERGED onto the planned policy, never substituted for it: `planMemoryRecallSearch` chooses
  // `mode: "exact"` for an opaque identifier or a quoted phrase, and replacing the object would turn
  // a deliberate literal lookup back into a fuzzy one. `mode` and `strategy` answer different
  // questions — what MATCHES, and what RANKS the matches.
  const retrieval: MemoryRetrievalPolicy = {
    ...planned.retrieval,
    ...(strategy !== undefined ? { strategy } : {})
  };
  return {
    ...planned,
    // Omitted entirely when it would be empty, so the default path's query is byte-identical to the
    // one this function built before strategies existed.
    ...(Object.keys(retrieval).length > 0 ? { retrieval } : {}),
    scopes: [
      "workspace" as const,
      ...(userId !== undefined ? ["user" as const] : []),
      ...(sessionId !== undefined ? ["session" as const] : [])
    ],
    workspaceId: deps.workspaceId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(userId !== undefined ? { ownerId: userId } : {})
  };
}

/**
 * The one law that ranked a result set, for the tool card and the model to read.
 *
 * `undefined` when the results disagree — which they cannot here, since every call is one search, but
 * the check is cheap and the alternative is a card that confidently names a law for rows it did not
 * rank. Same rule as `contextPackStrategy` in `@omega/core`; a second, laxer copy of "which law ran"
 * is how an explanation surface starts lying.
 */
function recallLaw(results: readonly MemorySearchResult[]): {
  name: string;
  selection: string;
  why: string;
  // Mutable and copied, not the store's own frozen array: this value is returned as a TOOL RESULT and
  // has to satisfy `JsonValue`. A `readonly string[]` does not, and widening `JsonValue` to admit one
  // would relax the serialisability contract for every tool in the product to save one spread here.
  matched: string[];
} | undefined {
  const first = results[0]?.strategy;
  if (first === undefined) {
    return undefined;
  }
  return results.every((result) => result.strategy?.strategy === first.strategy)
    ? { name: first.strategy, selection: first.selection, why: first.why, matched: [...first.matched] }
    : undefined;
}

function isEpisodeResult(r: unknown): boolean {
  if (typeof r !== "object" || r === null) return false;
  const nested = ownField(r as Record<string, unknown>, "record");
  const target = typeof nested === "object" && nested !== null ? (nested as Record<string, unknown>) : (r as Record<string, unknown>);
  const tags = ownField(target, "tags");
  return Array.isArray(tags) && (tags.includes("episode") || tags.includes("task-outcome"));
}

function rawResultContent(r: unknown): string {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { content?: unknown } }).record;
    if (rec !== undefined && typeof rec.content === "string") return rec.content;
    const c = (r as { content?: unknown }).content;
    if (typeof c === "string") return c;
  }
  return "";
}

function resultContent(r: unknown): string {
  const raw = rawResultContent(r);
  if (raw.length === 0) return "";
  return isEpisodeResult(r) ? cleanRecalledEpisodeText(raw) : raw;
}

/** Extract a record id from a search hit (hit may be the record, or {record}, or a scored wrapper). */
function resultId(r: unknown): string | undefined {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { id?: unknown } }).record;
    if (rec !== undefined && typeof rec.id === "string") return rec.id;
    const id = (r as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  return undefined;
}

export function createChatMemoryTools(deps: ChatMemoryToolsDeps): ToolDefinition[] {
  let warnedUnrecognised = false; if (deps.cards !== undefined) { deps.cards.factsThatGo = (args) => factsThatGo(deps, args); const { typedNow } = deps.keptRules ?? {}; if (typedNow !== undefined) deps.cards.typedNow = typedNow; } const shown = createShownMemories(() => activeSessionId(deps)); // what this chat's recall and forget showed
  return [
    Object.assign(defineTool({
      name: "remember",
      description:
        "Save a project-scoped fact the user asks you to remember (their name, preferences, project details). It is " +
        "written to Omega's project memory; the result reports the storage check, not a guarantee of later use. " +
        "Use it whenever the user says 'remember …' or states a lasting fact about themselves. " +
        "Do NOT write memory files by hand." + (deps.keptRules === undefined ? "" : RULE_DESCRIPTION),
      inputSchema: {
        type: "object",
        properties: {
          fact: {
            type: "string",
            description: "A clear standalone sentence."
          }, replaces: { type: "array", items: { type: "string" } }, // the ids, from recall, of the facts this one corrects
          ...(deps.keptRules === undefined ? {} : RULE_FIELDS)
        },
        required: ["fact"],
        additionalProperties: false
      },
      annotations: {
        title: "Remember a fact",
        readOnly: false,
        destructive: false,
        idempotent: false,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Writes a durable fact to local memory; replacing existing facts or writing after untrusted reads requires approval." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      },
      async execute(input) {
        const asFact = deps.keptRules !== undefined && isRule(input) && staysFact(deps.keptRules, input); if (deps.keptRules !== undefined && isRule(input) && !asFact) return keepRule(deps.keptRules, input);
        const fact = requiredStringArg(input, "fact"), replaced = await ownReplacedFacts(deps, input); if (replaced === undefined) return replacesRefusal();
        const sessionId = activeSessionId(deps);
        const callerMetadata = ownField(deps, "rememberMetadata");
        const hasEnvelope = callerMetadata != null && holdsField(callerMetadata, "omegaTemporal");
        const copiedMetadata = ownCopy(callerMetadata);
        // Materialize caller-owned non-enumerable/prototype fields without reading an enumerable getter twice.
        if (hasEnvelope && !Object.hasOwn(copiedMetadata, "omegaTemporal")) {
          setOwn(copiedMetadata, "omegaTemporal", ownField(callerMetadata, "omegaTemporal"));
        }
        const metadata: JsonObject = {
          ...copiedMetadata,
          origin: ASSISTANT_REMEMBER_ORIGIN, ...(sessionId !== undefined ? { sessionId } : {}), ...(replaced.length > 0 ? { [MEMORY_SUPERSEDES_METADATA_KEY]: replaced } : {})
        };
        const recordedAt = new Date().toISOString();
        const eventTime = autoEventTimeSwitch(deps);
        if (eventTime === "warn" && !warnedUnrecognised) {
          warnedUnrecognised = true;
          globalThis.process?.emitWarning?.(
            "autoEventTime is not a boolean or a recognised off word; event-time inference is off for remember.",
            AUTO_EVENT_TIME_WARNING
          );
        }
        const envelope = eventTime === "on" && !hasEnvelope && fact.length <= MAX_EVENT_TIME_FACT_CHARS ? proposeEventTimeEnvelope(fact, recordedAt) : undefined;
        const userId = chatUserId(deps); const held = replaced.length === 0 ? await heldChatFact(deps, userId, fact) : undefined; if (held !== undefined) return held; const effectiveReplaced = replaced.length > 0 ? replaced : await autoSupersededToolFactIds(deps, userId, fact); const writeMetadata: JsonObject = effectiveReplaced.length > 0 && replaced.length === 0 ? { ...metadata, [MEMORY_SUPERSEDES_METADATA_KEY]: effectiveReplaced } : metadata; // a live identical fact of this binding is not stored twice
        let stored: MemoryRecord;
        try {
          stored = await deps.memory.put({
            scope: userId !== undefined ? "user" : "workspace",
            ...(userId !== undefined ? { ownerId: userId } : {}),
            agentId: deps.agentId,
            workspaceId: deps.workspaceId,
            content: fact,
            tags: ["user-fact", "conversation"],
            importance: 0.9,
            metadata: envelope === undefined ? writeMetadata : withBitemporalEnvelope(writeMetadata, envelope)
          });
        } catch (error) {
          if (!isPoisonMemoryWriteBlocked(error)) throw error;
          return { ok: false, remembered: fact, error: POISON_MEMORY_REFUSAL };
        }
        // D3 — DO NOT REPORT "done" OVER A LOST WRITE. `put()` resolving is not proof the record is
        // durable: with the old last-writer-wins flush a concurrent writer could erase this fact while
        // this card still rendered "stored", which is worse than the loss itself because it destroys the
        // user's ability to notice.
        //
        // THE READ-BACK MUST LEAVE THE PROCESS. This line used to be
        // `(await deps.memory.list("workspace")).some((r) => r.id === stored.id)`, and `list()` returns the
        // same in-memory map `put()` had just written — the guarantee was a no-op. Measured against a store
        // that a lock steal had truncated to 0 bytes: `durable=true` while a fresh reader threw
        // `Unexpected end of JSON input`. `checkMemoryDurability` reads the FILE, and names the weaker
        // check when a store cannot offer one.
        if (effectiveReplaced.length > 0) await keepSupersededToolTurnsOut(deps, userId, effectiveReplaced); const durability = await checkMemoryDurability(deps.memory, stored.id);
        if (!durability.durable) {
          return {
            ok: false,
            remembered: fact,
            error:
              "NOT stored: the write reported success but the fact is not in the memory store. " +
              "Another writer may have overwritten it. Tell the user it was not saved and try again."
          };
        }
        // a user's fact gets no brain copy; that copy holds no owner, so an erase by owner would miss it.
        if (deps.brain !== undefined && userId === undefined) {
          await deps.brain
            .contribute({
              goal: "user-stated fact",
              artifact: stored.content,
              executionVerified: false,
              insight: stored.content,
              provenance: { source: ASSISTANT_REMEMBER_ORIGIN, ...(sessionId !== undefined ? { sessionId } : {}) }
            })
            .catch(() => undefined);
        }
        return {
          ok: true,
          // What the store kept, and the brain's copy above too: the fact as given, or with personal data masked by the
          // store's write gate. Masking is never silent: `masked` names the fields and kinds (never the values), and the
          // chat's masked-write line counts this write (memory-masked-notice.ts).
          remembered: stored.content, ...(replaced.length > 0 ? { replaced } : {}),
          ...rememberToolMaskedFields(stored), ...rememberToolSecretsField(fact), // the secret markers the model copied into `fact`, read from the input
          // Say WHICH check passed. A store that cannot read past its own cache gets an honest weaker
          // claim rather than a borrowed strong one.
          note: userId !== undefined ? rememberUserNote(deps.workspaceId, userId, durability.checkedAgainst) : // whose memory
            durability.checkedAgainst === "disk"
              ? "stored and read back from disk — project memory; view with /memory"
              : "stored (this store cannot verify durability past its own cache) — project memory; view with /memory",
          ...(isChatInsideOmega() ? { chats: "no chat uses it, because this one was started from inside Omega" } : {}),
          ...(deps.keptRules === undefined ? {} : { use: asFact ? FACT_NOT_RULE : FACT_USE })
        };
      }
    }), deps.keptRules === undefined ? deps.unasked === undefined ? {} : { [NEEDS_YES]: saysInsteadOfAsking(deps.unasked.typedHere, deps.unasked.say) } : { [NEEDS_YES]: needsYesFor(deps.keptRules) }),
    defineTool({
      name: "recall",
      description:
        "Search stored facts about the user or project in Omega's memory. Results depend on the query and scope; " +
        "use this to look for something specific, without a guarantee of a match." + (deps.factNamed === undefined ? "" : " Facts are often saved in English: give the words of the question and the same words in English in one query."),
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to look up. Opaque identifiers and whole quoted phrases are matched exactly."
          }
        },
        required: ["query"],
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("recall", {
        title: "Recall facts",
        readOnly: true,
        destructive: false,
        idempotent: true,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Read-only lookup of Omega's local memory." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      }),
      async execute(input) {
        const query = requiredStringArg(input, "query");
        if (isTooBroadQuery(query)) {
          // only common words name no topic; earlier conversations are read with session_search instead.
          const next = "Name a topic word; for earlier conversations call session_search with recent: true.";
          return { ok: false, found: 0, reason: "query_too_broad", detail: "name a topic word; for earlier conversations call session_search with recent: true", refusal: { ...queryTooBroadRefusal(next) } };
        }
        // `undefined` ⇒ the product default. This is THE chat surface's ordinary recall, so it is one
        // of the paths the default flip exists for: the law arrives without this call site asking.
        const results = await deps.memory
          .search(scopedRecallQuery(deps, query, undefined))
          .catch((error: unknown) => memoryFileProblem(error) ?? ([] as MemorySearchResult[])); if ("text" in results) return { ok: false, found: 0, reason: results.reason, detail: results.text }; // the file could not be read: not "nothing found"
        const kept = (results as unknown[]).filter((r) => resultContent(r).length > 0).slice(0, 5), rawContents = kept.map(rawResultContent), memories = kept.map(resultContent), ids = kept.map((r) => (isReplaceable(deps, r) ? resultId(r) ?? "" : "")); // an id only for what `remember` accepts in `replaces`
        // NAME THE LAW IN THE RESULT. A ranking the user cannot interrogate is the thing a flat menu of
        // search types already gives them; the tool card and the model both read this, so "why did it
        // recall THAT?" has an answer at the surface rather than only in a core type. Absent when the
        // store reported none, so this can never invent an explanation for a ranking it did not see.
        const law = recallLaw(results); ids.forEach((id, i) => shown.add(id, rawContents[i]!));
        return { ok: true, found: memories.length, memories, ...(memories.length > 0 ? { ids, correction: RECALL_CORRECTION_NOTE } : { note: "No match in this folder's project memory; facts saved in another folder stay in that folder — check session_search for earlier conversations." }), ...(law !== undefined ? { law } : {}) };
      }
    }),
    defineTool({
      name: "forget",
      description:
        `Erase remembered facts${deps.onForgotten === undefined ? " for good" : ""}, ONLY when the user asks you to forget something. Best: call recall first, then pass in ids ` +
        "exactly the memories the user means (several for 'everything about X'). With only a query, one memory is erased when the query " +
        "is its full text; otherwise NOTHING is erased and the closest memories come back with their ids: pass the ones the " +
        "user really means, or ask the user. What is erased also goes from what memory kept of messages in every chat. The answer names what " +
        "was erased, with a content HASH as proof that it is gone, and what is still stored. Tell the user only that.",
      inputSchema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" }, description: "Ids of the memories to erase, as recall or forget returned them in this chat." },
          query: { type: "string", description: "Without ids: the full text of the memory to forget, or words to find it by." }
        },
        additionalProperties: false
      },
      annotations: {
        title: "Forget facts (verifiable erase)",
        readOnly: false,
        destructive: true,
        idempotent: false,
        openWorld: false,
        risk: "low",
        approval: { mode: "never", reason: "Erases the user's OWN local memory at their explicit request (no shell/file/network)." },
        provenance: { kind: "local", source: "@omega/cli/chat/memory-tools" }
      },
      execute: async (input, { runId }) => withRulesLeft(deps.keptRules === undefined ? undefined : rulesAt(deps.keptRules.place), ownField(input, "query"), await erasingForThePerson(deps.memory, async (isForModel) => {
        const ids = forgetIdsOf(input, shown), query = ids === undefined ? requiredStringArg(input, "query") : `ids ${ids.join(", ")}`;
        turnAsksToForget(deps.memory);
        const userId = chatUserId(deps), store = unfilteredChatMemory(deps.memory);
        const context: ForgetToolContext = {
          memory: deps.memory, shown, mayTell: isForModel, projectId: deps.workspaceId, agentId: deps.agentId, sessionId: activeSessionId(deps) ?? "", ...(userId !== undefined ? { userId } : {})
        };
        // `"off"` — PINNED ranking: the search only offers memories to choose from, it never decides what is erased (forget-tool.ts).
        // A search that fails (e.g. a refused read of a hard-linked document) is NOT an empty match list: the facts may
        // still be stored. The note is fixed and value-free (no error text, path or id).
        let plan: ForgetPlan, stored: readonly MemoryRecord[], readable: ReadonlySet<string>;
        try {
          plan = ids !== undefined
            ? await planForgetByIds(context, ids)
            : await planForgetByQuery(context, query, (await deps.memory.search(scopedRecallQuery(deps, query, "off"))).map((hit) => hit.record));
          stored = await everyRecord(deps.memory);
          readable = new Set((await deps.memory.list()).map(({ id }) => id));
        } catch (error) {
          return { ok: false, forgotten: 0, proof: [], note: memoryFileProblem(error)?.text ?? "could not read memory; nothing was forgotten" };
        }
        // The plan says which memories are meant. Each of them can also be in what memory kept of a message, in any chat of the project, and all of that
        // goes with it. A memory that was erased before is found there by its full text only: other words may mean another one.
        const { targets } = plan, isMeant = ({ id }: MemoryRecord): boolean => targets.some((record) => record.id === id), facts = targets.filter(savedOnPurpose);
        const where = { projectId: deps.workspaceId, ...(userId !== undefined ? { userId } : {}) };
        const copies = copiesToForget(stored, facts, (fact) => ids === undefined && isSameText(fact, query), readable, where), messages = copies.messages.filter((record) => !isMeant(record));
        if (plan.answer !== undefined && messages.length === 0) return plan.answer;
        const saidNow = copies.said.filter((record) => !isMeant(record));
        const notes = [...saidNow, ...notesOfFacts(stored.filter(({ id }) => readable.has(id)), facts, undefined, where).filter((note) => !isMeant(note) && !saidNow.includes(note))];
        // And what has the very text of one of these, as the message has that a note repeats: one alone cannot be confirmed as absent.
        const hasTextOf = (record: MemoryRecord) => (one: MemoryRecord): boolean => one.content === record.content && ownField(one, "workspaceId") === ownField(record, "workspaceId");
        const said = [...notes, ...stored.filter((record) => readable.has(record.id) && !savedOnPurpose(record) && !isMeant(record) && !notes.includes(record) && !messages.includes(record) && [...targets, ...notes].some(hasTextOf(record)))];
        // The memories first: whatever stops this, they are gone.
        const reason = `user 'forget' request: ${query}`, until = Date.now() + FORGET_TOOL_MS;
        const done = await eraseFacts(store, targets, said, reason, stored, until), taken = await takeOutOfMessages(store, messages, reason, until);
        const gone = done.gone.filter(({ record }) => isMeant(record)), erased = gone.map(({ record }) => record);
        const playbooks = done.gone.map(({ record }) => record).filter((record) => !isMeant(record) && !said.includes(record));
        const unverified = new Set<ForgetUnverifiedCause>(); // the value-free causes of the receipts that are not verified
        for (const { record, receipt } of done.gone) if (!said.includes(record)) for (const cause of receipt === undefined ? ["verification failed" as const] : forgetUnverifiedCausesOf(receipt)) unverified.add(cause);
        const failed: { id: string; reason: string }[] = [...plan.refused];
        for (const { record, reason: why } of done.failed) if (!said.includes(record)) failed.push({ id: record.id, reason: await notDeletedReason(store, record.id) === ALREADY_GONE ? ALREADY_GONE : why });
        // A chat with a user hears nothing of other people's messages.
        const mayTell = ({ id }: MemoryRecord): boolean => userId === undefined || readable.has(id), copiesErased = done.gone.filter(({ record }) => said.includes(record)).length + taken.cleaned.filter(mayTell).length;
        const { named: stillStored, more: moreStored, hidden: keptFromModel, ids: namedIds } = await stillStoredCopies(context, erased);
        const factsGone = erased.filter(savedOnPurpose), textsGone = [...factsGone.map(({ content }) => content), ...copies.erasedBefore];
        const left = await factsLeft(deps.memory, factsGone, where, [...done.notYet, ...taken.notYet.filter(mayTell)], namedIds), forTeams = await forgetForTeams(deps.brain, textsGone);
        const isTurn = turnsOfFacts(textsGone, undefined, []), turns = keepTurnsOut(deps.memory, isTurn), stillGiven = turnsStillGiven(deps.memory, isTurn);
        const leftLines = [
          ...keptFromModelLines(keptFromModel), ...left.lines, ...(forTeams === undefined ? [] : [forTeams]),
          ...(stillGiven > 0 ? [`${stillGiven} earlier request${stillGiven === 1 ? "" : "s"} with the same words can still be given to a chat (${turns.failed ?? "the file of past turns could not be changed"})`] : [])
        ];
        if (left.ids.size > 0 || forTeams !== undefined || stillGiven > 0) unverified.add("same words elsewhere");
        const backups = backupCopiesLeft([...playbooks, ...erased]);
        if (backups.lines.length > 0) unverified.add("upgrade backup kept");
        const forgotten = gone.map(({ record, proofSha256, verified }) => ({
          hash: proofSha256, verified: verified && !backups.kept.has(record.id) && !left.ids.has(record.id) && !((forTeams !== undefined || stillGiven > 0) && savedOnPurpose(record))
        }));
        // Every record that is gone comes back, the person's own words in earlier messages and their earlier requests too, but no summary of a dream. The messages
        // that Omega had put a memory before are still there, without it.
        const back = done.gone.map(({ record }) => record).filter((record) => !isDreamSummary(record)), canUndo = deps.onForgotten !== undefined && back.some(isMeant), summaries = summariesGone(done.gone);
        const tell = [...backups.lines, ...leftLines, ...forgottenSummariesLines(summaries, canUndo)];
        const more = { ...(playbooks.length > 0 ? { playbooksErased: playbooks.length } : {}), ...(copiesErased > 0 ? { copiesErased } : {}), ...(summaries > 0 ? { summariesErased: summaries } : {}), ...(turns.ids.length > 0 ? { earlierRequestsKeptOut: turns.ids.length } : {}) };
        const told = `${stillStored.length > 0 ? `${FORGET_STILL_STORED_NOTE}${forgetMoreStoredNote(moreStored)}` : ""}${tell.length > 0 ? ` Tell them this too: ${tell.join("; ")}` : ""}`;
        if (plan.answer !== undefined) return { ...plan.answer, ...more, note: `${String(ownField(plan.answer, "note"))}${copiesErased > 0 ? forgetLeftoversNote(copiesErased) : ""}${told}` };
        const rest = `${told}${canUndo ? UNDO_NOTE : ""}`;
        if (canUndo) deps.onForgotten!([...back, ...(turns.ids.length > 0 ? [turnsRecord(pastTurnsBackWords(turns.ids.length), turns.ids)] : [])], runId);
        const answer = { forgotten: forgotten.length, erased: erased.map((record) => record.content), proof: forgotten, ...more, ...(stillStored.length > 0 ? { stillStored: [...stillStored] } : {}), ...(moreStored > 0 ? { moreStored } : {}), ...(keptFromModel > 0 ? { keptFromModel } : {}), ...(canUndo ? { undo: "/forget undo" } : {}) };
        if (failed.length > 0) {
          return {
            ok: false, ...answer, failed,
            note: `${failed.every((item) => item.reason === ALREADY_GONE) ? `NOT erased by this call: ${failed.length}, no longer stored; something else has already erased it.` : `NOT erased: ${failed.length}. The reasons are in failed; unless a reason says that it is gone, that memory is STILL STORED. Only the texts in erased are forgotten.`}${rest}`
          };
        }
        const note = forgetErasedNote(unverified);
        return { ok: true, ...answer, note: rest === "" ? note : `${note.replace(/\.?$/u, ".")}${rest}` };
      }))
    })
  ];
}

/** How long the tool takes at most, with a turn waiting for it. The next request to forget goes on. */
const FORGET_TOOL_MS = 10_000;

/** Why a forget receipt is not verified, as the model reads it: a fixed label with no path, id or text. */
type ForgetUnverifiedCause = "file residual" | "audit residual" | "verification failed" | "upgrade backup kept" | "same words elsewhere";
const FORGET_UNVERIFIED_ORDER: readonly ForgetUnverifiedCause[] = ["file residual", "audit residual", "verification failed", "upgrade backup kept", "same words elsewhere"];

/** The causes that keep one receipt from being verified (none for a verified receipt). */
function forgetUnverifiedCausesOf(receipt: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): ForgetUnverifiedCause[] {
  if (receipt.verified) return [];
  const causes: ForgetUnverifiedCause[] = [];
  if (receipt.physicalResidual) causes.push("file residual");
  if (receipt.auditContentResidual) causes.push("audit residual");
  return causes.length > 0 ? causes : ["verification failed"];
}

/** The note of a forget that erased every match: "verified absent" only when every receipt is verified. */
function forgetErasedNote(unverified: ReadonlySet<ForgetUnverifiedCause>): string {
  if (unverified.size === 0) return "erased + verified absent";
  const causes = FORGET_UNVERIFIED_ORDER.filter((cause) => unverified.has(cause)).join(", ");
  return `erased, NOT verified absent: ${causes}. Tell the user the fact(s) were erased but the erasure could not be verified.`;
}

/**
 * the remember note for a chat user's fact. It names whose memory the fact went to (the user's own records in
 * the project), so the model does not report a per-user write as saved to the project's memory.
 */
function rememberUserNote(project: string, userId: string, checkedAgainst: string | undefined): string {
  const where = `stored to your memory in project ${project} (user ${userId})`;
  return checkedAgainst === "disk"
    ? `${where} and read back from disk; view with /memory`
    : `${where}; this store cannot verify durability past its own cache; view with /memory`;
}

// (Console memory step 10): a correction is stored as a link. `recall` answers each fact's id, and `remember` with
// `replaces` writes the newer fact with `metadata.supersedes`, the link Core's memory_remember and the run memory PATCH
// write: the older fact stays stored, recall serves the newer one, and the records view marks the older one replaced.
// Appended so no line above moves.
import { MEMORY_SUPERSEDES_METADATA_KEY } from "@omega/core";
import { localRefusal } from "./query-terms.js";
import { backupCopiesLeft } from "../memory-backup-copies.js"; import { forgottenSummariesLines, isDreamSummary } from "../dream-summaries.js";
import { turnAsksToForget } from "./deleted-chat-memory.js";
import { eraseFacts, forgetForTeams, summariesGone, takeOutOfMessages } from "./erase-records.js";
import { keepTurnsOut, pastTurnsBackWords, turnsStillGiven } from "./forgotten-turns.js";
import { copiesToForget, factsLeft, isSameText, notesOfFacts, savedOnPurpose, turnsOfFacts, turnsRecord } from "./memory-operator.js";

/** What recall tells the model when it found facts: how to correct one (a tool result, not the system prompt). */
export const RECALL_CORRECTION_NOTE = "To correct one of these facts, call remember with the new fact and its id in replaces. To forget one, call forget with its id in ids. An empty id: this was only said, there is nothing to replace.";
/** The refusal of a `replaces` id that names no fact of this user in this project. */
export const MEMORY_REPLACES_NOT_FOUND = "MEMORY_REPLACES_NOT_FOUND" as const;

/**
 * The ids in `replaces`, each a fact of this chat user in this project: the scope, owner, workspace and agent remember
 * writes, and no organization. No `replaces`, or an empty list, is no correction (`[]`); an id that is not one of these
 * facts (absent, or another user's) answers undefined, so remember stores nothing and does not tell the two apart.
 */
async function ownReplacedFacts(deps: ChatMemoryToolsDeps, input: unknown): Promise<string[] | undefined> {
  const given = input !== null && typeof input === "object" && Object.hasOwn(input, "replaces") ? (input as { replaces: unknown }).replaces : undefined;
  if (given === undefined) return [];
  if (!Array.isArray(given) || given.some((id) => typeof id !== "string" || id.length === 0)) return undefined;
  const ids = [...new Set((given as string[]).map((id) => deps.factNamed?.(id) ?? id))];
  if (ids.length === 0) return [];
  const userId = chatUserId(deps), scope = userId !== undefined ? "user" : "workspace";
  const mine = new Set((await deps.memory.list(scope)).filter((record) => isOwnFact(deps, record)).map((record) => record.id));
  return ids.every((id) => mine.has(id)) ? ids : undefined;
}

/** Whether `remember` wrote this record, for this user in this project: its scope, owner, workspace and agent, and no organization. */
function isOwnFact(deps: ChatMemoryToolsDeps, record: Partial<MemoryRecord>): boolean {
  const userId = chatUserId(deps);
  return ownField(record, "scope") === (userId !== undefined ? "user" : "workspace") && ownField(record, "ownerId") === userId &&
    ownField(record, "workspaceId") === deps.workspaceId && ownField(record, "agentId") === deps.agentId && ownField(record, "orgId") === undefined;
}
/** The same for what a search found. */
function isReplaceable(deps: ChatMemoryToolsDeps, hit: unknown): boolean {
  const record = hit !== null && typeof hit === "object" ? (ownField(hit, "record") ?? hit) : undefined;
  return record !== undefined && record !== null && typeof record === "object" && isOwnFact(deps, record as Partial<MemoryRecord>);
}

/** remember's answer to a `replaces` id that names no fact of this user: the refusal envelope, and nothing stored. */
function replacesRefusal(): JsonObject {
  return {
    ok: false,
    error: "NOT stored: a replaces id names no fact of this user.",
    refusal: { ...localRefusal({
      kind: "input", code: MEMORY_REPLACES_NOT_FOUND,
      cause: "A replaces id names no fact of this user in project memory, so nothing was stored.",
      next: "Call recall for the fact's id, then remember again with that id in replaces.",
      retryable: true
    }) }
  };
}

// a re-save of a fact this binding holds LIVE writes nothing. At the end so that no line above it moves (the docs
// cite this file by line number).
import { MEMORY_TEMPORAL_METADATA_KEY } from "@omega/memory";
import { supersededMemoryIds } from "@omega/memory/machinery";
import type { MemoryRecord } from "@omega/core";
import { regExpReplace } from "../own-fields.js";

/**
 * The remember result for a fact the chat's binding stores already, or undefined (store it as usual). The binding is the
 * one the write gives a record: scope `user` with the chat user as owner, or `workspace`, in this project, with no
 * organization and no session id on the record. A record matches only when it is LIVE (no successor, no retraction, not
 * expired, not replaced by another listed record) and holds the same content once whitespace runs and case are folded.
 * The list is the store's own scoped list for this caller, so another owner's record is not read. A match whose read-back
 * fails, or a list that fails, means no match: the fact is stored as a new record.
 */
/** The live fact of this project that says the same already. */
export async function heldChatFact(deps: Pick<ChatMemoryToolsDeps, "memory" | "workspaceId">, userId: string | undefined, fact: string): Promise<JsonObject | undefined> {
  try {
    const scope = userId !== undefined ? "user" : "workspace";
    const listed = await deps.memory.list(scope, { identity: { ...(userId !== undefined ? { ownerId: userId } : {}), workspaceId: deps.workspaceId } });
    const bound = listed.filter((record) =>
      ownField(record, "scope") === scope && ownField(record, "ownerId") === userId && ownField(record, "workspaceId") === deps.workspaceId &&
      ownField(record, "orgId") === undefined && ownField(record, "sessionId") === undefined);
    const replaced = supersededMemoryIds(bound), wanted = foldedChatFact(fact), checkedAtMs = new Date().getTime();
    const match = bound.find((record) => !replaced.has(record.id) && liveChatFact(record, checkedAtMs) && foldedChatFact(record.content) === wanted);
    if (match === undefined) return undefined;
    const durability = await checkMemoryDurability(deps.memory, match.id);
    if (!durability.durable) return undefined;
    return { ok: true, remembered: match.content, id: match.id, alreadyStored: { storedAt: match.createdAt }, note: rememberHeldNote(deps.workspaceId, userId, match, durability.checkedAgainst) };
  } catch {
    return undefined;
  }
}

/** The note of a re-save: where the fact is, its record id and when it was stored, and the check that read it back. */
function rememberHeldNote(project: string, userId: string | undefined, record: MemoryRecord, checkedAgainst: string | undefined): string {
  const where = userId !== undefined ? `already in your memory in project ${project} (user ${userId})` : "already in project memory";
  const check = checkedAgainst === "disk" ? " and read back from disk" : "; this store cannot verify durability past its own cache";
  return `${where} as ${record.id} (stored ${record.createdAt})${check}; nothing new stored; view with /memory`;
}

/** A fact's text with whitespace runs folded to one space, trimmed, in lower case: the only equality the re-save check uses. */
function foldedChatFact(text: unknown): string | undefined {
  return typeof text === "string" ? regExpReplace(text, /\s+/gu, " ").trim().toLowerCase() : undefined;
}

/** The facts that hold now: not replaced by another one, withdrawn or out of date. */
export function liveFacts(records: readonly MemoryRecord[]): readonly MemoryRecord[] {
  const replaced = supersededMemoryIds(records), now = Date.now();
  return records.filter((record) => !replaced.has(record.id) && liveChatFact(record, now));
}

/** Whether a stored record is a live fact: not expired, and no successor or retraction in its metadata. */
function liveChatFact(record: MemoryRecord, checkedAtMs: number): boolean {
  const metadata: unknown = ownField(record, "metadata");
  if (metadata === null || typeof metadata !== "object") return true;
  const expiresAt = ownField(metadata, "expiresAt");
  if (typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) <= checkedAtMs) return false;
  if (ownField(metadata, "supersededBy") !== undefined) return false;
  const envelope = ownField(metadata, MEMORY_TEMPORAL_METADATA_KEY);
  if (envelope !== null && typeof envelope === "object" && (ownField(envelope, "supersededBy") !== undefined || ownField(envelope, "invalidatedAt") !== undefined)) return false;
  const fact = ownField(metadata, "fact"), validity = fact !== null && typeof fact === "object" ? ownField(fact, "validity") : undefined;
  return !(validity !== null && typeof validity === "object" && ownField(validity, "supersededBy") !== undefined);
}
import { keptFromModelLines } from "./forgotten-records.js";

const UNDO_NOTE = " The user can bring back the memories in erased with /forget undo, as long as this chat is open.";
import { FACT_NOT_RULE, FACT_USE, isRule, keepRule, needsYesFor, saysInsteadOfAsking, staysFact, RULE_DESCRIPTION, RULE_FIELDS } from "./rule-tool.js";
import type { RulePlace } from "./rules.js";
import { NEEDS_YES } from "./rules-said.js";
import { withRulesLeft } from "./remember-said.js"; import { rulesAt } from "./rules.js";
import type { CardSources } from "./own-tool-cards.js";

/** The facts of this user in this project that a call of `remember` takes away, as they stand now, for its card; undefined for a name that is none (any more). */
async function factsThatGo(deps: ChatMemoryToolsDeps, args: JsonObject): Promise<readonly (string | undefined)[]> {
  const given = ownField(args, "replaces"), names = Array.isArray(given) ? given : [];
  const listed = await deps.memory.list(chatUserId(deps) !== undefined ? "user" : "workspace");
  const now = new Map(liveFacts(listed.filter((record) => isOwnFact(deps, record))).map(({ id, content }) => [id, content]));
  const ids = new Set(names.map((name) => (typeof name === "string" ? (deps.factNamed?.(name) ?? name) : "")));
  return [...ids].map((id) => now.get(id));
}

import { findAutoSupersededFactIds, suppressSupersededFactArtifacts } from "./memory-operator.js";

async function autoSupersededToolFactIds(
  deps: Pick<ChatMemoryToolsDeps, "memory" | "workspaceId" | "agentId">,
  userId: string | undefined,
  fact: string,
): Promise<string[]> {
  try {
    const scope = userId !== undefined ? "user" : "workspace";
    const listed = await deps.memory.list(scope);
    return findAutoSupersededFactIds(listed, fact, {
      scope,
      workspaceId: deps.workspaceId,
      ...(userId !== undefined ? { ownerId: userId } : {}),
      agentId: deps.agentId,
    });
  } catch {
    return [];
  }
}

async function keepSupersededToolTurnsOut(
  deps: Pick<ChatMemoryToolsDeps, "memory">,
  userId: string | undefined,
  supersededIds: readonly string[],
): Promise<void> {
  if (supersededIds.length === 0) return;
  try {
    const scope = userId !== undefined ? "user" : "workspace";
    const listed = await deps.memory.list(scope);
    const idSet = new Set(supersededIds);
    const olderTexts = listed.filter((r) => idSet.has(r.id)).map((r) => r.content);
    if (olderTexts.length > 0) await suppressSupersededFactArtifacts(deps.memory, olderTexts);
  } catch {
    // Best-effort trajectory suppression.
  }
}
