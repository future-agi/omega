/**
 * The sign-in screens behind the chat's input guard: a pasted key goes into the key fields as before, a paste at the
 * login menus chooses nothing, and the terms card takes a pressed `y`, never a pasted one.
 */
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiKeyOverlay } from "./components/ApiKeyOverlay.js";
import { AuthOverlay, SubscriptionTermsCard } from "./components/AuthOverlay.js";
import { McpSecretOverlay } from "./components/McpSecretOverlay.js";
import { OnboardingWizard } from "./components/OnboardingWizard.js";
import { ProviderKeyOverlay } from "./components/ProviderKeyOverlay.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "./theme.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const START = "\u001b[200~";
const END = "\u001b[201~";
const VALUE = ["not", "a", "real", "value"].join("-");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function Guarded({ children }: { readonly children: ReactNode }) {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => {}, metaChordIsLive: () => false });
  return children;
}

async function write(
  stdin: { write(data: string): void },
  ...reads: readonly string[]
): Promise<void> {
  for (const read of reads) {
    stdin.write(read);
    await sleep(20);
  }
}

/** One paste as a terminal can hand it over: whole, in pieces, and with the line break it was copied with. */
const pastesOf = (text: string): readonly (readonly [string, readonly string[]])[] => [
  ["in one read", [`${START}${text}${END}`]],
  ["marker by marker", [START, text, END]],
  ["cut in the middle", [`${START}${text.slice(0, 7)}`, `${text.slice(7)}${END}`]],
];
const PASTES = pastesOf(VALUE);
const WORDS = "some pasted words";

const FIELDS: readonly (readonly [string, (save: (value: string) => void) => ReactNode])[] = [
  [
    "the API key field",
    (save) => <ApiKeyOverlay theme={defaultTuiTheme} onSubmit={(_vendor, value) => save(value)} />,
  ],
  [
    "the API key field of one vendor",
    (save) => (
      <ApiKeyOverlay
        theme={defaultTuiTheme}
        vendor="together"
        onSubmit={(_vendor, value) => save(value)}
      />
    ),
  ],
  [
    "the provider key field",
    (save) => <ProviderKeyOverlay theme={defaultTuiTheme} provider="example" onSubmit={save} />,
  ],
  [
    "the secret field",
    (save) => <McpSecretOverlay theme={defaultTuiTheme} envVarName="EXAMPLE" onSubmit={save} />,
  ],
];

describe.each(FIELDS)("a paste into %s", (_field, screen) => {
  it.each(PASTES)("%s is the value, and a pressed Enter saves it", async (_how, reads) => {
    const save = vi.fn();
    const { stdin, lastFrame } = render(<Guarded>{screen(save)}</Guarded>);
    await sleep(50);
    await write(stdin, ...reads);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•".repeat(VALUE.length)));
    expect(save).not.toHaveBeenCalled();
    await write(stdin, "\r");
    await vi.waitFor(() => expect(save.mock.calls).toEqual([[VALUE]]));
  });
});

describe("a paste at a login menu", () => {
  it("does not keep one that may be a key, and chooses nothing", async () => {
    const [choose, stray] = [vi.fn(), vi.fn()];
    const { stdin, lastFrame } = render(
      <Guarded>
        <AuthOverlay theme={defaultTuiTheme} onChoose={choose} onStrayInput={stray} />
      </Guarded>,
    );
    await sleep(50);
    await write(stdin, `${START}${VALUE}${END}`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that text is not kept"));
    expect(choose).not.toHaveBeenCalled();
    expect(stray).not.toHaveBeenCalled();
  });

  it.each(pastesOf(WORDS))(
    "%s is kept as text and chooses nothing, and a pressed key still chooses",
    async (_how, reads) => {
      const [choose, stray] = [vi.fn(), vi.fn()];
      const { stdin } = render(
        <Guarded>
          <AuthOverlay theme={defaultTuiTheme} onChoose={choose} onStrayInput={stray} />
        </Guarded>,
      );
      await sleep(50);
      await write(stdin, ...reads);
      await vi.waitFor(() => expect(stray.mock.calls.flat().join("")).toBe(WORDS));
      expect(choose).not.toHaveBeenCalled();
      await write(stdin, "\u001b[B", "\u001b[A", "\r");
      await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
    },
  );

  const firstRunMenu = async (reads: readonly string[]) => {
    const [pick, start, login, stray] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const { stdin, lastFrame } = render(
      <Guarded>
        <OnboardingWizard
          theme={defaultTuiTheme}
          options={[
            {
              vendor: "openai",
              label: "OpenAI",
              defaultModel: "example",
              configured: false,
              via: "none",
            },
          ]}
          onPickModel={pick}
          onInit={() => {}}
          onFinish={() => {}}
          onQuickStart={start}
          onSkip={() => {}}
          onLogin={login}
          onStrayInput={stray}
        />
      </Guarded>,
    );
    await sleep(50);
    await write(stdin, ...reads);
    return { lastFrame, stray, chosen: [pick, start, login] };
  };

  it.each(pastesOf(WORDS))(
    "%s goes from the first-run menu to the message",
    async (_how, reads) => {
      const { stray, chosen } = await firstRunMenu(reads);
      await vi.waitFor(() => expect(stray.mock.calls.flat().join("")).toBe(WORDS));
      for (const choice of chosen) expect(choice).not.toHaveBeenCalled();
    },
  );

  it("is left out by the first-run menu when it may be a key, and chooses nothing", async () => {
    const { lastFrame, stray, chosen } = await firstRunMenu([`${START}${VALUE}${END}`]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that text is not kept"));
    for (const call of [stray, ...chosen]) expect(call).not.toHaveBeenCalled();
  });
});

describe("the subscription terms card", () => {
  async function card() {
    const [accept, decline] = [vi.fn(), vi.fn()];
    const { stdin } = render(
      <Guarded>
        <SubscriptionTermsCard
          theme={defaultTuiTheme}
          notice="Example terms."
          onAccept={accept}
          onDecline={decline}
        />
      </Guarded>,
    );
    await sleep(CONSENT_SHORTCUT_ARM_MS + 50);
    return { stdin, accept, decline };
  }

  it.each(["y", "Y"])("a pressed %s accepts", async (key) => {
    const { stdin, accept, decline } = await card();
    await write(stdin, key);
    await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1));
    expect(decline).not.toHaveBeenCalled();
  });

  it.each(["n", "\u001b", "\u0003"])("a pressed %j goes back", async (key) => {
    const { stdin, accept, decline } = await card();
    await write(stdin, key);
    await vi.waitFor(() => expect(decline).toHaveBeenCalledTimes(1));
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([[`${START}y${END}`], [START, "y", END], [`${START}n${END}`], [`${START}\r${END}`]])(
    "a paste is no answer (%j), and a pressed y after it is",
    async (...reads) => {
      const { stdin, accept, decline } = await card();
      await write(stdin, ...reads);
      await sleep(50);
      expect([accept.mock.calls.length, decline.mock.calls.length]).toEqual([0, 0]);
      await write(stdin, "y");
      await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1));
    },
  );
});
