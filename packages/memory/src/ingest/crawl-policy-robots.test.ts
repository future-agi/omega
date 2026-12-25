import { afterEach, describe, expect, it, vi } from "vitest";
import { crawlSite, type MemoryCrawlResponse } from "./connector-crawl.js";
import { extractCrawlLinks, parseRobots, robotsAllows } from "./crawl-policy.js";

const SITE = "https://site.example";
const allowed = (pattern: string, path: string) =>
  robotsAllows({ rules: [{ allow: false, path: pattern }], matchedAgent: "*" }, `${SITE}${path}`);

/** What a pattern means, as a regular expression: `*` is any characters, a `$` at the end is the end of the path. */
function matches(pattern: string, path: string): boolean {
  if (pattern === "") return false;
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .split("*")
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path);
}

function words(alphabet: string, longest: number): string[] {
  const all = [""];
  for (let from = 0, length = 1; length <= longest; length += 1) {
    const to = all.length;
    for (; from < to; from += 1) for (const letter of alphabet) all.push(all[from] + letter);
  }
  return all;
}

/** The same numbers on every run. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("robots.txt rules", () => {
  it("every short pattern means what it says", () => {
    const paths = words("ab/$", 4).map((rest) => `/${rest}`);
    const wrong: string[] = [];
    for (const pattern of words("a/*$", 4)) {
      for (const path of paths)
        if (allowed(pattern, path) === matches(pattern, path)) wrong.push(`${pattern} ${path}`);
    }
    expect(wrong).toEqual([]);
  });

  it("longer patterns with signs that mean something elsewhere mean what they say", () => {
    const roll = dice(20_261_225);
    const text = (alphabet: string, longest: number) =>
      Array.from({ length: roll(longest + 1) }, () => alphabet[roll(alphabet.length)]).join("");
    const wrong: string[] = [];
    let hits = 0;
    for (let round = 0; round < 40_000; round += 1) {
      const pattern = `/${text("ab.*?=&+()$/", 9)}${roll(3) === 0 ? "$" : ""}`;
      const url = new URL(`${SITE}/${text("aabb.=&+()$/?", 14)}`);
      const path = `${url.pathname}${url.search}`;
      const expected = matches(pattern, path);
      if (expected) hits += 1;
      if (allowed(pattern, path) === expected) wrong.push(`${pattern} ${path}`);
    }
    expect(wrong).toEqual([]);
    expect(hits).toBeGreaterThan(1_000);
  });

  it("a pattern with several stars is read against a long path at once", () => {
    const started = performance.now();
    expect(allowed("/*a*a*a*ab$", `/${"a".repeat(250)}`)).toBe(true);
    expect(allowed("/*a*a*a*a$", `/${"a".repeat(250)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("agents named one after the other share one block, and each rule of it is kept once", () => {
    const robots = parseRobots(
      [
        "Disallow: /before-any-agent",
        "User-agent: Omega",
        "Crawl-delay: 5",
        "User-agent: *",
        "User-agent: *",
        "Disallow: /a # words",
        "Allow: /a/b",
        "Crawl-delay: 2",
        "",
        "User-agent: other",
        "Disallow: /",
        "User-agent: *",
        "Disallow: /c",
        "Crawl-delay: 1",
      ].join("\r\n"),
      "Mozilla omega-bot",
    );
    expect(robots).toEqual({
      matchedAgent: "omega",
      rules: [
        { allow: false, path: "/a" },
        { allow: true, path: "/a/b" },
      ],
      crawlDelayMs: 2_000,
    });
    const rest = parseRobots(
      "User-agent: other\nCrawl-delay: 9\nUser-agent: *\nDisallow: /x\nUser-agent: *\nDisallow: /y\nCrawl-delay: 1",
      "omega",
    );
    expect(rest).toEqual({
      matchedAgent: "*",
      rules: [
        { allow: false, path: "/x" },
        { allow: false, path: "/y" },
      ],
      crawlDelayMs: 1_000,
    });
    expect(parseRobots("User-agent: none\nDisallow: /", "omega")).toEqual({
      matchedAgent: "*",
      rules: [],
    });
    const repeated =
      "User-agent: *\n".repeat(3_000) +
      Array.from({ length: 3_000 }, (_, index) => `Disallow: /${index}\n`).join("");
    expect(parseRobots(repeated + repeated, "omega").rules).toHaveLength(3_000);
  });

  it("is read up to 512 KiB, to the end of a line", () => {
    const head = "User-agent: *\nDisallow: /first\n";
    const filler = "#".repeat(524_288 - head.length - "\nDisallow: /se".length);
    expect(
      parseRobots(`${head}${filler}\nDisallow: /secret\nDisallow: /last`, "omega").rules,
    ).toEqual([{ allow: false, path: "/first" }]);
    expect(
      parseRobots(`${head}${filler.slice(10)}\nDisallow: /secret\nDisallow: /last`, "omega").rules,
    ).toEqual([
      { allow: false, path: "/first" },
      { allow: false, path: "/secret" },
    ]);
  });
});

/** Crawls one page with these links under this robots.txt; every look at the clock is 15 ms later. */
async function crawl(page: string, robots: string) {
  const answer = (url: string, body: string, contentType: string): MemoryCrawlResponse => ({
    url,
    status: 200,
    contentType,
    body,
  });
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 15));
  let turns = 0;
  let done = false;
  const other = () => {
    turns += 1;
    if (!done) setImmediate(other);
  };
  setImmediate(other);
  const { log } = await crawlSite({
    seeds: [SITE],
    delayMs: 0,
    maxDepth: 1,
    fetch: async (url) =>
      url.endsWith("/robots.txt")
        ? answer(url, robots, "text/plain")
        : answer(url, page, "text/html"),
  });
  done = true;
  return { log, turns };
}

