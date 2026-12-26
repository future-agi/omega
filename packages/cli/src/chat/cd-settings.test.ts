/** What a person set in a chat is still set after `/cd`, and nothing the person took away comes back. */
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  carriedSettings,
  startedWithCarriedSettings,
  withCarriedSettings,
} from "./carried-settings.js";
import {
  argsWithFullPaths,
  argsWithSettings,
  settingsForNextChat,
  type ChatSettingsNow,
  type ModeRulesThere,
} from "./cd-settings.js";
import { createChatHardBudgetController, hardBudgetSpentUsd } from "./hard-budget.js";
import { FULL_ACCESS_LAUNCH_FLAGS, type ChatPermissionMode } from "./operator-state.js";
import { createStartupPermissions } from "./tui/startup-permissions.js";
import { createTuiTurnQueue } from "./tui/turn-queue.js";

const NOW: ChatSettingsNow = { mode: "default", launchMode: "default", browser: "auto" };
const ANY: ModeRulesThere = { folder: "/to", allowed: () => true };
const next = (
  now: Partial<ChatSettingsNow>,
  args: readonly string[] = [],
  there: Partial<ModeRulesThere> = {},
) => settingsForNextChat({ ...NOW, ...now }, args, { ...ANY, ...there });

afterEach(() => startedWithCarriedSettings({}));

describe("the permission mode after /cd", () => {
  it.each(["default", "auto-edit", "plan"] as const)("%s goes along", (mode) => {
    for (const launchMode of ["default", "auto-edit", "plan", "full-access"] as const)
      expect(next({ mode, launchMode }, ["--full-access"])).toEqual({
        carried: { mode },
        fullAccess: false,
        notes: [],
      });
  });

  it("full access stays when the chat was started with it and still has it", () => {
    for (const flag of FULL_ACCESS_LAUNCH_FLAGS)
      expect(next({ mode: "full-access", launchMode: "full-access" }, [flag])).toEqual({
        carried: {},
        fullAccess: true,
        notes: [],
      });
  });

  it("full access that was turned on inside the chat ends, and the chat says so", () => {
    const { carried, fullAccess, notes } = next({ mode: "full-access", launchMode: "default" }, [
      "--full-access",
    ]);
    expect({ carried, fullAccess }).toEqual({ carried: { mode: "default" }, fullAccess: false });
    expect(notes).toEqual([expect.stringContaining("turned on inside the chat")]);
  });

  it("full access from settings stays only where the settings there give it too", () => {
    const now = { mode: "full-access", launchMode: "full-access" } as const;
    expect(next(now, [], { startMode: "full-access" })).toEqual({
      carried: {},
      fullAccess: false,
      notes: [],
    });
    expect(next(now).carried).toEqual({ mode: "default" });
    expect(next(now).notes).toHaveLength(1);
  });

  it("the settings of the new folder make it stricter, never looser", () => {
    const order: ChatPermissionMode[] = ["plan", "default", "auto-edit"];
    for (const mode of order)
      for (const folderMode of [...order, "full-access"] as const) {
        const { carried, notes } = next({ mode }, [], { folderMode });
        const stricter =
          folderMode !== "full-access" && order.indexOf(folderMode) < order.indexOf(mode);
        expect(carried.mode, `${mode} in a folder with ${folderMode}`).toBe(
          stricter ? folderMode : mode,
        );
        expect(notes).toEqual(
          stricter ? [expect.stringContaining(`permission mode ${folderMode}`)] : [],
        );
      }
    const full = next({ mode: "full-access", launchMode: "full-access" }, ["--yolo"], {
      folderMode: "plan",
    });
    expect(full).toMatchObject({ carried: { mode: "plan" }, fullAccess: false });
  });

  it("the company's rules make it stricter, and the chat says so", () => {
    const { carried, notes } = next({ mode: "auto-edit" }, [], {
      allowed: (mode) => mode === "plan",
    });
    expect(carried).toEqual({ mode: "plan" });
    expect(notes).toEqual([expect.stringContaining("Your organization's rules")]);
  });

  it("says that what was allowed for this chat only stays behind", () => {
    expect(next({ grants: true }).notes).toHaveLength(1);
    expect(next({ grants: false }).notes).toEqual([]);
  });
});

