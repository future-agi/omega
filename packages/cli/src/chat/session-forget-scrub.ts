/**
 * Lazy-loaded safe JSON session-store scrubber for confirmed `/forget` erasure (R6 P0-1 & P2-2).
 * Scrubs ONLY exact whole forgotten fact texts inside message/preview text fields while keeping
 * structural JSON keys (`role`, `id`, `sessionId`, `createdAt`, `updatedAt`, `chatSavedAt`, `type`)
 * untouched and preserving `0o600` permissions and DurableRunStore consistency.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DurableRunStore, JsonObject } from "@omega/core";

const SCRUBBABLE_SESSION_TEXT_KEYS: ReadonlySet<string> = new Set([
  "content",
  "text",
  "preview",
  "chatPreview",
  "finalOutput",
  "title",
  "summary",
  "input",
  "output",
]);

function buildWholeFactMatchers(erasedFacts: readonly string[]): readonly RegExp[] {
  const seen = new Set<string>();
  const rawNeedles: string[] = [];
  for (const fact of erasedFacts) {
    const collapsed = fact.replace(/\s+/gu, " ").trim();
    const candidates = [collapsed, collapsed.replace(/[.!?。।]+$/u, "").trim()];
    for (const candidate of candidates) {
      const words = candidate.split(/\s+/u).filter((w) => w.length > 0);
      if (candidate.length < 8 && words.length < 2) continue;
      if (candidate.length < 6) continue;
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rawNeedles.push(candidate);
    }
  }
  rawNeedles.sort((a, b) => b.length - a.length);
  return rawNeedles.map((needle) => {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
    return new RegExp(escaped, "giu");
  });
}

import { regExpExec, regExpTest } from "../own-fields.js";

function replaceAllRegExp(
  text: string,
  re: RegExp,
  replacement: string,
): { readonly next: string; readonly changed: boolean } {
  re.lastIndex = 0;
  let out = "";
  let pos = 0;
  let changed = false;
  for (;;) {
    const m = regExpExec(re, text);
    if (m === null) break;
    out += text.slice(pos, m.index) + replacement;
    pos = m.index + Math.max(1, m[0].length);
    if (m[0].length === 0) re.lastIndex = pos;
    changed = true;
  }
  return changed ? { next: out + text.slice(pos), changed: true } : { next: text, changed: false };
}

function scrubStringWithWholeFacts(
  text: string,
  matchers: readonly RegExp[],
): { readonly next: string; readonly changed: boolean } {
  let cur = text;
  let changed = false;
  for (const re of matchers) {
    const res = replaceAllRegExp(cur, re, "[forgotten]");
    if (res.changed) {
      cur = res.next;
      changed = true;
    }
  }
  return { next: cur, changed };
}

function scrubSessionJsonValue(
  value: unknown,
  matchers: readonly RegExp[],
  insideAllowedTextField = false,
): { readonly next: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    if (!insideAllowedTextField) return { next: value, changed: false };
    return scrubStringWithWholeFacts(value, matchers);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = scrubSessionJsonValue(item, matchers, insideAllowedTextField);
      if (res.changed) changed = true;
      return res.next;
    });
    return { next: changed ? next : value, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = (value as Record<string, unknown>)[key];
      const allowChildText = SCRUBBABLE_SESSION_TEXT_KEYS.has(key);
      const res = scrubSessionJsonValue(child, matchers, allowChildText);
      if (res.changed) changed = true;
      out[key] = res.next;
    }
    return { next: changed ? out : value, changed };
  }
  return { next: value, changed: false };
}

export async function scrubForgottenFactsFromSessionStoreImpl(
  sessionStorePath: string,
  erasedFacts: readonly string[],
  _query?: string,
  sessionStore?: DurableRunStore,
): Promise<number> {
  const matchers = buildWholeFactMatchers(erasedFacts);
  if (matchers.length === 0) return 0;

  if (sessionStore !== undefined) {
    let modified = 0;
    try {
      const records = await sessionStore.list();
      for (const record of records) {
        const inputRes =
          record.input !== undefined
            ? scrubSessionJsonValue(record.input, matchers, false)
            : { next: undefined, changed: false };
        const metaRes =
          record.metadata !== undefined
            ? scrubSessionJsonValue(record.metadata, matchers, false)
            : { next: undefined, changed: false };
        const outputRes =
          record.output !== undefined
            ? scrubSessionJsonValue(record.output, matchers, typeof record.output === "string")
            : { next: undefined, changed: false };
        if (!inputRes.changed && !metaRes.changed && !outputRes.changed) continue;
        await sessionStore.update(record.id, {
          ...(inputRes.changed && inputRes.next !== undefined && typeof inputRes.next === "object"
            ? { input: inputRes.next as NonNullable<typeof record.input> }
            : {}),
          ...(metaRes.changed && metaRes.next !== undefined && typeof metaRes.next === "object"
            ? { metadata: metaRes.next as JsonObject }
            : {}),
          ...(outputRes.changed && outputRes.next !== undefined
            ? { output: outputRes.next as NonNullable<typeof record.output> }
            : {}),
        });
        modified += 1;
      }
      return modified;
    } catch {
      // Fall through to atomic 0o600 file scrub only if store API fails.
    }
  }

  const files: string[] = [];
  const isV2Dir =
    existsSync(sessionStorePath) &&
    (() => {
      try {
        return statSync(sessionStorePath).isDirectory();
      } catch {
        return false;
      }
    })();
  if (existsSync(sessionStorePath) && !isV2Dir) files.push(sessionStorePath);
  const v2Dir = isV2Dir
    ? sessionStorePath
    : path.join(path.dirname(sessionStorePath), "chat-sessions.v2");
  const idxFile = path.join(v2Dir, "index.json");
  if (existsSync(idxFile)) files.push(idxFile);
  const recDir = path.join(v2Dir, "records");
  if (existsSync(recDir)) {
    try {
      for (const entry of readdirSync(recDir)) {
        if (entry.endsWith(".json")) files.push(path.join(recDir, entry));
      }
    } catch {
      // Best-effort directory scan.
    }
  }

  let modified = 0;
  for (const file of files) {
    try {
      const raw = readFileSync(file, "utf8");
      if (
        !matchers.some((re) => {
          re.lastIndex = 0;
          return re.test(raw);
        })
      )
        continue;
      const parsed: unknown = JSON.parse(raw);
      const { next, changed } = scrubSessionJsonValue(parsed, matchers, false);
      if (!changed) continue;
      const tmp = `${file}.forget.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Best-effort mode hardening.
      }
      renameSync(tmp, file);
      modified += 1;
    } catch {
      // Never corrupt a session file on partial/non-JSON state.
    }
  }
  return modified;
}

import { scrubInputHistoryFile, tuiInputHistoryFilePath } from "./tui/input-history-store.js";

export async function scrubAfterConfirmedForgetImpl(
  sessionStorePath: string,
  env: NodeJS.ProcessEnv,
  erasedContents: readonly string[],
  query: string,
  sessionStore: DurableRunStore | undefined,
): Promise<void> {
  scrubInputHistoryFile(tuiInputHistoryFilePath(env), erasedContents, query);
  await scrubForgottenFactsFromSessionStoreImpl(
    sessionStorePath,
    erasedContents,
    query,
    sessionStore,
  );
}