describe("the links of a page", () => {
  it("an address of more than 8,192 characters is passed over with the reason", async () => {
    const longest = `${SITE}/${"a".repeat(8_192 - SITE.length - 1)}`;
    const { log } = await crawl(
      `<a href="${longest}a">x</a><a href="${longest}">y</a>`,
      "User-agent: *\nDisallow: /a",
    );
    expect(log.skipped).toEqual([
      { url: `${longest}a`, reason: "its address is longer than 8192 characters" },
      { url: longest, reason: 'robots.txt disallows it for "*"' },
    ]);
    expect(log.warnings).toEqual([]);
  });

  it("no more than 4,000,000 characters of addresses are taken from one page", async () => {
    const page = `${SITE}/${"a".repeat(8_000)}/`;
    const links = Array.from({ length: 1_000 }, (_, index) => `<a href=${index + 1_000}>`).join("");
    const each = page.length + 4;
    expect(extractCrawlLinks(links, page)).toHaveLength(Math.floor(4_000_000 / each));
    expect(extractCrawlLinks(links, SITE)).toHaveLength(1_000);
    const { log } = await crawl(
      `<a href="/${"b".repeat(4_100_000)}"><a href="/next">`,
      "User-agent: *\nDisallow: /next",
    );
    expect(log.skipped.map(({ url, reason }) => [url.length > 4_100_000, reason])).toEqual([
      [true, "its address is longer than 8192 characters"],
      [false, 'robots.txt disallows it for "*"'],
    ]);
    expect(log.warnings).toEqual([]);
  });

  it("other work gets its turn while a crawl passes over links it may not follow", async () => {
    const links = Array.from(
      { length: 200 },
      (_, index) => `<a href="/private/${index}">x</a>`,
    ).join("");
    const { log, turns } = await crawl(links, "User-agent: *\nDisallow: /private/");
    expect(log.skipped).toHaveLength(200);
    expect(turns).toBeGreaterThan(100);
  });

  it("other work gets its turn while one link is held against many rules", async () => {
    const rules = Array.from({ length: 3_200 }, (_, index) => `Disallow: /*a${index}`).join("\n");
    const { log, turns } = await crawl(
      `<a href="/${"a".repeat(2_000)}">x</a>`,
      `User-agent: *\n${rules}\nDisallow: /*a$`,
    );
    expect(log.skipped).toHaveLength(1);
    expect(turns).toBeGreaterThan(80);
  });

  it("the log says when a robots.txt was not read to its end", async () => {
    const { log } = await crawl(
      "nothing",
      `User-agent: *\nDisallow: /x\n${"# note\n".repeat(80_000)}`,
    );
    expect(log.warnings).toEqual([
      "robots.txt for site.example is longer than 512 KiB; the rules after that were not read.",
    ]);
  });
});
