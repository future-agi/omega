/**
 * Lossless Raw-Session Recall & Calendar-Arithmetic Tools (`createRawSessionTools`).
 *
 * Provides deterministic, zero-LLM tools over raw conversation transcripts:
 *   - `search_raw_sessions`: ranked keyword/phrase search across turns with opaque session IDs.
 *   - `read_session`: lossless turn-by-turn transcript reader with timestamps.
 *   - `calc_dates_and_counts`: deterministic date arithmetic and counting anchored to the
 *     conversation's latest session timestamp (or an explicit `anchorTimestamp`).
 */

export interface RawSessionTurn {
  readonly role: string;
  readonly content: string;
  readonly timestamp?: string;
}

export interface RawSessionRecord {
  readonly sessionId: string;
  readonly timestamp?: string;
  readonly turns: readonly RawSessionTurn[];
}

export interface RawSessionSearchParams {
  readonly query: string;
  readonly limit?: number;
  readonly role?: string;
  readonly after?: string;
  readonly before?: string;
}

export interface RawSessionSearchMatch {
  readonly sessionId: string;
  readonly sessionTimestamp?: string | undefined;
  readonly turnIndex: number;
  readonly role: string;
  readonly turnTimestamp?: string | undefined;
  readonly score: number;
  readonly snippet: string;
}

export interface ReadSessionParams {
  readonly sessionId: string;
  readonly startTurn?: number;
  readonly endTurn?: number;
}

export interface ReadSessionResult {
  readonly found: boolean;
  readonly sessionId: string;
  readonly sessionTimestamp?: string | undefined;
  readonly totalTurns: number;
  readonly turns: readonly (RawSessionTurn & { readonly turnIndex: number })[];
}

export interface CalcDatesAndCountsParams {
  readonly anchorTimestamp?: string;
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly addDays?: number;
  readonly items?: readonly string[];
}

export interface CalcDatesAndCountsResult {
  readonly anchorDateUtc?: string | undefined;
  readonly shiftedDateUtc?: string | undefined;
  readonly daysBetween?: number | undefined;
  readonly itemCount?: number | undefined;
  readonly uniqueItemCount?: number | undefined;
}

export interface RawSessionTools {
  readonly latestSessionTimestamp?: string | undefined;
  search_raw_sessions(params: RawSessionSearchParams): readonly RawSessionSearchMatch[];
  read_session(params: ReadSessionParams): ReadSessionResult;
  calc_dates_and_counts(params: CalcDatesAndCountsParams): CalcDatesAndCountsResult;
}

function parseUtcMs(ts?: string): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

function toUtcDateIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_]+/g)
    .filter((t) => t.length >= 2);
}

export function createRawSessionTools(sessions: readonly RawSessionRecord[]): RawSessionTools {
  const byId = new Map<string, RawSessionRecord>();
  let latestMs: number | undefined;
  let latestTs: string | undefined;

  for (const s of sessions) {
    byId.set(s.sessionId, s);
    const sMs = parseUtcMs(s.timestamp);
    if (sMs !== undefined && (latestMs === undefined || sMs > latestMs)) {
      latestMs = sMs;
      latestTs = s.timestamp;
    }
    for (const turn of s.turns) {
      const tMs = parseUtcMs(turn.timestamp);
      if (tMs !== undefined && (latestMs === undefined || tMs > latestMs)) {
        latestMs = tMs;
        latestTs = turn.timestamp;
      }
    }
  }

  return {
    latestSessionTimestamp: latestTs,

    search_raw_sessions(params: RawSessionSearchParams): readonly RawSessionSearchMatch[] {
      const limit = Math.max(1, params.limit ?? 10);
      const qLower = params.query.trim().toLowerCase();
      const qTokens = Array.from(new Set(tokenizeQuery(params.query)));
      const afterMs = parseUtcMs(params.after);
      const beforeMs = parseUtcMs(params.before);
      const roleFilter = params.role?.trim().toLowerCase();

      const matches: RawSessionSearchMatch[] = [];
      for (const s of sessions) {
        const sMs = parseUtcMs(s.timestamp);
        for (let i = 0; i < s.turns.length; i += 1) {
          const turn = s.turns[i]!;
          if (roleFilter && turn.role.toLowerCase() !== roleFilter) continue;
          const effMs = parseUtcMs(turn.timestamp) ?? sMs;
          if (afterMs !== undefined && effMs !== undefined && effMs < afterMs) continue;
          if (beforeMs !== undefined && effMs !== undefined && effMs > beforeMs) continue;

          const textLower = turn.content.toLowerCase();
          let score = 0;
          if (qLower.length > 0 && textLower.includes(qLower)) {
            score += 2.0;
          }
          if (qTokens.length > 0) {
            let hits = 0;
            for (const tok of qTokens) {
              if (textLower.includes(tok)) hits += 1;
            }
            score += hits / qTokens.length;
          }
          if (score > 0) {
            const snippet = turn.content.length <= 280 ? turn.content : `${turn.content.slice(0, 277)}...`;
            matches.push({
              sessionId: s.sessionId,
              sessionTimestamp: s.timestamp,
              turnIndex: i,
              role: turn.role,
              turnTimestamp: turn.timestamp,
              score,
              snippet,
            });
          }
        }
      }

      matches.sort((a, b) => b.score - a.score || a.sessionId.localeCompare(b.sessionId) || a.turnIndex - b.turnIndex);
      return matches.slice(0, limit);
    },

    read_session(params: ReadSessionParams): ReadSessionResult {
      const s = byId.get(params.sessionId);
      if (!s) {
        return { found: false, sessionId: params.sessionId, totalTurns: 0, turns: [] };
      }
      const start = Math.max(0, params.startTurn ?? 0);
      const end = Math.min(s.turns.length, params.endTurn ?? s.turns.length);
      const turns = s.turns.slice(start, end).map((t, offset) => ({
        ...t,
        turnIndex: start + offset,
      }));
      return {
        found: true,
        sessionId: s.sessionId,
        sessionTimestamp: s.timestamp,
        totalTurns: s.turns.length,
        turns,
      };
    },

    calc_dates_and_counts(params: CalcDatesAndCountsParams): CalcDatesAndCountsResult {
      const anchorMs = parseUtcMs(params.anchorTimestamp) ?? latestMs;
      const fromMs = parseUtcMs(params.fromDate) ?? anchorMs;
      const toMs = parseUtcMs(params.toDate);
      const MS_PER_DAY = 86_400_000;

      const anchorDateUtc = anchorMs !== undefined ? toUtcDateIso(anchorMs) : undefined;
      const shiftedDateUtc =
        fromMs !== undefined && params.addDays !== undefined
          ? toUtcDateIso(fromMs + params.addDays * MS_PER_DAY)
          : undefined;
      const daysBetween =
        fromMs !== undefined && toMs !== undefined
          ? Math.round((toMs - fromMs) / MS_PER_DAY)
          : undefined;

      const itemCount = params.items ? params.items.length : undefined;
      const uniqueItemCount = params.items
        ? new Set(params.items.map((x) => x.trim().toLowerCase()).filter(Boolean)).size
        : undefined;

      return {
        anchorDateUtc,
        shiftedDateUtc,
        daysBetween,
        itemCount,
        uniqueItemCount,
      };
    },
  };
}
