/**
 * Lazy-loaded temporal superseding matcher and superseded-artifact suppressor.
 * Dynamically imported only when a fact is saved or explicitly replaced so chat startup
 * carries zero extra bundle bytes.
 */
import type { MemoryRecord, MemoryStore } from "@omega/core";
import { supersededMemoryIds as opSupersededMemoryIds } from "@omega/memory/machinery";
import { ownField } from "../own-fields.js";
import { keepTurnsOut as opKeepTurnsOut } from "./forgotten-turns.js";
import { carriesFact, isSameText, isUserFactRecord, turnsOfFacts } from "./memory-operator.js";

const EXPLICIT_UPDATE_LEAD_RE = /^(?:actually|correction|update|note(?:\s+that)?)\s*[:,]?\s+/iu;

const EXPLICIT_TRANSITION_CLAUSE_RE =
  /^(?:(?:our|my|the|their|his|her)\s+)?(.+?)\s+(?:migrated|switched|moved|changed|updated|upgraded|transitioned|converted|renamed|replaced|shifted)\s+(?:(.*?)\s+)?from\s+([a-z0-9][a-z0-9._/-]{1,40})\s+to\b/iu;

const EXPLICIT_NO_LONGER_PATTERNS: readonly RegExp[] = [
  /\b(?:replaced|no\s+longer(?:\s+(?:uses?|runs?\s+on|lives?\s+(?:in|at)|is|are))?)\s+([a-z0-9][a-z0-9._/-]{1,40})\b/giu,
];

const EXPLICIT_CONTRAST_OLD_PATTERNS: readonly RegExp[] = [
  /\binstead\s+of\s+([a-z0-9][a-z0-9._/-]{1,40})\b/giu,
  /,\s*not\s+([a-z0-9][a-z0-9._/-]{1,40})\b/giu,
];

const AUTO_SUPERSEDE_STOP = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "our",
  "your",
  "their",
  "now",
  "uses",
  "use",
  "using",
  "runs",
  "run",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "into",
  "over",
  "migrated",
  "switched",
  "replaced",
  "rewrote",
  "moved",
  "changed",
  "updated",
  "upgraded",
  "transitioned",
  "converted",
  "renamed",
  "shifted",
  "instead",
  "longer",
  "legacy",
  "new",
  "old",
  "also",
  "all",
  "not",
  "actually",
  "here",
  "there",
  "only",
  "service",
  "services",
  "server",
  "servers",
  "team",
  "teams",
  "system",
  "systems",
  "app",
  "apps",
  "cluster",
  "database",
  "databases",
  "pipeline",
  "branch",
  "queue",
  "job",
  "jobs",
]);

function supersessionSubjectTerms(text: string): ReadonlySet<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/gu) ?? []).filter(
      (w) => w.length >= 3 && !AUTO_SUPERSEDE_STOP.has(w),
    ),
  );
}

type ScalarValueKind =
  "port" | "cloud-region" | "email" | "url" | "weekday" | "calendar-date" | "clock-time";

const CLOUD_REGION_RE =
  /^(?:(?:us|eu|ap|sa|ca|me|af|il|cn|us-gov)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d[a-z]?|(?:us|europe|asia|australia|southamerica|northamerica|me|africa)-[a-z]+\d+)$/iu;
const EMAIL_VALUE_RE = /^(?:[^\s@]+@[^\s@]+\.[^\s@]+|\[redacted:pii\.email\])$/iu;
const URL_VALUE_RE = /^https?:\/\/\S+$/iu;
const WEEKDAY_VALUE_RE =
  /^(?:on\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?$/iu;
const CALENDAR_DATE_RE =
  /^(?:on\s+)?(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2})$/iu;
const CLOCK_TIME_RE = /^(?:at\s+)?\d{1,2}:\d{2}(?:\s*(?:am|pm|utc|gmt|[a-z]{2,4}))?$/iu;

function classifyScalarValueKind(value: string): ScalarValueKind | undefined {
  const v = value.trim();
  if (CLOUD_REGION_RE.test(v)) return "cloud-region";
  if (EMAIL_VALUE_RE.test(v)) return "email";
  if (URL_VALUE_RE.test(v)) return "url";
  if (WEEKDAY_VALUE_RE.test(v)) return "weekday";
  if (CALENDAR_DATE_RE.test(v)) return "calendar-date";
  if (CLOCK_TIME_RE.test(v)) return "clock-time";
  return undefined;
}

