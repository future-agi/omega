/**
 * Temporal source resolution helpers for historical ("as of YYYY") queries.
 *
 * Extracts explicit historical cutoffs from prompts and constructs deterministic
 * MediaWiki revision API URLs (`rvstart`) and Wayback Machine CDX / raw (`id_`)
 * snapshot URLs to eliminate temporal drift against live web/Wikipedia pages.
 */

export interface TemporalCutoff {
  /** ISO-8601 UTC cutoff timestamp (e.g. "2023-05-30T23:59:59Z"). */
  readonly isoTimestamp: string;
  /** 14-digit Wayback Machine timestamp (e.g. "20230530235959"). */
  readonly waybackTimestamp: string;
  /** Matched date phrase from the input text. */
  readonly matchedPhrase: string;
}

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function buildCutoff(year: number, month: number, day: number, matchedPhrase: string): TemporalCutoff | undefined {
  if (!Number.isSafeInteger(year) || year < 1990 || year > 2100) return undefined;
  if (month < 1 || month > 12) return undefined;
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) return undefined;
  const y = String(year);
  const m = pad2(month);
  const d = pad2(day);
  return {
    isoTimestamp: `${y}-${m}-${d}T23:59:59Z`,
    waybackTimestamp: `${y}${m}${d}235959`,
    matchedPhrase,
  };
}

/**
 * Normalizes an explicit `as_of_date` parameter ("YYYY-MM-DD", "YYYY-MM", "YYYY",
 * or "Month DD, YYYY") into a TemporalCutoff.
 */
export function normalizeTemporalDate(rawDate: string): TemporalCutoff | undefined {
  const s = String(rawDate ?? "").trim();
  if (s.length === 0) return undefined;

  const isoFull = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})Z)?$/u.exec(s);
  if (isoFull !== null) {
    const y = Number.parseInt(isoFull[1]!, 10);
    const m = Number.parseInt(isoFull[2]!, 10);
    const d = Number.parseInt(isoFull[3]!, 10);
    if (isoFull[4] !== undefined && isoFull[5] !== undefined && isoFull[6] !== undefined) {
      const base = buildCutoff(y, m, d, s);
      if (base === undefined) return undefined;
      return {
        isoTimestamp: `${isoFull[1]}-${isoFull[2]}-${isoFull[3]}T${isoFull[4]}:${isoFull[5]}:${isoFull[6]}Z`,
        waybackTimestamp: `${isoFull[1]}${isoFull[2]}${isoFull[3]}${isoFull[4]}${isoFull[5]}${isoFull[6]}`,
        matchedPhrase: s,
      };
    }
    return buildCutoff(y, m, d, s);
  }

  const isoYearMonth = /^(\d{4})-(\d{2})$/u.exec(s);
  if (isoYearMonth !== null) {
    const y = Number.parseInt(isoYearMonth[1]!, 10);
    const m = Number.parseInt(isoYearMonth[2]!, 10);
    return buildCutoff(y, m, daysInMonth(y, m), s);
  }

  const isoYear = /^(\d{4})$/u.exec(s);
  if (isoYear !== null) {
    const y = Number.parseInt(isoYear[1]!, 10);
    return buildCutoff(y, 12, 31, s);
  }

  const mdy =
    /^(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,\s*|\s+)(\d{4})$/iu.exec(
      s,
    );
  if (mdy !== null) {
    const m = MONTHS[mdy[1]!.toLowerCase()];
    const d = Number.parseInt(mdy[2]!, 10);
    const y = Number.parseInt(mdy[3]!, 10);
    if (m !== undefined) return buildCutoff(y, m, d, s);
  }

  const dmy =
    /^(\d{1,2})(?:st|nd|rd|th)?\s+(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?(?:,\s*|\s+)(\d{4})$/iu.exec(
      s,
    );
  if (dmy !== null) {
    const d = Number.parseInt(dmy[1]!, 10);
    const m = MONTHS[dmy[2]!.toLowerCase()];
    const y = Number.parseInt(dmy[3]!, 10);
    if (m !== undefined) return buildCutoff(y, m, d, s);
  }

  const my =
    /^(January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec)\.?\s+(\d{4})$/iu.exec(
      s,
    );
  if (my !== null) {
    const m = MONTHS[my[1]!.toLowerCase()];
    const y = Number.parseInt(my[2]!, 10);
    if (m !== undefined) return buildCutoff(y, m, daysInMonth(y, m), s);
  }

  return undefined;
}

