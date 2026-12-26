import { setTimeout as pause } from "node:timers/promises";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MigrationPlan } from "../../../migrate/types.js";
import { parseElicitationSchema } from "../../elicitation.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme as theme } from "../theme.js";
import { useTerminalInputGuard } from "../use-terminal-input-guard.js";
import { AuthOverlay, SubscriptionTermsCard } from "./AuthOverlay.js";
import { ElicitationForm } from "./ElicitationForm.js";
import { MigrateWizardOverlay } from "./MigrateWizardOverlay.js";
import { ModelPicker } from "./ModelPicker.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { ResourceManager } from "./ResourceManager.js";

/** A form, a list or a menu that a key can reach before it was read: the key is not used, the screen says so, and the next press counts. */
const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

/** The chat: its guard stands in front of all keys. */
function Chat({ children }: { readonly children: ReactElement }): ReactElement {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => undefined });
  return children;
}

type View = ReturnType<typeof render>;
interface Kind {
  readonly name: string;
  readonly draw: (chosen: () => void) => ReactElement;
  /** Brings its question up. */
  readonly ask?: (view: View) => Promise<void>;
  readonly shows: string;
  readonly key: string;
  readonly says: RegExp;
}

const none = (): void => undefined;
const plan: MigrationPlan = {
  workspaceRoot: "/work/repo",
  selectedSources: ["codex"],
  rows: [],
  targetFiles: [],
  instructions: [],
  mcpServers: [],
  rulesAndHooks: [],
  frameworkConfigs: [],
};
const question = parseElicitationSchema({
  serverName: "greeter",
  message: "Subscribe?",
  requestedSchema: {
    type: "object",
    properties: { subscribe: { type: "boolean", title: "Subscribe?" } },
  },
});
const ENTER_AGAIN = /press Enter again/u;

const KINDS: readonly Kind[] = [
  {
    name: "/migrate",
    draw: (chosen) => <MigrateWizardOverlay theme={theme} plan={plan} onApply={chosen} />,
    shows: "atomic apply",
    key: "\r",
    says: ENTER_AGAIN,
  },
  {
    name: "deleting an entry",
    draw: (chosen) => (
      <ResourceManager
        theme={theme}
        tabs={[
          {
            id: "schedules",
            label: "schedules",
            canDelete: true,
            items: [{ id: "task-1", label: "task-1" }],
          },
        ]}
        columns={100}
        rows={24}
        onAction={(_tab, _item, action) => void (action === "delete" && chosen())}
        onClose={none}
      />
    ),
    ask: async (view) => view.stdin.write("d"),
    shows: "enter to delete",
    key: "\r",
    says: ENTER_AGAIN,
  },
  {
    name: "an expensive model",
    draw: (chosen) => (
      <ModelPicker
        theme={theme}
        options={[
          {
            vendor: "google",
            label: "Google",
            defaultModel: "gemini-2.5-flash",
            configured: true,
            via: "env",
          },
        ]}
        currentVendor="google"
        currentModel="gemini-2.5-flash"
        onSelect={none}
        onSelectModel={chosen}
        onCancel={none}
        usageVolume={{ totalTokens: 100_000_000 }}
        modelRates={{
          "gemini-2.5-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: true },
          "gemini-2.5-pro": { inputPer1MUsd: 1.25, outputPer1MUsd: 5, provisional: true },
        }}
      />
    ),
    ask: async ({ stdin, lastFrame }) => {
      stdin.write("\r");
      const row = await vi.waitFor(() => {
        const found = /(\d+)\. gemini-2\.5-pro\s/u.exec(lastFrame() ?? "")?.[1];
        expect(found).toBeDefined();
        return found!;
      });
      stdin.write(row);
    },
    shows: "enter/y switch anyway",
    key: "\r",
    says: ENTER_AGAIN,
  },
  {
    name: "sign-in terms",
    draw: (chosen) => (
      <SubscriptionTermsCard theme={theme} notice="The terms." onAccept={chosen} onDecline={none} />
    ),
    shows: "y acknowledge",
    key: "y",
    says: /press y again/u,
  },
  {
    name: "a server's question",
    draw: (chosen) => (
      <ElicitationForm
        theme={theme}
        request={question}
        onSubmit={chosen}
        onDecline={none}
        onCancel={none}
      />
    ),
    ask: async (view) => view.stdin.write("\t"),
    shows: "Subscribe?",
    key: "\r",
    says: ENTER_AGAIN,
  },
  {
    name: "the login menu",
    draw: (chosen) => <AuthOverlay theme={theme} onChoose={chosen} openedItself />,
    shows: "paste a key",
    key: "\r",
    says: ENTER_AGAIN,
  },
  {
    name: "the first guide",
    draw: (chosen) => (
      <OnboardingWizard
        theme={theme}
        options={[
          {
            vendor: "anthropic",
            label: "Anthropic",
            defaultModel: "claude-opus-4-8",
            configured: true,
            via: "connect",
          },
        ]}
        onPickModel={none}
        onInit={none}
        onFinish={none}
        onQuickStart={chosen}
        onSkip={none}
        openedItself
      />
    ),
    shows: "how do you want to start?",
    key: "\r",
    says: ENTER_AGAIN,
  },
];

/** The question is on the screen, and its key came at once. */
async function pressedEarly({ draw, ask, shows, key, says }: Kind) {
  const chosen = vi.fn();
  const view = render(<Chat>{draw(chosen)}</Chat>);
  const has = (text: string | RegExp): Promise<void> =>
    vi.waitFor(() => expect(view.lastFrame()).toMatch(text));
  await pause(30);
  await ask?.(view);
  await has(shows);
  view.stdin.write(key);
  await has(says);
  expect(chosen).not.toHaveBeenCalled();
  return { chosen, view, press: (): void => void view.stdin.write(key) };
}

describe("a key that comes before a question can be read", () => {
  it.each(KINDS)("$name says so, and the next press counts", async (kind) => {
    const { chosen, press } = await pressedEarly(kind);
    await pause(600);
    press();
    await vi.waitFor(() => expect(chosen).toHaveBeenCalledTimes(1), { timeout: 1_000 });
  });

  it.each(
    KINDS.flatMap((kind) => [
      { ...kind, other: "Esc", keys: "\u001b", after: 100 },
      { ...kind, other: "Esc", keys: "\u001b", after: 350 },
      { ...kind, other: "an arrow", keys: "\u001b[B", after: 350 },
    ]),
  )("$name: $other $after ms behind the second press takes it back", async (kind) => {
    const { chosen, press, view } = await pressedEarly(kind);
    await pause(650);
    press();
    await pause(kind.after);
    view.stdin.write(kind.keys);
    await pause(700);
    expect(chosen).not.toHaveBeenCalled();
  });

  it.each(
    KINDS.flatMap((kind) => [
      { ...kind, first: 375, every: 180 }, // a Mac with a slow repeat
      { ...kind, first: 700, every: 35 },
    ]),
  )(
    "$name does not take it for the next press when it is held down: $first/$every ms",
    async (kind) => {
      const { chosen, press } = await pressedEarly(kind);
      await pause(kind.first);
      for (let repeat = 0; repeat < 8; repeat += 1) {
        press();
        await pause(kind.every);
      }
      await pause(550);
      expect(chosen).not.toHaveBeenCalled();
      press();
      await vi.waitFor(() => expect(chosen).toHaveBeenCalledTimes(1), { timeout: 700 });
    },
  );
});
