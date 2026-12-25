// The network rule of a permission profile of the company or of the project holds whatever `--sandbox-network` asks for, and
// one line on stderr names it. With the person's own profile, or none, the options count as in 1.9.0 and nothing is said.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const roots: string[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const HOST = "registry.example.com";
const PROFILES = {
  profiles: {
    list: { mode: "default", sandboxNetwork: "allowlist", egressAllowlist: [HOST] },
    off: { mode: "default", sandboxNetwork: "off" },
    open: { mode: "default" },
    hosts: { mode: "default", egressAllowlist: [HOST] },
    misspelled: { mode: "default", sandboxNetwork: "allow-list", egressAllowlist: [HOST] },
    fullHosts: { mode: "default", sandboxNetwork: "full", egressAllowlist: [HOST] },
    offHosts: { mode: "default", sandboxNetwork: "off", egressAllowlist: [HOST] },
    empty: { mode: "default", egressAllowlist: [] },
  },
};
interface Setup {
  readonly user?: boolean;
  readonly project?: boolean;
  /** The profiles of the user and the project files; {@link PROFILES} when unset. */
  readonly profiles?: object;
  readonly managed?: object;
  readonly env?: NodeJS.ProcessEnv;
}

async function setup(options: Setup): Promise<{ workspace: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-launch-network-"));
  roots.push(root);
  const workspace = path.join(root, "work");
  const home = path.join(root, "home");
  await mkdir(path.join(workspace, ".omega"), { recursive: true });
  await mkdir(home);
  const env = {
    PATH: process.env["PATH"],
    HOME: root,
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    ...options.env,
  };
  const profiles = JSON.stringify(
    options.profiles === undefined ? PROFILES : { profiles: options.profiles },
  );
  if (options.user === true) await writeFile(path.join(home, "permission-profiles.json"), profiles);
  if (options.project === true) {
    await writeFile(path.join(workspace, ".omega", "permission-profiles.json"), profiles);
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "setup",
      env,
    });
  }
  setManagedSettingsSystemPathForTests(undefined);
  if (options.managed !== undefined) {
    const file = path.join(root, "managed-settings.json");
    await writeFile(file, JSON.stringify(options.managed));
    setManagedSettingsSystemPathForTests(file);
  }
  return { workspace, env };
}

/** The rule and the notice of a launch with `args`. */
async function launch(
  options: Setup,
  ...args: string[]
): Promise<{ network?: string; hosts?: readonly string[]; notice?: string }> {
  const { workspace, env } = await setup(options);
  const result = evaluateChatManagedLaunchPolicy({ args, workspaceRoot: workspace, env });
  if (!result.ok) throw new Error(result.reason);
  const { network, egressAllowlist } = result.sandboxPolicyOptions;
  return {
    ...(network !== undefined ? { network } : {}),
    ...(egressAllowlist !== undefined ? { hosts: egressAllowlist } : {}),
    ...(result.sandboxNetworkNotice !== undefined ? { notice: result.sandboxNetworkNotice } : {}),
  };
}
const FULL = ["--sandbox-network", "full"];
const profile = (name: string): string[] => ["--permission-profile", name];
/** The profiles that list hosts without a `sandboxNetwork` that limits the network to them. */
const HOSTS_ONLY = ["hosts", "misspelled", "fullHosts"];