const NON_PLAIN_STATUS_VALUE_RE =
  /^(?:backed\s+up|wiped|protected|encrypted|monitored|closed|deployed|hosted|stored|maintained|managed|audited|configured|owned|written|used|built|run|kept|held|sent|shared|synced|cached|locked|signed|reviewed|tested|blocked|banned|pinned|tagged|based|allergic|slow|fast|broken|down|offline|online|healthy|unhealthy|public|private|fifo|strict|tentative)\b|^[a-z]{3,}ing\s+(?:in|on|at|to|with|for|until|from|every)\b|^(?:on\s+holiday|behind|under|only\s+for|until|from)\b/iu;

const SCHEDULE_OR_TRIGGER_VALUE_RE =
  /^(?:every\s+|each\s+|on\s+(?:every|each)\s+|nightly\b|daily\b|hourly\b|weekly\b|monthly\b|on\s+(?:push|commit|merge|pr|pull\s+request)\b)/iu;
const PERSONAL_SUBJECT_RE =
  /^(?:i|my\s+(?:sister|brother|mother|father|mom|dad|wife|husband|partner|parents?|family|friend|manager|boss|dog|cat|pet))$/iu;
const STREET_ADDRESS_RE = /^\d+\s+/u;

function extractPurposeScope(text: string): string | undefined {
  const m = /\bfor\s+([a-z][a-z0-9_-]{1,30}(?:\s+[a-z][a-z0-9_-]{1,30})?)[.!?]?$/iu.exec(
    text.trim().replace(/[.!?。।]+$/u, ""),
  );
  if (!m?.[1]) return undefined;
  const p = m[1].toLowerCase().trim();
  if (p === "packages") return undefined;
  return p;
}

interface ParsedFactSlot {
  readonly subject: string;
  readonly slot: string;
  readonly value: string;
  readonly isExplicitUpdate: boolean;
  readonly valueKind?: ScalarValueKind;
  readonly isPlainValue: boolean;
  readonly purpose?: string;
}

