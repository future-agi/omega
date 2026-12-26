import { useState, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme as theme } from "../theme.js";
import { buildTranscriptEntries } from "../transcript-source.js";
import { ApiKeyOverlay } from "./ApiKeyOverlay.js";
import { CommandPalette } from "./CommandPalette.js";
import { Composer } from "./Composer.js";
import { GatewayModelPicker } from "./GatewayModelPicker.js";
import { McpSecretOverlay } from "./McpSecretOverlay.js";
import { ModelPicker } from "./ModelPicker.js";
import { ProviderKeyOverlay } from "./ProviderKeyOverlay.js";
import { ResourceManager } from "./ResourceManager.js";
import { SessionPicker } from "./SessionPicker.js";
import { FIRST_VIEW } from "../team-draw.js";
import { TeamBoardModel } from "../team-rows.js";
import { TeamBoard } from "./TeamBoard.js";
import { ToolsExplorerOverlay } from "./ToolsExplorerOverlay.js";
import { TranscriptPager } from "./TranscriptPager.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

/** Both bytes a terminal sends for Backspace, between letters, in one text. */
const TYPED = "abxy\x7f\x08cdz\x7fe";
const LEFT = "abcde";

async function drawn(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

const none = (): void => {};
function Message({ history = [] }: { readonly history?: readonly string[] }): ReactElement {
  const [value, setValue] = useState("");
  return (
    <Composer theme={theme} value={value} onChange={setValue} onSubmit={none} history={history} />
  );
}
const sessions = [
  { id: "s1", turns: 1, createdAt: "2026-06-23T10:00:00Z", current: false, title: "one" },
];

describe("Backspace inside typed text", () => {
  it.each<readonly [string, string, () => ReactElement]>([
    ["the message", "", () => <Message />],
    ["the search in earlier messages", "\x12", () => <Message history={["one"]} />],
    [
      "the command palette",
      "",
      () => <CommandPalette theme={theme} commands={[]} onSelect={none} onCancel={none} />,
    ],
    [
      "the search in the list of models",
      "/",
      () => (
        <ModelPicker
          theme={theme}
          options={[
            { vendor: "openai", label: "ABCDE", defaultModel: "gpt-5.5", configured: true },
          ]}
          onSelect={none}
          onSelectModel={none}
        />
      ),
    ],
    [
      "the gateway model filter",
      "",
      () => <GatewayModelPicker theme={theme} models={[]} onSelect={none} />,
    ],
    [
      "the session filter",
      "/",
      () => <SessionPicker theme={theme} sessions={sessions} onResume={none} onCancel={none} />,
    ],
    [
      "the tool search",
      "",
      () => <ToolsExplorerOverlay theme={theme} tools={[]} totalCatalogCount={0} />,
    ],
    [
      "the resource manager filter",
      "/",
      () => (
        <ResourceManager
          theme={theme}
          tabs={[
            {
              id: "agents",
              label: "agents",
              items: [{ id: "a", label: "Researcher", detail: "" }],
            },
          ]}
          onAction={none}
          onClose={none}
        />
      ),
    ],
    [
      "the transcript search",
      "/",
      () => (
        <TranscriptPager
          theme={theme}
          source={buildTranscriptEntries([], undefined)}
          raw={false}
          rows={10}
          onClose={none}
          onToggleRaw={none}
        />
      ),
    ],
    [
      "the search of the team board",
      "/",
      () => (
        <TeamBoard
          theme={theme}
          board={new TeamBoardModel("a job", Date.now())}
          view={{ current: FIRST_VIEW }}
          columns={100}
          rows={24}
          others={0}
          elsewhere={() => 0}
          part={() => undefined}
          controls={() => false}
          onEffect={none}
        />
      ),
    ],
  ])("corrects %s", async (_name, opening, field) => {
    const view = render(field());
    await drawn();
    if (opening.length > 0) view.stdin.write(opening);
    await drawn();
    view.stdin.write(TYPED);
    await drawn();
    expect(view.lastFrame()).toContain(LEFT);
    view.stdin.write("\x7f\x7f\x08");
    await drawn();
    expect(view.lastFrame()).not.toContain("abc");
    expect(view.lastFrame()).toContain("ab");
  });

  const hidden = (onSubmit: (value: string) => void): readonly (() => ReactElement)[] => [
    () => <ApiKeyOverlay theme={theme} vendor="mistral" onSubmit={(_vendor, key) => onSubmit(key)} />,
    () => <ProviderKeyOverlay theme={theme} provider="acme" onSubmit={onSubmit} />,
    () => <McpSecretOverlay theme={theme} envVarName="TOKEN" onSubmit={onSubmit} />,
  ];

  it.each([0, 1, 2])(
    "corrects a hidden field, and only an Enter of its own sends it (%i)",
    async (index) => {
      const onSubmit = vi.fn();
      const view = render(hidden(onSubmit)[index]!());
      await drawn();
      view.stdin.write(`${TYPED}\r`);
      await drawn();
      expect(onSubmit).not.toHaveBeenCalled();
      view.stdin.write("fgh");
      view.stdin.write("\x7f\x08");
      view.stdin.write("\r");
      view.stdin.write("\r");
      expect(onSubmit.mock.calls).toEqual([[`${LEFT}f`]]);
    },
  );

  it.each([0, 1, 2])("reads a pasted hidden field as text (%i)", async (index) => {
    const onSubmit = vi.fn();
    const view = render(hidden(onSubmit)[index]!());
    await drawn();
    view.stdin.write("\x1b[200~key-1\r\x1b[201~");
    await drawn();
    expect(onSubmit).not.toHaveBeenCalled();
    view.stdin.write("\r");
    expect(onSubmit.mock.calls).toEqual([["key-1"]]);
  });
});
