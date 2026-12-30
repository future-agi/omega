/** What a rule names: in Omega's own form, in the form of another tool, and when nobody can read it. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  evaluateManagedToolPolicy,
  PAGE_TOOLS,
  parseManagedSettingsObject,
} from "./managed-settings.js";
import { isHeldUnattended, profileRule, ruleForCall, ruleOnCall } from "./tool-rule-commands.js";
import { isWebFetchToolName } from "./web-fetch-egress-gate.js";

const page = (url: string, tool = "web_fetch") => ({
  toolName: tool,
  arguments:
    tool === "web_fetch_many" ? { requests: [{ url: "https://fine.example/" }, { url }] } : { url },
});
const denies = (
  rule: string,
  call: { toolName: string; arguments: Record<string, unknown> },
): string => ruleOnCall({ deny: [rule] }, call as Parameters<typeof ruleOnCall>[1]).decision;

describe("a rule with an address", () => {
  it("holds for fetch_url too", () => {
    for (const rule of [
      "WebFetch(domain:example.com)",
      "WebFetch",
      "web_fetch:*example.com*",
      "fetch_url:*example.com*",
    ]) {
      expect([rule, denies(rule, page("https://example.com/a", "fetch_url"))]).toEqual([
        rule,
        "deny",
      ]);
    }
    expect(denies("WebFetch(domain:example.com)", page("https://other.org/", "fetch_url"))).toBe(
      "defer",
    );
  });

  it("knows every tool that reads a page", () => {
    expect(PAGE_TOOLS.filter(isWebFetchToolName)).toEqual([
      "web_fetch",
      "web_fetch_many",
      "video_transcript",
    ]);
  });

  it.each(["web_fetch", "web_fetch_many", "video_transcript"])(
    "holds for %s, whichever of the three it names",
    (tool) => {
      for (const named of ["web_fetch", "web_fetch_many", "video_transcript"]) {
        expect(denies(`${named}:*example.com*`, page("https://example.com/a", tool))).toBe("deny");
        expect(denies(named, page("https://example.com/a", tool))).toBe("deny");
        expect(denies(`${named}:*example.com*`, page("https://other.org/a", tool))).toBe("defer");
      }
    },
  );

  it.each([
    ["web_fetch:https://example.com/*", "HTTPS://EXAMPLE.com:443/a"],
    ["web_fetch:https://example.com/*", "https://example.com./a"],
    ["web_fetch:https://example.com", "https://example.com/"],
    ["web_fetch:example.com", "https://example.com/deep/page?x=1"],
    ["web_fetch:example.com/private*", "http://example.com/private/a"],
    ["web_fetch:*secret page*", "https://example.com/secret%20page"],
    ["*example.com*", "https://www.example.com/"],
    ["WebFetch(domain:example.com)", "https://example.com/a"],
    ["WebFetch(domain:example.com)", "https://deep.www.example.com/a"],
    ["WebFetch(domain:*.example.com)", "https://www.example.com/a"],
    ["WebFetch(domain:Example.COM.)", "https://example.com/a"],
    ["webfetch( domain: example.com )", "https://example.com/a"],
    ["web_fetch(domain:example.com)", "https://example.com/a"],
    ["web_fetch:domain:example.com", "https://example.com/a"],
    ["WebFetch(domain:example.com)", "no address"],
    ["WebFetch", "https://anything.org/"],
    ["WebFetch(*)", "https://anything.org/"],
  ])("%s names %s", (rule, url) => {
    expect(denies(rule, page(url))).toBe("deny");
  });

  it.each([
    ["WebFetch(domain:example.com)", "https://notexample.com/a"],
    ["WebFetch(domain:example.com)", "https://example.com.evil.org/a"],
    ["WebFetch(domain:example.com)", "https://other.org/?next=https://example.com/"],
    ["web_fetch:https://example.com/*", "https://other.org/https://example.com/"],
    ["web_fetch:example.com", "https://www.example.com/"],
  ])("%s does not name %s", (rule, url) => {
    expect(denies(rule, page(url))).toBe("defer");
  });

  it("an allow rule in the form of another tool, or for an address, lets nothing through", () => {
    for (const rule of [
      "web_fetch:*example.com*",
      "WebFetch(domain:example.com)",
      "WebFetch",
      "Bash(ls:*)",
    ])
      expect(ruleOnCall({ allow: [rule] }, page("https://example.com/a")).decision).toBe("defer");
  });
});

describe("the form of another tool", () => {
  const line = (command: string) => ({ toolName: "shell", arguments: { command } });
  const file = (toolName: string, path: string) => ({ toolName, arguments: { path } });
  it.each([
    ["Bash(npm publish:*)", line("npm publish --tag next"), "deny"],
    ["Bash(npm publish:*)", line("npm test && npm publish"), "deny"],
    ["Bash(npm publish:*)", line("npm test"), "defer"],
    ["Bash", line("ls"), "deny"],
    [
      "Bash(git push)",
      { toolName: "terminal_exec", arguments: { command: "git", args: ["push"] } },
      "deny",
    ],
    ["Read(./.env)", file("file_read", ".env"), "deny"],
    ["Read(./.env)", file("file_read", "/work/shop/.env"), "deny"],
    ["Read(./.env)", file("file_read", "src/a.ts"), "defer"],
    ["Read(./secrets/**)", file("file_read", "secrets/deep/key.txt"), "deny"],
    ["Read(./secrets/**)", file("file_read", "a/../secrets//key.txt"), "deny"],
    ["Read(~/.ssh/**)", file("file_read", "/home/me/.ssh/id_rsa"), "deny"],
    ["Read(./.env)", file("file_write", ".env"), "defer"],
    ["Edit(src/**)", file("edit_file", "src/a.ts"), "deny"],
    ["Edit(src/**)", file("file_write", "src/a.ts"), "deny"],
    ["Write(src/**)", file("file_delete", "src/a.ts"), "deny"],
    ["Read", file("file_read", "a"), "deny"],
    ["Read(./.env)", file("file_read", ".env.example"), "defer"],
    ["Read(./.env)", file("file_read", ".env::$DATA"), "deny"],
    ["Read(./.env.*)", file("file_read", ".env.local"), "deny"],
    ["Read(./.env)", file("grep", ".env"), "deny"],
    ["Read(./secrets/**)", file("view_image", "secrets/id.png"), "deny"],
    [
      "Read(./secrets/**)",
      { toolName: "workspace_glob", arguments: { pattern: "secrets/*" } },
      "deny",
    ],
    ["Edit(src/**)", file("workspace_edit", "src/a.ts"), "deny"],
    ["file_read:~/.ssh/*", file("file_read", "~/.ssh/id_rsa"), "deny"],
    ["Read(./.env)", { toolName: "grep", arguments: { pattern: "KEY", glob: "**/.env" } }, "deny"],
    [
      "Read(./.env)",
      { toolName: "file_move", arguments: { from: ".env", to: "a", copy: true } },
      "deny",
    ],
    ["Read(./secrets/**)", file("file_list", "secrets"), "deny"],
    ["Read(./secrets/**)", file("file_list", "secrets/"), "deny"],
    ["Read(./secrets/**)", file("file_read", "my-secrets/a"), "defer"],
    ["Read(**/*.pem)", file("file_read", "deep/server.pem"), "deny"],
    ["Read(**/*.pem)", file("file_read", "server.pem"), "deny"],
    ["Read(**/*.pem)", file("file_read", "server.ts"), "defer"],
    ["Read(src/**/secret.txt)", file("file_read", "src/secret.txt"), "deny"],
    ["Read(src/**/secret.txt)", file("file_read", "src/a/b/secret.txt"), "deny"],
    ["Read(*.k[ed]y)", file("file_read", "a.key"), "deny"],
    ["Read(a?b)", file("file_read", "a-b"), "deny"],
    ["Read(**)", file("file_read", "a"), "deny"],
    ["Read(~/.ssh/**)", file("file_read", "~/.ssh/id_rsa"), "deny"],
    [`Read(/${process.cwd()}/private/**)`, file("file_read", "private/a"), "deny"],
    [`Read(/${process.cwd()}/private/**)`, file("file_read", "public/a"), "defer"],
    ["Read(//c/work/**)", file("file_read", "C:\\work\\a.txt"), "deny"],
    ["Edit(*.js)", file("file_write", "package.json"), "defer"],
    ["Read(src/**)", { toolName: "find_files", arguments: { name: "src/*" } }, "deny"],
    ["Read(src/**)", { toolName: "find_files", arguments: { name: "**/src/a*" } }, "deny"],
    [
      "Read(src/secret/**)",
      { toolName: "grep", arguments: { pattern: "K", path: "src", glob: "secret/*" } },
      "deny",
    ],
    [
      "file_write:*.env",
      { toolName: "file_write", arguments: { path: ".env", args: ["x"] } },
      "deny",
    ],
    ["orders(*", { toolName: "x", arguments: { command: "orders(1)" } }, "deny"],
    ["orders(*)", { toolName: "x", arguments: { command: "orders(1)" } }, "deny"],
    [
      "Edit(src/**)",
      { toolName: "file_move", arguments: { from: "a.ts", to: "src/a.ts" } },
      "deny",
    ],
    ["file_move:*.env", { toolName: "file_move", arguments: { from: ".env", to: "a" } }, "deny"],
    ["file_write:*.env", file("file_write", "deep/.env"), "deny"],
    ["file_write:src/private/*", file("file_write", "src/./private//a"), "deny"],
    ["grep", { toolName: "grep", arguments: { pattern: "x" } }, "deny"],
    ["mcp__shop__*", { toolName: "mcp__shop__list", arguments: {} }, "deny"],
  ] as const)("%s on %j: %s", (rule, call, decision) => {
    expect(denies(rule, call as never)).toBe(decision);
  });
});