const FACT_SLOT_RE =
  /^(?:(?:our|my|the|their|his|her)\s+)?([a-z0-9][a-z0-9 '_-]{0,48}?)\s+(is\s+now\s+(?:in|at)|are\s+now\s+(?:in|at)|is\s+now|are\s+now|now\s+uses?|now\s+runs?\s+on|is\s+called|is\s+named|is\s+written\s+in|is\s+owned\s+by|is\s+hosted\s+(?:on|in|at)|is\s+deployed\s+(?:to|in|on|at)|is\s+stored\s+(?:in|at|on)|is\s+moored\s+(?:in|at)|is\s+located\s+(?:in|at)|lives?\s+in|lives?\s+at|moved\s+to|now\s+runs?\s+on\s+port|now\s+uses?\s+port|runs?\s+on\s+port|uses?\s+port|listens?\s+on\s+port|runs?\s+on|uses?|is\s+in|is\s+at|is|are)\s+(.+?)[.!]?$/iu;

function parseFactSlot(raw: string): ParsedFactSlot | undefined {
  const trimmed = raw.trim();
  const hasLeadCue = EXPLICIT_UPDATE_LEAD_RE.test(trimmed);
  const cleaned = trimmed.replace(EXPLICIT_UPDATE_LEAD_RE, "");
  const m = FACT_SLOT_RE.exec(cleaned);
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  const subject = m[1].toLowerCase().replace(/\s+/gu, " ").trim();
  const verb = m[2].toLowerCase().replace(/\s+/gu, " ").trim();
  const value = m[3]
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[.!?。।]+$/u, "")
    .trim();
  const valueKind = classifyScalarValueKind(value);
  const purpose = extractPurposeScope(value);
  const isPlainValue =
    valueKind !== undefined ||
    (!NON_PLAIN_STATUS_VALUE_RE.test(value) && !SCHEDULE_OR_TRIGGER_VALUE_RE.test(value));

  if (verb === "is called" || verb === "is named") {
    return { subject, slot: "name", value, isExplicitUpdate: hasLeadCue, isPlainValue: true };
  }
  if (verb === "is written in") {
    return { subject, slot: "language", value, isExplicitUpdate: hasLeadCue, isPlainValue: true };
  }
  if (verb === "is owned by") {
    return { subject, slot: "owner", value, isExplicitUpdate: hasLeadCue, isPlainValue: true };
  }
  if (verb.startsWith("is hosted ") || verb.startsWith("is deployed ")) {
    return {
      subject,
      slot: "hosting",
      value,
      isExplicitUpdate: hasLeadCue,
      ...(valueKind !== undefined ? { valueKind } : {}),
      isPlainValue: true,
    };
  }
  if (verb.startsWith("is stored ")) {
    return { subject, slot: "storage", value, isExplicitUpdate: hasLeadCue, isPlainValue: true };
  }
  if (verb.startsWith("is moored ")) {
    return { subject, slot: "mooring", value, isExplicitUpdate: hasLeadCue, isPlainValue: true };
  }
  if (verb.endsWith(" port")) {
    return {
      subject,
      slot: "port-verb",
      value,
      isExplicitUpdate: hasLeadCue || verb.startsWith("now "),
      valueKind: "port",
      isPlainValue: true,
    };
  }
  if (verb === "lives in" || verb === "live in" || verb === "is in" || verb === "is located in") {
    return {
      subject,
      slot: "location-in",
      value,
      isExplicitUpdate: hasLeadCue,
      isPlainValue: true,
    };
  }
  if (verb === "lives at" || verb === "live at" || verb === "is at" || verb === "is located at") {
    return {
      subject,
      slot: "location-at",
      value,
      isExplicitUpdate: hasLeadCue,
      isPlainValue: true,
    };
  }
  if (verb === "is now in" || verb === "are now in") {
    return { subject, slot: "location-in", value, isExplicitUpdate: true, isPlainValue: true };
  }
  if (verb === "is now at" || verb === "are now at") {
    return { subject, slot: "location-at", value, isExplicitUpdate: true, isPlainValue: true };
  }
  if (verb === "moved to") {
    return {
      subject,
      slot:
        valueKind === "weekday" || valueKind === "calendar-date" ? "copula-value" : "location-in",
      value,
      isExplicitUpdate: true,
      ...(valueKind !== undefined ? { valueKind } : {}),
      isPlainValue: true,
    };
  }
  if (verb === "uses" || verb === "use" || verb === "now uses" || verb === "now use") {
    if (/^port\s+\d+/u.test(value)) {
      return {
        subject,
        slot: "port-verb",
        value,
        isExplicitUpdate: hasLeadCue || verb.startsWith("now "),
        valueKind: "port",
        isPlainValue: true,
      };
    }
    return {
      subject,
      slot: "uses",
      value,
      isExplicitUpdate: hasLeadCue || verb.startsWith("now "),
      ...(valueKind !== undefined ? { valueKind } : {}),
      isPlainValue,
      ...(purpose !== undefined ? { purpose } : {}),
    };
  }
  if (verb === "runs on" || verb === "run on" || verb === "now runs on" || verb === "now run on") {
    if (/^port\s+\d+/u.test(value)) {
      return {
        subject,
        slot: "port-verb",
        value,
        isExplicitUpdate: hasLeadCue || verb.startsWith("now "),
        valueKind: "port",
        isPlainValue: true,
      };
    }
    return {
      subject,
      slot: "runs-on",
      value,
      isExplicitUpdate: hasLeadCue || verb.startsWith("now "),
      ...(valueKind !== undefined ? { valueKind } : {}),
      isPlainValue,
      ...(purpose !== undefined ? { purpose } : {}),
    };
  }
  const isExplicitUpdate = hasLeadCue || verb === "is now" || verb === "are now";
  if (
    /^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+years?\s+old\b/iu.test(
      value,
    )
  ) {
    return { subject, slot: "age", value, isExplicitUpdate, isPlainValue: true };
  }
  if (/\bport$/u.test(subject) && /^\d{2,5}$/u.test(value)) {
    return {
      subject,
      slot: "port-attr",
      value,
      isExplicitUpdate,
      valueKind: "port",
      isPlainValue: true,
    };
  }
  return {
    subject,
    slot: "copula-value",
    value,
    isExplicitUpdate,
    ...(valueKind !== undefined ? { valueKind } : {}),
    isPlainValue,
    ...(purpose !== undefined ? { purpose } : {}),
  };
}

function extractPatternTokens(text: string, patterns: readonly RegExp[]): readonly string[] {
  const out = new Set<string>();
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      const tok = (m[1] ?? "").toLowerCase().trim();
      if (tok.length >= 2 && !AUTO_SUPERSEDE_STOP.has(tok)) out.add(tok);
    }
  }
  return [...out];
}

function containsWholeToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "iu").test(text);
}

function isExplicitlySavedRecord(record: MemoryRecord): boolean {
  const meta = ownField(record, "metadata");
  const via =
    meta !== undefined && meta !== null && typeof meta === "object"
      ? ownField(meta, "via")
      : undefined;
  return via !== "implicit-turn";
}

