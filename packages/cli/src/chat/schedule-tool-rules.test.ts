/** A `tools.deny` or `tools.ask` rule holds for a command that a schedule runs, when the schedule is made and before each run. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ManagedToolPolicy,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";
import { createReadRootSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import {
  admitScheduleTrigger,
  checkMonitorTick,
  type MonitorOrigin,
  ScheduleRefusedError,
} from "./schedule-monitor-admission.js";
import { toolRulesForSchedule } from "./tool-rule-commands.js";
import type { ChatConfirmRequest } from "./types.js";

/** Each starts `tool a`. */
const LINES = ["tool a", "ls && tool a", "$NOT_SET tool a", "echo $(tool a)", "sh -c 'tool a'"];
const OTHER_LINES = ["test -f out.json", "echo tool a", "ls && other a"];
const ORIGINS = ["operator", "model"] as const;

let root: string;
let sandbox: ReadRootSandbox;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-schedule-rules-")));
  sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

const inspect: Parameters<typeof checkMonitorTick>[1] = (command) =>
  sandbox.inspectCommand(command);
const rules =
  (own?: ManagedToolPolicy) =>
  (command: string): ReturnType<typeof toolRulesForSchedule> =>
    toolRulesForSchedule(command, sandbox, root, {}, own && { name: "mine", tools: own });

/** Writes the managed settings; undefined: there are none. */
function manage(text: string | undefined): void {
  const file = path.join(root, text === undefined ? "none.json" : "managed.json");
  if (text !== undefined) writeFileSync(file, text);
  setManagedSettingsSystemPathForTests(file);
}

/** Makes a schedule for `command`. `yes`: the answer to the card; undefined: nobody can answer. */
async function schedule(
  command: string,
  origin: MonitorOrigin,
  own?: ManagedToolPolicy,
  yes?: boolean,
) {
  const cards: ChatConfirmRequest[] = [];
  const confirm = async (card: ChatConfirmRequest): Promise<boolean> => {
    cards.push(card);
    return yes === true;
  };
  const made = await admitScheduleTrigger(
    { kind: "monitor", check: { kind: "command", command } },
    { inspect, confirm: yes === undefined ? undefined : confirm, toolRules: rules(own) },
    origin,
  ).catch((error: unknown) => error as ScheduleRefusedError);
  if (made instanceof Error) return { refused: made.message, cards };
  if (made.kind !== "monitor" || made.check.kind !== "command") throw new Error("unreachable");
  return { check: made.check, cards };
}

describe("a tool rule about a command that a schedule runs", () => {
  it.each(ORIGINS)(
    "that denies: no such schedule is made, whoever asks for it: %s",
    async (origin) => {
      for (const command of LINES) {
        manage(JSON.stringify({ tools: { deny: ["shell:tool a*"] } }));
        const managed = await schedule(command, origin, undefined, true);
        expect(managed.refused, command).toContain('managed policy rule "shell:tool a*"');
        expect(managed.cards, command).toEqual([]);
        manage(undefined);
        const own = await schedule(command, origin, { deny: ["terminal_exec:tool a*"] }, true);
        expect(own.refused, command).toContain('Blocked by permission profile "mine"');
      }
    },
  );

  it("that denies stops a schedule that was made before", async () => {
    manage(undefined);
    for (const command of LINES) {
      const { check } = await schedule(command, "operator", undefined, true);
      expect(await checkMonitorTick(check!, inspect, rules()), command).toEqual({ run: true });
      const verdict = await checkMonitorTick(check!, inspect, rules({ deny: ["shell:tool a*"] }));
      expect(verdict, command).toEqual({
        run: false,
        stop: 'Blocked by permission profile "mine"',
      });
    }
  });

  it.each(ORIGINS)(
    "that asks: the schedule is made and runs with a yes alone: %s",
    async (origin) => {
      manage(JSON.stringify({ tools: { ask: ["shell:tool a*"] } }));
      const [command] = LINES as [string];
      const yes = await schedule(command, origin, undefined, true);
      expect(yes.cards.map(({ factor }) => factor)).toEqual(["tool_rule_asks"]);
      expect(await checkMonitorTick(yes.check!, inspect, rules())).toEqual({ run: true });
      expect((await schedule(command, origin, undefined, false)).refused).toMatch(/not confirmed/);
      expect((await schedule(command, origin)).refused).toMatch(/this surface cannot ask/);
      // A yes that stands in the file of the schedules is none.
      const stored = { kind: "command" as const, command, confirmed: ["tool_rule_asks"] };
      expect(await checkMonitorTick(stored, inspect, rules())).toMatchObject({ run: false });
    },
  );

  it("changes nothing for another command, or without a rule", async () => {
    for (const settings of [undefined, '{"tools":{"deny":["shell:tool a*"]}}']) {
      manage(settings);
      for (const command of OTHER_LINES) {
        const { check, cards } = await schedule(command, "model", undefined, false);
        expect([check?.confirmed, cards], command).toEqual([[], []]);
        expect(await checkMonitorTick(check!, inspect, rules()), command).toEqual({ run: true });
      }
    }
  });

  it("refuses where the managed settings cannot be read", async () => {
    manage("{");
    expect((await schedule("ls", "operator", undefined, true)).refused).toMatch(/managed settings/);
  });
});