describe("a rule for the tools of a connected server", () => {
  const of = (toolName: string, command?: string) => ({
    toolName,
    arguments: command === undefined ? {} : { command },
  });
  it.each([
    ["mcp__shop__send_it", of("shop_send_it"), "deny"],
    ["mcp__shop__*", of("shop_send_it"), "deny"],
    ["mcp__shop__send*", of("shop_send_it"), "deny"],
    ["mcp__shop", of("shop_send_it"), "deny"],
    ["mcp__my shop__send_it", of("my_shop_send_it"), "deny"],
    ["mcp__shop__box:touch *", of("shop_box", "touch a"), "deny"],
    ["shop_*", of("shop_send_it"), "deny"],
    ["mcp__shop__send_it", of("shop_look"), "defer"],
    ["mcp__shop__*", of("other_send_it"), "defer"],
    ["mcp__shop__box:touch *", of("shop_box", "ls"), "defer"],
    ["mcp__*", of("file_read"), "defer"],
  ])("%s, a call of %j: %s", (rule, call, decision) => {
    expect(denies(rule, call)).toBe(decision);
  });

  it("one for every server is named at the start as one that Omega does not read", () => {
    const { errors } = parseManagedSettingsObject({ tools: { deny: ["mcp__*"] } });
    expect(errors).toEqual([expect.stringContaining('Omega reads for example "shop_*"')]);
  });
  it.each([
    ["deny", "deny", "refuses"],
    ["ask", "ask", "asks before"],
    ["allow", "allow", "allows"],
  ] as const)(
    "one for every server in tools.%s holds for what matches it as written, and the start says so",
    (list, decision, does) => {
      const tools = { [list]: ["mcp__*"] };
      expect(ruleOnCall(tools, of("mcp__shop__send")).decision).toBe(decision);
      expect(ruleOnCall(tools, of("shop_send")).decision).toBe("defer");
      expect(parseManagedSettingsObject({ tools }).errors).toEqual([
        `tools.${list} has the rule "mcp__*", which Omega cannot read to its end. Omega cannot tell which tools it means. Until it is corrected, it ${does} the calls that match it as it is written, and no others. Omega reads for example "shop_*".`,
      ]);
    },
  );
});