const MONTH_PATTERN =
  "January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sept|Sep|October|Oct|November|Nov|December|Dec";

const TEMPORAL_ISO_RE = new RegExp(
  `\\b(?:as\\s+of|prior\\s+to|before|through|until|by|at\\s+the\\s+end\\s+of|revision\\s+date)\\s+(\\d{4}-\\d{2}-\\d{2})\\b`,
  "iu",
);
const TEMPORAL_MDY_RE = new RegExp(
  `\\b(?:as\\s+of|prior\\s+to|before|through|until|by|on)\\s+((?:${MONTH_PATTERN})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,\\s*|\\s+)\\d{4})\\b`,
  "iu",
);
const TEMPORAL_DMY_RE = new RegExp(
  `\\b(?:as\\s+of|prior\\s+to|before|through|until|by|on)\\s+(\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_PATTERN})\\.?(?:,\\s*|\\s+)\\d{4})\\b`,
  "iu",
);
const TEMPORAL_MY_RE = new RegExp(
  `\\b(?:as\\s+of|prior\\s+to|before|through|until|by|in)\\s+((?:${MONTH_PATTERN})\\.?\\s+\\d{4})\\b`,
  "iu",
);
const TEMPORAL_END_YEAR_RE =
  /\b(?:at\s+the\s+end\s+of|by\s+the\s+end\s+of|through\s+the\s+end\s+of|as\s+of\s+(?:the\s+end\s+of\s+)?)\s*(\d{4})\b/iu;

/** Extracts an explicit historical temporal cutoff from a natural-language prompt. */
export function extractTemporalCutoff(prompt: string): TemporalCutoff | undefined {
  const text = String(prompt ?? "");
  for (const re of [TEMPORAL_ISO_RE, TEMPORAL_MDY_RE, TEMPORAL_DMY_RE, TEMPORAL_MY_RE]) {
    const m = re.exec(text);
    if (m?.[1] !== undefined) {
      const cutoff = normalizeTemporalDate(m[1]);
      if (cutoff !== undefined) {
        return { ...cutoff, matchedPhrase: m[0] };
      }
    }
  }
  const endYear = TEMPORAL_END_YEAR_RE.exec(text);
  if (endYear?.[1] !== undefined) {
    const cutoff = normalizeTemporalDate(endYear[1]);
    if (cutoff !== undefined) {
      return { ...cutoff, matchedPhrase: endYear[0] };
    }
  }
  return undefined;
}

/** Builds a MediaWiki Action API URL for the latest revision on or before `cutoffIso`. */
export function buildMediaWikiRevisionUrl(
  title: string,
  cutoffIso: string,
  language = "en",
): string {
  const lang = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(language) ? language : "en";
  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  url.searchParams.set("redirects", "1");
  url.searchParams.set("prop", "revisions|info");
  url.searchParams.set("inprop", "url");
  url.searchParams.set("rvslots", "main");
  url.searchParams.set("rvprop", "ids|timestamp|content");
  url.searchParams.set("rvstart", cutoffIso);
  url.searchParams.set("rvlimit", "1");
  url.searchParams.set("titles", title);
  return url.toString();
}

/** Builds a Wayback Machine CDX API URL for the latest HTTP 200 capture on or before `waybackTimestamp`. */
export function buildWaybackCdxUrl(targetUrl: string, waybackTimestamp: string): string {
  const url = new URL("https://web.archive.org/cdx/search/cdx");
  url.searchParams.set("url", targetUrl);
  url.searchParams.set("to", waybackTimestamp);
  url.searchParams.set("output", "json");
  url.searchParams.set("limit", "-1");
  url.searchParams.set("filter", "statuscode:200");
  return url.toString();
}

/** Builds a Wayback Machine raw (`id_`) snapshot URL for a given 14-digit timestamp and original URL. */
export function buildWaybackRawUrl(timestamp: string, originalUrl: string): string {
  const cleanTs = timestamp.replace(/[^0-9]/gu, "");
  return `https://web.archive.org/web/${cleanTs}id_/${originalUrl}`;
}
