import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReusableLoginEntry } from "../reusable-login.js";
import type { TuiModelOption } from "./types.js";
import {
  FOUND_LOGIN_LOOK_MS,
  FOUND_LOGIN_SOON_MS,
  useFoundLogins,
  type FoundLoginsHost,
} from "./use-found-logins.js";

const codex: ReusableLoginEntry = { vendor: "codex", source: "file" };
const claude: ReusableLoginEntry = { vendor: "claude-code", source: "file" };
const unchecked: ReusableLoginEntry = { vendor: "claude-code", source: "binary-unchecked" };

/** The disk answers in its own time, also while the clock of the test stands still. */
const realTimeout = setTimeout;
const answered = (): Promise<void> => new Promise((resolve) => realTimeout(resolve, 30));

function Probe(host: FoundLoginsHost) {
  const { now, inMenu } = useFoundLogins(host);
  return <Text>{`now=${now.join()} menu=${inMenu.map((entry) => entry.vendor).join()}`}</Text>;
}

describe("a sign-in finished in another window", () => {
  let dir: string;
  let found: readonly ReusableLoginEntry[];
  let host: FoundLoginsHost;
  const read = vi.fn(() => found);
  const say = vi.fn();
  const onStoreChanged = vi.fn();
  const look = async (times = 1): Promise<void> => {
    for (let time = 0; time < times; time += 1) {
      await vi.advanceTimersByTimeAsync(FOUND_LOGIN_LOOK_MS);
      await answered();
    }
    await vi.advanceTimersByTimeAsync(200);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(path.join(tmpdir(), "omega-found-logins-"));
    found = [];
    host = {
      atLaunch: [],
      read,
      watching: true,
      menuOpen: false,
      options: [],
      env: { OMEGA_HOME: dir, HOME: dir },
      onStoreChanged,
      say,
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is on the start screen within one look, without a line of its own", async () => {
    const { lastFrame, unmount } = render(<Probe {...host} />);
    expect(lastFrame()).toBe("now= menu=");
    found = [codex];
    await look();
    expect(lastFrame()).toBe("now=codex menu=codex");
    expect(say).not.toHaveBeenCalled();
    unmount();
  });

  it("is not a `claude` program that nobody may be signed in to, until its sign-in file is there", async () => {
    found = [unchecked];
    const { lastFrame, unmount } = render(<Probe {...host} atLaunch={[unchecked]} menuOpen />);
    await look();
    expect(lastFrame()).toBe("now= menu=claude-code");
    expect(say).not.toHaveBeenCalled();
    found = [claude];
    await look();
    expect(lastFrame()).toBe("now=claude-code menu=claude-code");
    expect(say.mock.calls).toEqual([
      ["found your Claude sign-in from Claude Code: Esc shows it on the start screen."],
    ]);
    unmount();
  });

  it("leaves the open login menu's rows alone and says once where it is", async () => {
    const { lastFrame, rerender, unmount } = render(
      <Probe {...host} atLaunch={[claude]} menuOpen />,
    );
    found = [codex, claude];
    await look(3);
    expect(lastFrame()).toBe("now=codex,claude-code menu=claude-code");
    expect(say.mock.calls).toEqual([
      ["found your ChatGPT sign-in from Codex: Esc shows it on the start screen."],
    ]);
    rerender(<Probe {...host} atLaunch={[claude]} menuOpen={false} />);
    await look();
    expect(lastFrame()).toBe("now=codex,claude-code menu=codex,claude-code");
    unmount();
  });

  it("reads Omega's own sign-ins again when their file changed, and only then", async () => {
    const { rerender, unmount } = render(<Probe {...host} menuOpen />);
    await look(2);
    expect(onStoreChanged).not.toHaveBeenCalled();
    writeFileSync(path.join(dir, "connect.json"), "{}");
    await look(2);
    expect(onStoreChanged).toHaveBeenCalledTimes(1);
    const groq: TuiModelOption = {
      vendor: "groq",
      label: "Groq",
      defaultModel: "m",
      configured: true,
      via: "connect",
    };
    rerender(<Probe {...host} menuOpen options={[groq]} />);
    await look();
    expect(say.mock.calls).toEqual([["Groq is connected now: Esc shows it on the start screen."]]);
    unmount();
  });

  it("is looked for only when one of its files has changed, and after five minutes every half minute", async () => {
    const file = path.join(dir, "auth.json");
    const { lastFrame, unmount } = render(<Probe {...host} places={[file]} />);
    await answered();
    await look();
    read.mockClear();
    await look(5);
    expect(read).not.toHaveBeenCalled();
    writeFileSync(file, "{}");
    found = [codex];
    await look();
    expect(lastFrame()).toBe("now=codex menu=codex");
    expect(read).toHaveBeenCalledTimes(1);
    await look(FOUND_LOGIN_SOON_MS / FOUND_LOGIN_LOOK_MS);
    writeFileSync(file, "{ }");
    await look(6);
    expect(read).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("looks at nothing once the screen has closed", async () => {
    const { rerender, unmount } = render(<Probe {...host} />);
    await look();
    expect(read).toHaveBeenCalled();
    rerender(<Probe {...host} watching={false} />);
    await look();
    read.mockClear();
    writeFileSync(path.join(dir, "connect.json"), "{}");
    await look(5);
    expect(read).not.toHaveBeenCalled();
    expect(onStoreChanged).not.toHaveBeenCalled();
    unmount();
  });
});