describe("a typed --sandbox-network and the person's own profile", () => {
  it("counts as in 1.9.0, and nothing is said", async () => {
    const user = { user: true };
    expect(await launch(user, ...profile("off"), ...FULL)).toEqual({ network: "full" });
    expect(await launch({}, ...profile("ci-strict"), ...FULL)).toEqual({ network: "full" });
    for (const name of ["list", ...HOSTS_ONLY])
      expect(await launch(user, ...profile(name), ...FULL)).toEqual({
        network: "full",
        hosts: [HOST],
      });
    expect(await launch(user, ...profile("list"), "--sandbox-network=off")).toEqual({
      network: "none",
      hosts: [HOST],
    });
    expect(await launch(user, ...profile("list"))).toEqual({ network: "egress", hosts: [HOST] });
    const other = ["--sandbox-egress-allowlist", "other.example.com"];
    expect(await launch(user, ...profile("list"), ...other)).toEqual({
      network: "egress",
      hosts: ["other.example.com"],
    });
    expect(await launch(user, ...profile("open"), ...FULL)).toEqual({ network: "full" });
    expect(await launch({}, ...FULL)).toEqual({ network: "full" });
    expect(await launch({})).toEqual({});
    const managed = { sandbox: { network: "none" } };
    expect(await launch({ user: true, managed }, ...profile("open"), ...FULL)).toEqual({
      network: "full", // the sandbox itself takes the network of the managed settings
    });
  });
});