describe("the start flags after /cd", () => {
  const args = (
    from: readonly string[],
    now: Partial<ChatSettingsNow> = {},
    fullAccess = false,
    env: NodeJS.ProcessEnv = {},
  ) => argsWithSettings(from, { ...NOW, ...now }, fullAccess, env);

  it("a full-access flag goes when full access goes", () => {
    for (const flag of FULL_ACCESS_LAUNCH_FLAGS) {
      expect(args([flag, "--tui"])).toEqual(["--tui"]);
      expect(args([flag, "--tui"], {}, true)).toEqual([flag, "--tui"]);
    }
  });

  it("what was changed in the chat takes the place of its flag", () => {
    const typed = [
      "--browser-approve",
      "--effort",
      "max",
      "--permission-profile=loose",
      "--max-budget-usd",
      "1",
    ];
    expect(
      args(typed, { browser: "approve", effort: "low", profile: "careful", verify: "deep" }),
    ).toEqual([
      "--max-budget-usd",
      "1",
      "--browser-approve",
      "--permission-profile",
      "careful",
      "--effort",
      "low",
      "--verify-tree=deep",
    ]);
    expect(args(typed)).toEqual([
      "--effort",
      "max",
      "--permission-profile=loose",
      "--max-budget-usd",
      "1",
    ]);
  });

  it("a profile that managed settings chose is not named, and any other is", () => {
    const network = ["--sandbox-network", "full"];
    expect(args(network, { profile: "careful", companyProfile: true })).toEqual(network);
    for (const chosen of [{ companyProfile: false }, {}])
      expect(args(network, { profile: "careful", ...chosen })).toEqual([
        ...network,
        "--permission-profile",
        "careful",
      ]);
  });

  it("teams that were turned off stay off, and on stays on", () => {
    expect(args(["--society-auto", "--tui"], { teams: false })).toEqual([
      "--tui",
      "--no-society-auto",
    ]);
    expect(args(["--no-society-auto"], { teams: true })).toEqual(["--society-auto"]);
    expect(args(["--society-auto"])).toEqual(["--society-auto"]);
  });

  it("the flags that a chat keeps in its environment are there again", () => {
    expect(
      args([], {}, false, { OMEGA_SESSION_MESSAGING: "1", OMEGA_CONTRACT_VERIFIER: "on" }),
    ).toEqual(["--contract-verifier=on", "--session-messaging"]);
    expect(
      args([], {}, false, { OMEGA_SESSION_MESSAGING: "0", OMEGA_CONTRACT_VERIFIER: "true" }),
    ).toEqual([]);
  });

  it("a relative file stays the one it was", () => {
    const workspace = path.resolve("/here/ws"),
      cwd = path.resolve("/here");
    const full = argsWithFullPaths(
      [
        "--memory-store",
        "m.json",
        "--session-store=s.json",
        "--plugin-dir",
        "../plug",
        "--atif-path",
        "run.json",
        "--model",
        "m.json",
        "--output-schema",
        path.resolve("/x/s.json"),
        "--brain-dir",
      ],
      { workspace, cwd },
    );
    expect(full).toEqual([
      "--memory-store",
      path.join(workspace, "m.json"),
      `--session-store=${path.join(workspace, "s.json")}`,
      "--plugin-dir",
      path.join(cwd, "plug"),
      "--atif-path",
      path.join(cwd, "run.json"),
      "--model",
      "m.json",
      "--output-schema",
      path.resolve("/x/s.json"),
      "--brain-dir",
    ]);
    expect(
      argsWithFullPaths(full, { workspace: path.resolve("/there"), cwd: path.resolve("/there") }),
    ).toEqual(full);
  });
});

describe("what no flag says", () => {
  const taken = (settings: Parameters<typeof withCarriedSettings>[1]) => {
    startedWithCarriedSettings(withCarriedSettings({}, settings));
    return carriedSettings();
  };

  it("the next chat takes over the mode and what the cap has counted", () => {
    expect(taken({ mode: "plan", spentUsd: 0.25 })).toEqual({ mode: "plan", spentUsd: 0.25 });
    expect(taken({ mode: "auto-edit" })).toEqual({ mode: "auto-edit" });
    expect(taken({ spentUsd: 0 })).toEqual({ spentUsd: 0 });
    expect(taken({})).toEqual({});
    expect(withCarriedSettings({ A: "1" }, undefined)).toEqual({ A: "1" });
  });

  it("full access is never taken over, and nothing is from a value it does not know", () => {
    for (const value of ["full-access", "plan:", "plan:-1", "default:1e9", "PLAN", "", "plan;x"]) {
      startedWithCarriedSettings({ OMEGA_CHAT_CARRIED: value });
      expect(carriedSettings(), value).toEqual({});
    }
  });

  it("the cap goes on from there, and many moves never gain a call", () => {
    const cap = (spentUsd?: number) =>
      createChatHardBudgetController({
        budgetUsd: 1,
        getContext: () => ({ providerId: "p", model: "m" }),
        spentUsd,
      });
    expect(hardBudgetSpentUsd(undefined)).toBeUndefined();
    expect(hardBudgetSpentUsd(cap())).toBe(0);
    let spent = 0.1 + 0.2;
    for (let move = 0; move < 50; move += 1) {
      const before = spent;
      spent = hardBudgetSpentUsd(cap(taken({ spentUsd: spent }).spentUsd))!;
      expect(spent).toBeGreaterThanOrEqual(before);
    }
    expect(spent).toBeCloseTo(0.3, 6);
    const stopped = cap(1);
    expect(() => stopped.assertCanSpend()).toThrow(/^Cost limit reached \(\$1\.00 of \$\d+\.\d\d used\)/u);
    expect(hardBudgetSpentUsd(stopped)).toBe(1);
  });

  it("the full screen starts in that mode, before a flag of the first start", () => {
    const launchMode = (args: readonly string[]) =>
      createStartupPermissions(
        args,
        {} as never,
        () => createTuiTurnQueue(),
        () => undefined,
        () => undefined,
      ).launchMode;
    startedWithCarriedSettings({ OMEGA_CHAT_CARRIED: "plan" });
    expect(launchMode(["--mode", "auto-edit"])).toBe("plan");
    startedWithCarriedSettings({});
    expect(launchMode(["--mode", "auto-edit"])).toBe("auto-edit");
  });
});