describe("a rule that cannot be read to its end", () => {
  const call = page("https://example.com/a");
  it.each([
    "WebFetch(url:https://example.com)",
    "WebFetch(domain:example.com/path)",
    "WebFetch(domain:)",
    "web_fetch:domain:a b",
  ])(
    "%s: the company's refuses the whole tool and says how to write it, a person's own asks, and an allow allows nothing",
    (rule) => {
      expect(ruleOnCall({ deny: [rule] }, call)).toMatchObject({
        decision: "deny",
        unreadRule: true,
        reason: expect.stringContaining('Omega reads for example "web_fetch:*example.com*"'),
      });
      expect(
        ruleForCall(call, {
          company: undefined,
          profile: { source: "user", tools: { deny: [rule] } },
        }),
      ).toMatchObject({ decision: "ask", of: "profile" });
      expect(profileRule({ source: "managed", tools: { deny: [rule] } }, call).decision).toBe(
        "deny",
      );
      expect(ruleOnCall({ allow: [rule] }, call).decision).toBe("defer");
    },
  );

  it("without its last bracket holds for the whole tool, and says how it ends", () => {
    const rule = "Bash(git push:*";
    const line = { toolName: "shell", arguments: { command: "ls" } };
    expect(ruleOnCall({ deny: [rule] }, line)).toMatchObject({
      decision: "deny",
      unreadRule: true,
      reason: expect.stringContaining("Bash(git push:*)"),
    });
  });

  it("is named with its place, what it does until then, and a rule that Omega reads", () => {
    const { errors } = parseManagedSettingsObject({
      tools: {
        deny: [
          "WebFetch(url:x)",
          "Read(!a)",
          "Nobody(x)",
          "WebFetch(domain:fine.example)",
          "mcp__a__b",
        ],
        ask: ["WebFetch(url:y)"],
        allow: ["WebFetch(url:z)"],
      },
    });
    expect(errors).toHaveLength(5);
    expect(errors[0]).toMatch(
      /^tools\.deny has the rule "WebFetch\(url:x\)", which Omega cannot read to its end\. Until it is corrected, it refuses all of web_fetch, web_fetch_many, video_transcript, fetch_url\. Omega reads for example "web_fetch:\*example\.com\*"\.$/u,
    );
    expect(errors[1]).toContain("refuses all of file_read");
    expect(errors[2]).toMatch(
      /Omega cannot tell which tools it means\. Until it is corrected, it refuses the calls that match it as it is written, and no others\.$/u,
    );
    expect(errors[3]).toMatch(/^tools\.ask .* it asks before all of web_fetch/u);
    expect(errors[4]).toMatch(/^tools\.allow .* It allows nothing\./u);
  });
});