describe("a typed --sandbox-network and a rule of the project or the company", () => {
  const kept = (option: string, name: string, rule: string, owner: string) =>
    `${option} is not used: the permission profile "${name}" sets the network of the sandbox to ${rule}, and that rule comes from ${owner}.`;
  const PROJECT = "this project (.omega/permission-profiles.json)";
  const corp = {
    permissionProfiles: {
      list: { ...PROFILES.profiles.list, sandboxNetwork: "egress" },
      off: { mode: "default", sandboxNetwork: "none" },
    },
  };

  it("does not lift a rule of the project, whose profile hides a user profile of the same name", async () => {
    expect(await launch({ project: true, user: true }, ...profile("list"), ...FULL)).toEqual({
      network: "egress",
      hosts: [HOST],
      notice: kept("--sandbox-network full", "list", `allowlist: ${HOST}`, PROJECT),
    });
    expect(
      await launch(
        { project: true },
        ...profile("off"),
        "--sandbox-network",
        "allowlist",
        "--sandbox-egress-allowlist",
        HOST,
      ),
    ).toEqual({
      network: "none",
      hosts: [],
      notice: kept("--sandbox-network allowlist", "off", "off", PROJECT),
    });
    expect(
      await launch(
        { project: true },
        ...profile("list"),
        "--sandbox-egress-allowlist",
        `${HOST},other.example.com`,
      ),
    ).toEqual({
      network: "egress",
      hosts: [HOST],
      notice: kept(
        "--sandbox-egress-allowlist other.example.com",
        "list",
        `allowlist: ${HOST}`,
        PROJECT,
      ),
    });
  });

  it("does not lift a rule of managed settings: a managed profile, a profile they choose, or their network", async () => {
    expect(await launch({ managed: corp, user: true }, ...profile("list"), ...FULL)).toEqual({
      network: "egress",
      hosts: [HOST],
      notice: kept("--sandbox-network full", "list", `allowlist: ${HOST}`, "managed settings"),
    });
    expect(
      await launch({ managed: { defaultPermissionProfile: "off" }, user: true }, ...FULL),
    ).toEqual({
      network: "none",
      hosts: [],
      notice: kept("--sandbox-network full", "off", "off", "managed settings, which choose it"),
    });
    expect(await launch({ managed: { modes: { defaultProfile: "ci-strict" } } }, ...FULL)).toEqual({
      network: "none",
      hosts: [],
      notice: kept(
        "--sandbox-network full",
        "ci-strict",
        "off",
        "managed settings, which choose it",
      ),
    });
    const managedNetwork = { managed: { sandbox: { network: "none" } }, project: true };
    expect(await launch(managedNetwork, ...profile("list"), ...FULL)).toEqual({
      network: "none",
      notice:
        "--sandbox-network full is not used: managed settings set the network of the sandbox to off.",
    });
  });

  it("does not lift the hosts of a profile that names no network, a misspelled one, or full", async () => {
    const owners = [
      { setup: { project: true }, owner: PROJECT },
      { setup: { managed: { permissionProfiles: PROFILES.profiles } }, owner: "managed settings" },
    ];
    for (const { setup: options, owner } of owners) {
      for (const name of HOSTS_ONLY) {
        expect(await launch(options, ...profile(name), ...FULL)).toEqual({
          network: "egress",
          hosts: [HOST],
          notice: kept("--sandbox-network full", name, `allowlist: ${HOST}`, owner),
        });
      }
      const other = ["--sandbox-egress-allowlist", "other.example.com"];
      const allowlist = ["--sandbox-network", "allowlist"];
      expect(await launch(options, ...profile("hosts"), ...allowlist, ...other)).toEqual({
        network: "egress",
        hosts: [HOST],
        notice: kept(
          "--sandbox-egress-allowlist other.example.com",
          "hosts",
          `allowlist: ${HOST}`,
          owner,
        ),
      });
      expect(await launch(options, ...profile("offHosts"), ...allowlist)).toEqual({
        network: "none",
        hosts: [],
        notice: kept("--sandbox-network allowlist", "offHosts", "off", owner),
      });
      // A list without hosts is no list: the typed hosts are used.
      expect(await launch(options, ...profile("empty"), ...allowlist, ...other)).toEqual({
        network: "egress",
        hosts: ["other.example.com"],
      });
      // No option: the profile is passed on as written.
      expect(await launch(options, ...profile("hosts"))).toEqual({ hosts: [HOST] });
    }
    expect(
      await launch({ managed: { defaultPermissionProfile: "hosts" }, user: true }, ...FULL),
    ).toEqual({
      network: "egress",
      hosts: [HOST],
      notice: kept(
        "--sandbox-network full",
        "hosts",
        `allowlist: ${HOST}`,
        "managed settings, which choose it",
      ),
    });
  });

  it("names the rule of a profile that the network of managed settings replaces", async () => {
    const replaced = (name: string, rule: string, network: string) =>
      `the network rule of the permission profile "${name}" (${rule}) is not used: managed settings set the network of the sandbox to ${network}.`;
    const managed = (network: string) => ({ project: true, managed: { sandbox: { network } } });
    for (const name of ["list", ...HOSTS_ONLY]) {
      expect(await launch(managed("full"), ...profile(name))).toEqual({
        network: "full",
        notice: replaced(name, `allowlist: ${HOST}`, "full"),
      });
    }
    expect(await launch(managed("off"), ...profile("list"))).toEqual({
      network: "none",
      notice: replaced("list", `allowlist: ${HOST}`, "off"),
    });
    expect(await launch(managed("full"), ...profile("off"), ...FULL)).toEqual({
      network: "full",
      notice: replaced("off", "off", "full"),
    });
    expect(await launch(managed("egress"), ...profile("list"))).toEqual({
      network: "egress",
      hosts: [HOST],
    });
    expect(await launch(managed("full"), ...profile("open"))).toEqual({ network: "full" });
  });

  it("names the profile whose hosts are used instead of the typed ones under the network of managed settings", async () => {
    expect(
      await launch(
        { project: true, managed: { sandbox: { network: "egress" } } },
        ...profile("list"),
        "--sandbox-egress-allowlist",
        "other.example.com",
      ),
    ).toEqual({
      network: "egress",
      hosts: [HOST],
      notice: kept(
        "--sandbox-egress-allowlist other.example.com",
        "list",
        `allowlist: ${HOST}`,
        PROJECT,
      ),
    });
  });

  it("names the list of managed settings that is used instead of the typed hosts or the profile's", async () => {
    const other = ["--sandbox-egress-allowlist", "other.example.com"];
    const M = "m.example.com";
    const replaced = (list: string, hosts = M) =>
      `${list} is not used: managed settings set the list of hosts to ${hosts}.`;
    const managed = (sandbox: object) => ({ project: true, managed: { sandbox } });
    const ofManaged = managed({ network: "egress", egressAllowlist: [M] });
    expect((await launch(ofManaged, ...profile("open"), ...other)).notice).toBe(
      replaced("--sandbox-egress-allowlist"),
    );
    expect((await launch(ofManaged, ...profile("list"), ...other)).notice).toBe(
      replaced("--sandbox-egress-allowlist"),
    );
    expect((await launch(ofManaged, ...profile("list"))).notice).toBe(
      replaced('the list of hosts of the permission profile "list"'),
    );
    expect(await launch(ofManaged)).toEqual({});
    const same = managed({ network: "egress", egressAllowlist: [HOST] });
    expect(await launch(same, ...profile("list"))).toEqual({ network: "egress", hosts: [HOST] });
    expect(
      (await launch(same, "--sandbox-egress-allowlist", "*.example.com")).notice,
    ).toBeUndefined();
    const none = managed({ network: "full", egressAllowlist: [] });
    expect((await launch(none, ...profile("open"), ...other)).notice).toBe(
      replaced("--sandbox-egress-allowlist", "an empty list"),
    );
    const listOnly = managed({ egressAllowlist: [M] });
    expect((await launch(listOnly, ...profile("list"), ...FULL)).notice).toBe(
      `--sandbox-network full is not used: the permission profile "list" sets the network of the sandbox to allowlist, and that rule comes from ${PROJECT}. Managed settings set the list of hosts to ${M}.`,
    );
    // Where the network is off, no list of hosts is used, so the line is about the network or there is none.
    expect((await launch(listOnly, ...profile("offHosts"), ...other)).notice).toBe(
      kept("--sandbox-egress-allowlist other.example.com", "offHosts", "off", PROJECT),
    );
    expect(
      (await launch(managed({ egressAllowlist: [] }), "--sandbox-network", "off", ...other)).notice,
    ).toBeUndefined();
  });

  it("can make such a rule stricter", async () => {
    expect(await launch({ project: true }, ...profile("list"), "--sandbox-network", "off")).toEqual(
      {
        network: "none",
        notice: `--sandbox-network off is used instead of the network rule of the permission profile "list" (allowlist: ${HOST}).`,
      },
    );
    expect(
      await launch(
        {
          managed: {
            permissionProfiles: {
              two: {
                mode: "default",
                sandboxNetwork: "egress",
                egressAllowlist: [HOST, "b.example.com"],
              },
            },
          },
        },
        ...profile("two"),
        "--sandbox-egress-allowlist",
        HOST,
      ),
    ).toEqual({ network: "egress", hosts: [HOST] });
  });

  it("keeps the typed hosts that the list of the profile admits, and names the others", async () => {
    const wide = {
      mode: "default",
      sandboxNetwork: "allowlist",
      egressAllowlist: ["*.Example.com", "10.0.0.0/8", "b.test", "*.0.0.5"],
    };
    const options = { project: true, profiles: { wide } };
    const typed = (hosts: string) => ["--sandbox-egress-allowlist", hosts];
    const rule = "allowlist: *.Example.com, 10.0.0.0/8, b.test, *.0.0.5";
    for (const hosts of [
      ["api.example.com"],
      ["B.test", "10.0.0.0/8"],
      ["*.eu.example.com"],
      ["*.example.com"],
    ]) {
      expect(await launch(options, ...profile("wide"), ...typed(hosts.join(",")))).toEqual({
        network: "egress",
        hosts,
      });
    }
    // Not under a wildcard; an address is compared as written, and a wildcard admits names only.
    const others = "example.com,evilexample.com,*.test,*,10.0.0.5";
    expect(
      await launch(options, ...profile("wide"), ...typed(`api.example.com,${others}`)),
    ).toEqual({
      network: "egress",
      hosts: ["api.example.com"],
      notice: kept(`--sandbox-egress-allowlist ${others}`, "wide", rule, PROJECT),
    });
    expect(await launch(options, ...profile("wide"), ...typed(others))).toEqual({
      network: "egress",
      hosts: wide.egressAllowlist,
      notice: kept(`--sandbox-egress-allowlist ${others}`, "wide", rule, PROJECT),
    });
    expect(await launch(options, ...profile("wide"), ...typed("api.example.com"), ...FULL)).toEqual(
      {
        network: "egress",
        hosts: ["api.example.com"],
        notice: kept("--sandbox-network full", "wide", rule, PROJECT),
      },
    );
  });

  it("names the list of hosts that does not go together with the option", async () => {
    const clash = (source: string) =>
      `--sandbox-network full does not go together with the list of hosts in ${source}. Use --sandbox-network allowlist, or remove the list.`;
    const open = [...profile("open"), ...FULL];
    const env = { OMEGA_SANDBOX_EGRESS_ALLOWLIST: HOST };
    expect((await launch({ project: true, env }, ...open)).notice).toBe(
      clash("OMEGA_SANDBOX_EGRESS_ALLOWLIST"),
    );
    const managed = { sandbox: { egressAllowlist: [HOST] } };
    expect((await launch({ project: true, managed }, ...open)).notice).toBe(
      clash("managed settings (sandbox.egressAllowlist)"),
    );
    expect(
      (await launch({ project: true }, ...open, "--sandbox-egress-allowlist", HOST)).notice,
    ).toBe(clash("--sandbox-egress-allowlist"));
  });

  it("takes a variable that holds only commas or spaces for no list, as the sandbox does", async () => {
    for (const list of [",", " , ,", " "]) {
      const env = { OMEGA_SANDBOX_EGRESS_ALLOWLIST: list };
      expect(await launch({ env }, ...FULL)).toEqual({ network: "full" });
      const managed = { sandbox: { network: "full" } };
      const both = await launch({ project: true, env, managed }, ...profile("list"));
      expect(both.notice).toMatch(
        /^the network rule of the permission profile "list" .* is not used: managed settings/u,
      );
    }
  });

  it("shows no control character of a project's profile file", async () => {
    const name = "a\u001b[2Jb\nc\u202e";
    const profiles = {
      [name]: {
        mode: "default",
        sandboxNetwork: "allowlist",
        egressAllowlist: ["x\u001b]0;t\u0007.example.com\u2028"],
      },
    };
    const { notice } = await launch({ project: true, profiles }, ...profile(name), ...FULL);
    expect(notice).toContain(
      '"a?[2Jb?c?" sets the network of the sandbox to allowlist: x?]0;t?.example.com',
    );
    expect(notice).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });
});

