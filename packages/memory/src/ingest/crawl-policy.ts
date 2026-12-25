/**
 * CRAWL POLICY — which URLs a crawl may visit, and what a URL's stable identity is.
 *
 * Separated from the crawler itself because every rule here is a decision that has to be
 * inspectable and testable on its own. A crawler whose scope rules live inline in its loop is a
 * crawler whose scope rules are only ever tested by crawling something.
 *
 * Three jobs, in the order they bite:
 *
 *  1. **Identity.** Two URLs that fetch the same page must produce the SAME key, or a re-sync
 *     writes the page twice and the store slowly fills with duplicates that all cite different
 *     "sources". Tracking parameters are the usual culprit — `?utm_source=newsletter` changes
 *     nothing about the content and everything about the string.
 *  2. **Scope.** A crawl that follows every link is a crawl that leaves the customer's site,
 *     ingests a vendor's marketing page, and stores it under the customer's tenancy with a
 *     provenance chain that says they asked for it. Host allow-listing is default-deny.
 *  3. **Permission.** `robots.txt` is honoured. Not because a remote can enforce it, but because a
 *     product that ingests what it was asked not to is one complaint away from being the reason a
 *     customer's IP range is blocked.
 */

/** Query parameters that never change what a page says. Dropped when normalizing identity. */
const TRACKING_PARAMS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "gclid", "fbclid", "msclkid", "mc_cid", "mc_eid", "ref", "referrer", "_ga", "igshid", "yclid"
];

/**
 * The canonical identity of a crawl URL.
 *
 * Lowercased host, no fragment, no tracking parameters, remaining query sorted, default port
 * removed. The fragment goes because `#section-2` is a position within a page this layer already
 * segments by heading — keeping it would store the same page once per anchor a site links to.
 *
 * Returns `undefined` for anything that is not an absolute http(s) URL, which is how `mailto:`,
 * `javascript:` and a malformed href are refused without a try/catch at every call site.
 */
export function normalizeCrawlUrl(raw: string, base?: string): string | undefined {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return undefined;
  }
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
    url.port = "";
  }
  const kept: [string, string][] = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!TRACKING_PARAMS.includes(key.toLowerCase())) {
      kept.push([key, value]);
    }
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  url.search = "";
  for (const [key, value] of kept) {
    url.searchParams.append(key, value);
  }
  return url.toString();
}

/** Longer addresses are not followed: most web servers refuse them. */
export const MAX_LINK_CHARS = 8_192;

/** The most characters of addresses taken from one page; a longer address counts as {@link MAX_LINK_CHARS}. */
export const MAX_PAGE_LINK_CHARS = 4_000_000;

/** Every absolute http(s) link on a page, normalized and de-duplicated, in document order. */
export function extractCrawlLinks(html: string, baseUrl: string): string[] {
  return [...crawlLinks(html, baseUrl)].filter((link) => link !== undefined);
}

/** One step for each anchor of a page: its link, or undefined when it has none or an earlier one had the same. */
export function* crawlLinks(html: string, baseUrl: string): Generator<string | undefined, void> {
  // Read from the RAW html, deliberately. The sanitizer deletes nav and footers because they must
  // never become MEMORY — but they are exactly where a site publishes its own map, so discovery
  // reads before the delete and storage reads after it. Conflating the two either loses the site or
  // stores its menu.
  const seen = new Set<string>();
  let taken = 0;
  const anchor = /<a\b(?<!<a\b[^>]*?<a)(?=[^>]*>)[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>/gi;
  for (let match = anchor.exec(html); match !== null; match = anchor.exec(html)) {
    const href = match[1] ?? match[2] ?? match[3] ?? "";
    const normalized = href.length === 0 ? undefined : normalizeCrawlUrl(href, baseUrl);
    if (normalized === undefined || seen.has(normalized)) {
      yield undefined;
      continue;
    }
    taken += Math.min(normalized.length, MAX_LINK_CHARS);
    if (taken > MAX_PAGE_LINK_CHARS) {
      return;
    }
    seen.add(normalized);
    yield normalized;
  }
}

/** The part of a robots.txt that is read, up to the end of a line: 512 KiB (RFC 9309 asks for at least 500). */
export const MAX_ROBOTS_CHARS = 524_288;

/** One `Allow`/`Disallow` rule from a robots.txt group. */
interface RobotsRule {
  readonly allow: boolean;
  readonly path: string;
}

/** A parsed robots.txt, resolved for ONE user agent. */
export interface RobotsPolicy {
  /** The allow and disallow path rules that apply to this user agent, in file order. */
  readonly rules: readonly RobotsRule[];
  /** Crawl-delay in ms, when the site declared one. */
  readonly crawlDelayMs?: number;
  /**
   * The robots.txt user-agent group whose rules apply: the longest group name contained in the crawler's user
   * agent, or `*` when none matches.
   */
  readonly matchedAgent: string;
}

/**
 * Parse robots.txt for one agent.
 *
 * Group selection follows the de-facto standard: the most specific matching `User-agent` wins, and
 * `*` is the fallback. A file we cannot fetch is NOT parsed here — the caller decides, and the
 * crawler's decision is to proceed, because treating an unreachable robots.txt as "deny everything"
 * makes any transient 500 look like a site that refused us.
 */
export function parseRobots(text: string, userAgent: string): RobotsPolicy {
  const agent = userAgent.toLowerCase();
  const fields: { readonly name: string; readonly value: string }[] = [];
  const read = text.length > MAX_ROBOTS_CHARS ? text.slice(0, text.lastIndexOf("\n", MAX_ROBOTS_CHARS) + 1) : text;
  for (const rawLine of read.split(/\r?\n/)) {
    const line = rawLine.split("#")[0]?.trim() ?? "";
    const colon = line.indexOf(":");
    if (colon !== -1) {
      fields.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
    }
  }

  // Which group speaks to us comes first: only its rules, and the `*` group's delay, are kept below.
  let matched = "*";
  let best = -1;
  for (const { name, value } of fields) {
    const group = name === "user-agent" ? value.toLowerCase() : "*";
    if (group !== "*" && group.length > best && agent.includes(group)) {
      matched = group;
      best = group.length;
    }
  }

  // Each rule once: a rule a file repeats says nothing new.
  const rules = new Map<string, RobotsRule>();
  const delays = new Map<string, number>();
  const currentGroups = new Set<string>();
  let sawRuleForCurrent = false;
  for (const { name, value } of fields) {
    if (name === "user-agent") {
      // A run of consecutive User-agent lines shares one rule block; a User-agent line AFTER a rule
      // starts a new block. Getting this wrong merges an unrelated group's Disallow into ours.
      if (sawRuleForCurrent) {
        currentGroups.clear();
        sawRuleForCurrent = false;
      }
      const group = value.toLowerCase();
      if (group === matched || group === "*") {
        currentGroups.add(group);
      }
    } else if (name === "allow" || name === "disallow") {
      sawRuleForCurrent = true;
      const key = `${name} ${value}`;
      if (currentGroups.has(matched) && !rules.has(key)) {
        rules.set(key, { allow: name === "allow", path: value });
      }
    } else if (name === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        for (const group of currentGroups) {
          delays.set(group, seconds * 1000);
        }
      }
    }
  }
  const delay = delays.get(matched) ?? delays.get("*");
  return {
    rules: [...rules.values()],
    ...(delay !== undefined ? { crawlDelayMs: delay } : {}),
    matchedAgent: matched
  };
}