it("a deny comes before an ask, and the company before the profile", () => {
  const call = page("https://example.com/a");
  const both = {
    company: { ask: ["web_fetch"] },
    profile: { source: "user" as const, tools: { deny: ["web_fetch"] } },
  };
  expect(ruleForCall(call, both)).toMatchObject({ decision: "deny", of: "profile" });
  expect(
    ruleForCall(call, { ...both, profile: { source: "user", tools: { ask: ["web_fetch"] } } }),
  ).toMatchObject({ decision: "ask", of: "company" });
});

it("an ask is new only where nothing asked because of it before", () => {
  const isNew = (rule: string, call: unknown) =>
    (ruleOnCall({ ask: [rule] }, call as never) as { isNew?: true }).isNew === true;
  expect(isNew("shell:git push*", { toolName: "shell", arguments: { command: "git push" } })).toBe(
    false,
  );
  expect(isNew("file_write", { toolName: "file_write", arguments: { path: "a" } })).toBe(false);
  expect(isNew("file_write:*.env", { toolName: "file_write", arguments: { path: ".env" } })).toBe(
    true,
  );
  expect(isNew("web_fetch:*example.com*", page("https://example.com/"))).toBe(true);
  expect(isNew("Bash(git push:*)", { toolName: "shell", arguments: { command: "git push" } })).toBe(
    true,
  );
});