describe("every combination of managed settings, profile and options", () => {
  const [A, M, X] = ["a.example.com", "m.example.com", "x.example.com"];
  /** A name under the wildcard in the list of the profiles. */
  const [WILDCARD, UNDER] = ["*.b.example.com", "api.b.example.com"];
  interface Rule {
    readonly network: string | undefined;
    readonly hosts: readonly string[] | undefined;
  }
  /** The rules of all pairs of a network and a list of hosts. */
  const pairs = (
    networks: readonly (string | undefined)[],
    lists: readonly (readonly string[] | undefined)[],
  ): Rule[] => networks.flatMap((network) => lists.map((hosts) => ({ network, hosts })));
  const NETWORKS = [undefined, "full", "allowlist", "off"];
  const WORDS: Record<string, string> = { none: "off", egress: "allowlist", full: "full" };

  /** Whether a sandbox with `used` keeps to `limit`. */
  function keeps(used: Rule, limit: Rule): boolean {
    if (used.network === "off") return true;
    if (limit.network === "off") return false;
    if (limit.hosts !== undefined)
      return (
        used.network === "allowlist" &&
        used.hosts?.every(
          (host) =>
            limit.hosts?.includes(host === UNDER ? WILDCARD : host) || limit.hosts?.includes(host),
        ) === true
      );
    return limit.network !== "allowlist" || used.network === "allowlist";
  }

  it("a chat that starts keeps to every limit, or one true line says which rule is used", async () => {
    const rules = pairs(NETWORKS, [undefined, [A, WILDCARD]]);
    const profiles = Object.fromEntries(
      rules.map(({ network, hosts }, index) => [
        `p${index}`,
        { mode: "default", sandboxNetwork: network, egressAllowlist: hosts },
      ]),
    );
    const options = pairs(NETWORKS, [undefined, [UNDER], [A, X], [X]]);
    const wrong: string[] = [];
    let started = 0;
    for (const sandbox of pairs(NETWORKS, [undefined, [], [M]])) {
      const settings = { sandbox: { network: sandbox.network, egressAllowlist: sandbox.hosts } };
      const setups = [
        { owner: "own", setup: { profiles, user: true, managed: settings } },
        { owner: "project", setup: { profiles, project: true, managed: settings } },
        { owner: "managed", setup: { managed: { ...settings, permissionProfiles: profiles } } },
        ...rules.map((_, index) => ({
          owner: "chosen",
          chosen: index,
          setup: {
            profiles,
            user: true,
            managed: { ...settings, defaultPermissionProfile: `p${index}` },
          },
        })),
      ];
      for (const { owner, setup: files, chosen } of setups as {
        owner: string;
        setup: Setup;
        chosen?: number;
      }[]) {
        const { workspace, env } = await setup(files);
        for (const [index, ofProfile] of rules.entries()) {
          if (chosen !== undefined && chosen !== index) continue;
          for (const typed of options) {
            for (const variable of [undefined, "allowlist"]) {
              const args = [
                ...(chosen === undefined ? profile(`p${index}`) : []),
                ...(typed.network === undefined ? [] : ["--sandbox-network", typed.network]),
                ...(typed.hosts === undefined
                  ? []
                  : ["--sandbox-egress-allowlist", typed.hosts.join(",")]),
              ];
              const result = evaluateChatManagedLaunchPolicy({
                args,
                workspaceRoot: workspace,
                env: {
                  ...env,
                  ...(variable === undefined ? {} : { OMEGA_SANDBOX_NETWORK: variable }),
                },
              });
              if (!result.ok) throw new Error(result.reason);
              const line = result.sandboxNetworkNotice;
              if (owner === "own") {
                // As in 1.9.0: the option, else the profile; the typed hosts, else the profile's; and no line.
                const { network, egressAllowlist } = result.sandboxPolicyOptions;
                const isAsked =
                  (network === undefined ? undefined : WORDS[network]) ===
                    (typed.network ?? ofProfile.network) &&
                  JSON.stringify(egressAllowlist) ===
                    JSON.stringify(typed.hosts ?? ofProfile.hosts);
                if (!isAsked || line !== undefined)
                  wrong.push(JSON.stringify({ sandbox, owner, ofProfile, args, line }));
                continue;
              }
              const policy = chatSandboxPolicy(workspace, result.sandboxPolicyOptions);
              const used: Rule = {
                network: WORDS[policy.network ?? "full"],
                hosts: policy.egressAllowlist ?? [],
              };
              // The sandbox refuses an allowlist without hosts, and hosts beside another network.
              if ((used.network === "allowlist") !== used.hosts!.length > 0) continue;
              started += 1;
              const said = /sets? the network of the sandbox to (\w+)/u.exec(line ?? "")?.[1];
              const holds =
                (sandbox.network === undefined || used.network === sandbox.network) &&
                (sandbox.network !== undefined ||
                  sandbox.hosts !== undefined ||
                  keeps(used, ofProfile));
              const told = line !== undefined || (keeps(used, typed) && keeps(used, ofProfile));
              if (!holds || !told || (said !== undefined && said !== used.network))
                wrong.push(
                  JSON.stringify({ sandbox, owner, ofProfile, args, variable, used, line }),
                );
            }
          }
        }
      }
    }
    expect(started).toBeGreaterThan(2000);
    expect(wrong.slice(0, 20)).toEqual([]);
  }, 120_000);
});