function leadActor(text: string): "we" | "i" | undefined {
  const body = text.trim().replace(EXPLICIT_UPDATE_LEAD_RE, "").toLowerCase();
  if (/^(?:we|our)\b/u.test(body)) return "we";
  if (/^(?:i|my)\b/u.test(body)) return "i";
  return undefined;
}

const PLAIN_ACTOR_USAGE_RE = /^(?:we|i)\s+(?:uses?|runs?\s+on|lives?\s+in)\b/iu;

/**
 * Identify live prior user-facts in the same tenancy that `newContent` explicitly updates or
 * replaces on the same single-valued slot, without ever dropping coexisting distinct facts about
 * the same entity or different entities sharing generic nouns.
 */
export function findAutoSupersededFactIds(
  existingRecords: readonly MemoryRecord[],
  newContent: string,
  tenancy: {
    readonly scope: MemoryRecord["scope"];
    readonly workspaceId?: string;
    readonly ownerId?: string;
    readonly agentId?: string;
    readonly allowSupersedeExplicit?: boolean;
  },
): string[] {
  const cleaned = newContent.trim();
  if (cleaned.length === 0) return [];
  const tWorkspaceId = ownField(tenancy, "workspaceId");
  const tOwnerId = ownField(tenancy, "ownerId");
  const tAgentId = ownField(tenancy, "agentId");
  const allowSupersedeExplicit = ownField(tenancy, "allowSupersedeExplicit") !== false;

  const sameTenant = existingRecords.filter(
    (r) =>
      isUserFactRecord(r) &&
      ownField(r, "scope") === tenancy.scope &&
      (tenancy.scope === "user"
        ? ownField(r, "ownerId") === tOwnerId
        : ownField(r, "workspaceId") === tWorkspaceId && ownField(r, "ownerId") === tOwnerId) &&
      ownField(r, "agentId") === tAgentId,
  );
  if (sameTenant.length === 0) return [];
  const alreadySuperseded = opSupersededMemoryIds(sameTenant);
  const live = sameTenant.filter(
    (r) => !alreadySuperseded.has(r.id) && !isSameText(r.content, cleaned),
  );
  if (live.length === 0) return [];

  const bodyNoLead = cleaned.replace(EXPLICIT_UPDATE_LEAD_RE, "");
  const transMatch = EXPLICIT_TRANSITION_CLAUSE_RE.exec(bodyNoLead);
  const transSubject = transMatch?.[1]?.toLowerCase().replace(/\s+/gu, " ").trim();
  const transMovedObj = transMatch?.[2]?.toLowerCase().replace(/\s+/gu, " ").trim() ?? "";
  const transOldVal = transMatch?.[3]?.toLowerCase().trim();
  const transMovedTerms =
    transMovedObj.length > 0 ? [...supersessionSubjectTerms(transMovedObj)] : [];

  const noLongerOldValues = extractPatternTokens(cleaned, EXPLICIT_NO_LONGER_PATTERNS);
  const contrastOldValues = extractPatternTokens(cleaned, EXPLICIT_CONTRAST_OLD_PATTERNS);
  const newTerms = supersessionSubjectTerms(cleaned);
  const newSlot = parseFactSlot(cleaned);
  const newPurpose = extractPurposeScope(cleaned);
  const newActor = leadActor(cleaned);
  const matched = new Set<string>();

  for (const older of live) {
    if (!allowSupersedeExplicit && isExplicitlySavedRecord(older)) {
      continue;
    }

    const oldBodyNoLead = older.content.trim().replace(EXPLICIT_UPDATE_LEAD_RE, "");
    const oldTerms = supersessionSubjectTerms(older.content);
    const oldSlot = parseFactSlot(older.content);
    const oldPurpose = extractPurposeScope(older.content);
    const sameParsedSubject =
      newSlot !== undefined && oldSlot !== undefined && newSlot.subject === oldSlot.subject;

    if (transOldVal !== undefined && containsWholeToken(older.content, transOldVal)) {
      const movedObjOk =
        transMovedTerms.length === 0 ||
        transMovedTerms.every((term) => containsWholeToken(older.content, term));
      const purposeConflict =
        (newPurpose !== undefined && newPurpose !== oldPurpose) ||
        (oldPurpose !== undefined &&
          transMovedTerms.length > 0 &&
          !containsWholeToken(transMovedObj, oldPurpose));
      if (movedObjOk && !purposeConflict) {
        const isBareActor = transSubject === "we" || transSubject === "i";
        const normalizedMovedObj = transMovedObj
          .replace(/^(?:the|our|my|their|his|her)\s+/u, "")
          .trim();
        const exactSubjectMatch =
          oldSlot !== undefined &&
          ((transSubject !== undefined && transSubject === oldSlot.subject) ||
            (isBareActor &&
              normalizedMovedObj.length > 0 &&
              normalizedMovedObj === oldSlot.subject));
        const bareActorUsageMatch =
          isBareActor &&
          newActor !== undefined &&
          newActor === leadActor(older.content) &&
          PLAIN_ACTOR_USAGE_RE.test(oldBodyNoLead);
        if (exactSubjectMatch || bareActorUsageMatch) {
          matched.add(older.id);
          continue;
        }
      }
    }

    if (
      noLongerOldValues.length > 0 &&
      noLongerOldValues.some((val) => containsWholeToken(older.content, val))
    ) {
      let sharedSubject = 0;
      for (const term of oldTerms) {
        if (newTerms.has(term) && !noLongerOldValues.includes(term)) sharedSubject += 1;
      }
      if (sharedSubject >= 1 || sameParsedSubject) {
        matched.add(older.id);
        continue;
      }
    }

    if (
      contrastOldValues.length > 0 &&
      contrastOldValues.some((val) => containsWholeToken(older.content, val))
    ) {
      let sharedSubject = 0;
      for (const term of oldTerms) {
        if (newTerms.has(term) && !contrastOldValues.includes(term)) sharedSubject += 1;
      }
      const purposeConflict = newPurpose !== undefined && newPurpose !== oldPurpose;
      if (!purposeConflict && (sharedSubject >= 1 || sameParsedSubject)) {
        matched.add(older.id);
        continue;
      }
    }

    if (!sameParsedSubject || newSlot === undefined || oldSlot === undefined) continue;

    if (newSlot.purpose !== oldSlot.purpose) continue;

    if (
      newSlot.slot === oldSlot.slot &&
      (newSlot.slot === "name" || newSlot.slot === "age" || newSlot.slot === "port-attr")
    ) {
      matched.add(older.id);
      continue;
    }

    if (newSlot.slot === "port-verb" && oldSlot.slot === "port-verb") {
      if (newSlot.isExplicitUpdate) matched.add(older.id);
      continue;
    }

    if (newSlot.slot === "location-in" && oldSlot.slot === "location-in") {
      const bothNonAddress =
        !STREET_ADDRESS_RE.test(newSlot.value) && !STREET_ADDRESS_RE.test(oldSlot.value);
      const isPersonal =
        PERSONAL_SUBJECT_RE.test(newSlot.subject) ||
        PERSONAL_SUBJECT_RE.test(cleaned.split(/\s+/u).slice(0, 2).join(" ").toLowerCase());
      if (bothNonAddress && (newSlot.isExplicitUpdate || isPersonal)) {
        matched.add(older.id);
      }
      continue;
    }

    if (
      newSlot.valueKind !== undefined &&
      newSlot.valueKind !== "port" &&
      newSlot.valueKind === oldSlot.valueKind
    ) {
      matched.add(older.id);
      continue;
    }

    if (
      newSlot.isExplicitUpdate &&
      newSlot.slot === oldSlot.slot &&
      newSlot.isPlainValue &&
      oldSlot.isPlainValue
    ) {
      matched.add(older.id);
    }
  }
  return [...matched];
}

/**
 * Suppresses TrajectDB turns and deletes LivingMemory episode notes carrying superseded v1 facts
 * so stale facts cannot be resurrected into the prompt after being replaced by v2.
 */
export async function suppressSupersededFactArtifacts(
  store: MemoryStore,
  olderTexts: readonly string[],
): Promise<void> {
  if (olderTexts.length === 0) return;
  try {
    opKeepTurnsOut(store, turnsOfFacts(olderTexts, undefined, []));
  } catch {
    // Best-effort trajectory suppression.
  }
  try {
    const all = await store.list();
    for (const rec of all) {
      if (isUserFactRecord(rec)) continue;
      const isEpisode =
        rec.tags.includes("episode") ||
        rec.tags.includes("action_episode") ||
        rec.tags.includes("living_memory") ||
        rec.content.startsWith("Task [");
      if (!isEpisode) continue;
      if (olderTexts.some((older) => carriesFact(rec.content, older))) {
        await store.delete(rec.id).catch(() => false);
      }
    }
  } catch {
    // Best-effort episode cleanup.
  }
}