it.each([
  ["Edit(./ran.txt)", "file_write", { toolName: "file_write", arguments: { path: "ran.txt" } }],
  ["Bash(echo:*)", "shell:echo*", { toolName: "shell", arguments: { command: "echo hi" } }],
  ["Read(./a.txt)", "shell:cat*", { toolName: "shell", arguments: { command: "cat a.txt" } }],
])("an ask that held stays one beside a new one: %s and %s", (added, held, call) => {
  for (const ask of [
    [added, held],
    [held, added],
  ]) {
    const rule = ruleOnCall({ ask }, call as never);
    expect(rule).toMatchObject({ decision: "ask", rule: held });
    expect(rule).not.toHaveProperty("isNew");
  }
});

it("where nobody is there a person's own rules say what they said before of a line that nobody can read to its end", () => {
  const call = { toolName: "shell", arguments: { command: `bash -c "echo '$X"` } } as never;
  for (const list of ["deny", "ask"] as const) {
    const own = (rules: readonly string[]) =>
      ({ company: undefined, profile: { source: "user", tools: { [list]: rules } } }) as const;
    const added = own(["Bash(echo:*)", "Read(./vault/**)"]);
    expect(ruleForCall(call, added, undefined, true)).toBeUndefined();
    expect(ruleForCall(call, added)).toMatchObject({ isNew: true });
    const held = own(["Read(./vault/**)", "Bash(echo:*)", "shell:npm publish*"]);
    expect(ruleForCall(call, held, undefined, true)).toMatchObject({
      decision: list,
      rule: "shell:npm publish*",
      isNew: false,
      isUnread: true,
    });
  }
});

it("a rule with a path still brings a change of a file to the gate where nobody is there", () => {
  const call = { toolName: "file_write", arguments: { path: "ran.txt" } };
  const held = (tools: object) =>
    isHeldUnattended(call as never, { company: undefined, profile: { source: "user", tools } });
  expect(held({ deny: ["file_write:ran*"] })).toBe(true);
  expect(held({ deny: ["Edit(./ran.txt)", "file_write"] })).toBe(true);
  expect(held({ deny: ["file_write:other*"] })).toBe(false);
});

it("a line made to be slow is read at once", () => {
  const from = performance.now();
  for (const text of [
    "(".repeat(20_000),
    `WebFetch(${"a".repeat(20_000)}`,
    `Read(${"**/".repeat(7_000)})`,
    `web_fetch:domain:${" ".repeat(20_000)}`,
  ])
    evaluateManagedToolPolicy({ deny: [text], ask: [text] }, "web_fetch");
  expect(performance.now() - from).toBeLessThan(500);
});