/**
 * Does a robots path pattern match this path? `*` stands for any characters, a `$` at the end for the end of the path.
 * Each piece between two stars is taken at its first place after the piece before it.
 */
function robotsPathMatches(pattern: string, path: string): boolean {
  if (pattern.length === 0) {
    return false;
  }
  if (!pattern.includes("*") && !pattern.endsWith("$")) {
    return path.startsWith(pattern);
  }
  const anchored = pattern.endsWith("$");
  const pieces = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  const first = pieces.shift() ?? "";
  if (!path.startsWith(first)) {
    return false;
  }
  const last = anchored ? pieces.pop() : undefined;
  let at = first.length;
  for (const piece of pieces) {
    const found = path.indexOf(piece, at);
    if (found === -1) {
      return false;
    }
    at = found + piece.length;
  }
  if (!anchored) {
    return true;
  }
  return last === undefined ? at === path.length : path.length - last.length >= at && path.endsWith(last);
}

/**
 * Is this URL allowed by the policy? Longest matching rule wins; `Allow` wins an exact tie.
 *
 * No rules at all means allowed — an empty or absent robots.txt is a site that said nothing, and
 * "said nothing" is not "said no".
 */
export function robotsAllows(policy: RobotsPolicy, url: string): boolean {
  const path = robotsPath(url);
  if (path === undefined) {
    return false;
  }
  let best: RobotsRule | undefined;
  for (const rule of policy.rules) {
    best = strongerRule(rule, path, best);
  }
  return best?.allow ?? true;
}

/** {@link robotsAllows}, with a turn for other work between the rules. */
export async function robotsAllowsInTurns(policy: RobotsPolicy, url: string, turn: () => Promise<void> | undefined): Promise<boolean> {
  const path = robotsPath(url);
  if (path === undefined) {
    return false;
  }
  let best: RobotsRule | undefined;
  for (const [index, rule] of policy.rules.entries()) {
    const wait = index % 16 === 0 ? turn() : undefined;
    if (wait !== undefined) {
      await wait;
    }
    best = strongerRule(rule, path, best);
  }
  return best?.allow ?? true;
}

function robotsPath(url: string): string | undefined {
  try {
    const target = new URL(url);
    return `${target.pathname}${target.search}`;
  } catch {
    return undefined;
  }
}

/** Which of the two decides about `path`: `rule`, when it matches and is longer than `best` or an `Allow` as long. */
function strongerRule(rule: RobotsRule, path: string, best: RobotsRule | undefined): RobotsRule | undefined {
  // `Disallow:` with an empty value means "nothing is disallowed" — the idiomatic allow-all.
  if (rule.path.length === 0) {
    return best;
  }
  if (best !== undefined && (rule.path.length < best.path.length || (rule.path.length === best.path.length && !rule.allow))) {
    return best;
  }
  return robotsPathMatches(rule.path, path) ? rule : best;
}

/** Scope rules for one crawl. Default-deny on host: nothing outside the seed's host is followed. */
export interface CrawlScope {
  /** Hosts this crawl may fetch. Empty means "the seeds' hosts", which is the safe default. */
  readonly allowHosts?: readonly string[];
  /** URL must match at least one of these, when any are given. */
  readonly include?: readonly RegExp[];
  /** URL matching any of these is never fetched, whatever `include` says. */
  readonly exclude?: readonly RegExp[];
}

/** True when a URL is inside the crawl's declared scope. */
export function inCrawlScope(url: string, scope: CrawlScope, seedHosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const hosts = scope.allowHosts !== undefined && scope.allowHosts.length > 0 ? scope.allowHosts : seedHosts;
  if (!hosts.some((host) => host.toLowerCase() === parsed.host.toLowerCase())) {
    return false;
  }
  if (scope.exclude?.some((pattern) => pattern.test(url)) === true) {
    return false;
  }
  if (scope.include !== undefined && scope.include.length > 0) {
    return scope.include.some((pattern) => pattern.test(url));
  }
  return true;
}