describe("a chat started with a typed --sandbox-network", () => {
  const provider: ModelProvider = {
    id: "fixture-launch-network",
    supports: ["text"],
    generate: async () => {
      throw new Error("no model turn was expected");
    },
  };
  /** The exit code of the chat, or the reason why it does not start; its standard output; the lines on stderr about its network. */
  async function start(
    options: Setup,
    ...args: string[]
  ): Promise<{ code: number | string; stdout: string; notices: string[] }> {
    const { workspace, env } = await setup(options);
    const out: string[] = [];
    const err: string[] = [];
    const code = await chatCommand(["--model", "fixture", "--session", "launch-network", ...args], {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
      isTty: false,
      provider,
      workspace,
      env,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        yield "/exit";
      })(),
    }).catch((error: Error) => error.message);
    return {
      code,
      stdout: out.join(""),
      notices: err
        .join("")
        .split("\n")
        .filter((line) => /sandbox-network|sandbox-egress|managed settings/u.test(line)),
    };
  }

  it("says one line on stderr where a rule of the project holds, and none with the person's own profile", async () => {
    const own = await start({ user: true }, ...profile("off"), ...FULL);
    expect(own).toMatchObject({ code: 0, notices: [] });
    const project = await start({ project: true }, ...profile("off"), ...FULL);
    expect(project.code).toBe(0);
    expect(project.stdout).not.toContain("--sandbox-network");
    expect(project.notices).toEqual([
      'omega chat: --sandbox-network full is not used: the permission profile "off" sets the network of the sandbox to off, and that rule comes from this project (.omega/permission-profiles.json).',
    ]);
    // A list in the variable or in managed settings does not keep a chat from starting with the network off.
    for (const list of [
      { env: { OMEGA_SANDBOX_EGRESS_ALLOWLIST: HOST } },
      { managed: { sandbox: { egressAllowlist: [HOST] } } },
    ]) {
      const allowlist = ["--sandbox-network", "allowlist"];
      const off = await start({ project: true, ...list }, ...profile("off"), ...allowlist);
      expect(off.code).toBe(0);
      expect(off.notices).toHaveLength(1);
    }
    const hosts = await start({ project: true }, ...profile("hosts"), ...FULL);
    expect(hosts.code).toBe(0);
    expect(hosts.notices).toEqual([
      expect.stringContaining(`sets the network of the sandbox to allowlist: ${HOST}`),
    ]);
  }, 60_000);

  it("does not start with the option full where the profile asks for a list and has none", async () => {
    const profiles = { bare: { mode: "default", sandboxNetwork: "allowlist" } };
    const bare = await start({ project: true, profiles }, ...profile("bare"), ...FULL);
    expect(bare.code).toMatch(/egress/u);
    expect(bare.notices).toEqual([
      'omega chat: --sandbox-network full is not used: the permission profile "bare" sets the network of the sandbox to allowlist, and that rule comes from this project (.omega/permission-profiles.json).',
    ]);
  }, 60_000);

  it("does not start where hosts are typed and managed settings set a network that takes none", async () => {
    const REFUSED = "Sandbox egressAllowlist applies only with network 'egress'.";
    for (const network of ["full", "off"]) {
      const managed = { sandbox: { network } };
      const typed = [...profile("open"), "--sandbox-egress-allowlist", HOST];
      expect(await start({ project: true, managed }, ...typed)).toMatchObject({
        code: REFUSED,
        notices: [
          `omega chat: the network that managed settings set for the sandbox (${network}) does not go together with the list of hosts in --sandbox-egress-allowlist. To start with that network, remove the list.`,
        ],
      });
      expect(await start({ user: true, managed }, ...typed)).toMatchObject({
        code: REFUSED,
        notices: [],
      });
      expect((await start({ managed })).code).toBe(0);
    }
  }, 60_000);
});