describe("a line as long as a file", () => {
  const RULES = [
    "shell:git push*",
    "Read(.env)",
    "Edit(./prod/**)",
    "WebFetch(domain:example.com)",
  ];
  const long = (front: string, unit: string, letters = 40_000): string =>
    `${front}${unit.repeat(Math.ceil(letters / unit.length))}`;
  it.each([
    long("echo ", "a"),
    long("echo ", "QUJD") + " | base64 -d > x",
    long('git commit -m "', "some words of a message "),
    long("cat > x <<EOF\n", "a line of a file; with | signs\n") + "EOF",
    long("python3 - <<EOF\n", "x = d['a'] + open(f).read()\n") + "EOF",
    long("", "\n"),
    long("", " "),
    long("", "("),
    long("", "<<a"),
    long("", "cd a;"),
    long("cat ", "a/"),
    long("cat ", "*"),
    long("cat ", "{a,"),
    long("grep ", "-r x "),
    long("npx ", "-a "),
    long("rm ", "src/a.ts "),
  ])("is read at once: %#", (command) => {
    const from = performance.now();
    for (const rule of RULES)
      ruleOnCall({ deny: [rule] }, { toolName: "shell", arguments: { command } } as never);
    expect(performance.now() - from).toBeLessThan(10_000); // it was minutes
  });

  it("is refused by a rule about files when it cannot be read to its end", () => {
    const command = `${"cd a; ".repeat(200)}cat x`;
    const says = (rule: string) =>
      ruleOnCall({ deny: [rule] }, { toolName: "shell", arguments: { command } } as never);
    expect(says("Read(.env)")).toMatchObject({
      decision: "deny",
      because: "the command is too long to be read to its end. Split it into shorter ones",
    });
    expect(says("shell:git push*").decision).toBe("defer");
  });

  it("meets a rule in a folder with very many others only where its pattern can", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-many-folders-"));
    try {
      for (let at = 0; at < 700; at += 1)
        mkdirSync(path.join(root, "src", `a${at}`), { recursive: true });
      for (let at = 0; at < 700; at += 1)
        writeFileSync(path.join(root, "src", "a1", `${at}.ts`), "");
      writeFileSync(path.join(root, "src", ".env"), "");
      const says = (rule: string, command: string) =>
        ruleOnCall({ deny: [rule] }, { toolName: "shell", arguments: { command }, root } as never)
          .decision;
      for (const rule of ["Read(.env)", "Edit(.env)"]) {
        expect(says(rule, "npx prettier --write 'src/**/*.ts' 'src/**/*.tsx'"), rule).toBe("defer");
        expect(says(rule, "npx prettier --write 'src/**/.e*'"), rule).toBe("deny");
        // Many files are no long line.
        expect(says(rule, "npx prettier --write 'src/a1/**/*.ts'"), rule).toBe("defer");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a bare name of another tool", () => {
  const line = (command: string) => ({ toolName: "shell", arguments: { command } });
  it.each([
    "ls",
    "read",
    "write",
    "edit",
    "bash",
    "powershell",
    "glob",
    "multiedit",
    "webfetch",
    "web-fetch",
    "websearch",
    "file-read",
  ])("%s goes on naming what it named: a command and a tool of somebody else", (rule) => {
    for (const call of [line(rule), line(`cd src && ${rule}`), { toolName: rule, arguments: {} }]) {
      expect([call, denies(rule, call)]).toEqual([call, "deny"]);
      expect(ruleOnCall({ ask: [rule] }, call as never)).toMatchObject({ decision: "ask" });
    }
  });
  it("and names Omega's tools as well", () => {
    expect(denies("ls", { toolName: "file_list", arguments: {} })).toBe("deny");
    expect(denies("read", { toolName: "view_image", arguments: { path: "a.png" } })).toBe("deny");
  });
});

describe("where a path starts and where it leads", () => {
  let base: string;
  let shop: string;
  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rule-places-")));
    shop = path.join(base, "shop");
    mkdirSync(path.join(shop, "src"), { recursive: true });
    writeFileSync(path.join(shop, "src", "a.txt"), "x");
    symlinkSync(path.join(shop, "src"), path.join(shop, "d"));
    symlinkSync(shop, path.join(base, "other-name"));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const slashed = (place: string) => place.replaceAll("\\", "/");
  const read = (written: string, root = shop) => ({
    toolName: "file_read",
    arguments: { path: written },
    root,
  });

  it("in the folder of the call, and not where Omega was started", () => {
    const rule = `Read(/${slashed(shop)}/src/**)`;
    expect(ruleOnCall({ deny: [rule] }, read("src/a.txt")).decision).toBe("deny");
    expect(ruleOnCall({ deny: [rule] }, read("../shop/src/a.txt")).decision).toBe("deny");
    expect(ruleOnCall({ deny: [rule] }, read("src/a.txt", base)).decision).toBe("defer");
    expect(
      ruleOnCall({ deny: [rule] }, read("src/a.txt", path.join(base, "other-name"))).decision,
    ).toBe("deny");
    const byLink = `Read(/${slashed(base)}/other-name/src/**)`;
    expect(ruleOnCall({ deny: [byLink] }, read("src/a.txt")).decision).toBe("deny");
  });

  it("the same holds in Omega's own form", () => {
    for (const place of [
      `${slashed(shop)}/src/*`,
      `${slashed(base)}/other-name/src/*`,
      "./src/*",
      "src//*",
    ])
      for (const written of [
        "src/a.txt",
        "./src/a.txt",
        "x/../src/a.txt",
        "d/a.txt",
        `${slashed(shop)}/src/a.txt`,
      ])
        expect([
          place,
          written,
          ruleOnCall({ deny: [`file_read:${place}`] }, read(written)).decision,
        ]).toEqual([place, written, "deny"]);
    expect(ruleOnCall({ deny: [`file_read:${slashed(shop)}/src/*`] }, read("a.txt")).decision).toBe(
      "defer",
    );
    // The folder of the chat is called shop, and that is not what the rule means.
    expect(ruleOnCall({ deny: ["file_read:*shop*"] }, read("src/a.txt")).decision).toBe("defer");
  });

  it.each(["Read(src/**)", "file_read:src/*"])(
    "a link does not lead around %s, also to a file that is not there yet",
    (rule) => {
      for (const written of ["d/a.txt", "d/new/b.txt"])
        expect([written, ruleOnCall({ deny: [rule] }, read(written)).decision]).toEqual([
          written,
          "deny",
        ]);
      expect(ruleOnCall({ deny: [rule] }, read("a.txt")).decision).toBe("defer");
    },
  );
});

describe.runIf(process.platform === "win32")("a place on another computer, on Windows", () => {
  const share = "\\\\srv.invalid\\share";
  let shop: string;
  const asked: string[] = [];
  const { native } = realpathSync;
  beforeAll(() => {
    shop = native(mkdtempSync(path.join(tmpdir(), "omega-rule-far-")));
    symlinkSync(share, path.join(shop, "far"), "dir");
    realpathSync.native = Object.assign((place: string, ...rest: []) => {
      asked.push(place);
      return native(place, ...rest);
    }, native) as typeof native;
  });
  afterAll(() => {
    realpathSync.native = native;
    rmSync(shop, { recursive: true, force: true });
  });
  const written = [
    `${share}\\secrets\\a.txt`,
    "//srv.invalid/share/secrets/a.txt",
    "far/secrets/a.txt",
    "far\\none\\..\\secrets\\a.txt",
    // Nobody leaves a share by `..`.
    "//srv.invalid/share/../secrets/a.txt",
    `${share}\\..\\..\\secrets\\a.txt`,
  ];
  it.each([
    "Read(**/secrets/**)",
    "Read(secrets/**)",
    "file_read:*secrets*",
    "file_read:*/secrets/*",
    "file_read://srv.invalid/share/secrets/*",
    "file_read://srv.invalid/share/../secrets/*",
    "Read(//srv.invalid/share/secrets/**)",
  ])("%s refuses it by its words, and nobody asks for it there", (rule) => {
    asked.length = 0;
    for (const place of written) {
      const call = { toolName: "file_read", arguments: { path: place }, root: shop };
      expect([place, ruleOnCall({ deny: [rule] }, call).decision]).toEqual([place, "deny"]);
    }
    expect(
      ruleOnCall(
        { deny: [rule] },
        { toolName: "file_read", arguments: { path: "far/open/a.txt" }, root: shop },
      ).decision,
    ).toBe("defer");
    expect(asked.filter((place) => /srv\.invalid|[\\/]far/iu.test(place))).toEqual([]);
  });
});
