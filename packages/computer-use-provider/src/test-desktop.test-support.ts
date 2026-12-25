import { createHash } from "node:crypto";
/**
 * An in-memory {@link ComputerDesktop} for this package's unit tests: it records what it was asked
 * and returns a fixed PNG. It is not exported from the package; the docs and the live tests use the
 * real container.
 */
import type { ComputerAction, ComputerScreen } from "./actions.js";
import type { ComputerDesktop, ComputerViewerEndpoint } from "./desktop.js";

/** A 2x1 PNG header, enough for `isPng` and `pngSize`. */
export const TEST_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 5, 0, 0, 0, 3, 0x20, 8, 2, 0, 0, 0
]);

export class RecordingDesktop implements ComputerDesktop {
  readonly screen: ComputerScreen = { width: 1280, height: 800 };
  readonly apps: readonly string[];
  readonly performed: Exclude<ComputerAction, { readonly type: "screenshot" }>[] = [];
  screenshots = 0;
  viewersOpened = 0;
  viewersClosed = 0;
  title: string | undefined = "xedit";
  private running = false;

  constructor(apps: readonly string[] = ["terminal", "editor"]) {
    this.apps = apps;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    this.running = true;
  }

  async screenshot(): Promise<Uint8Array> {
    this.screenshots += 1;
    return TEST_PNG;
  }

  async perform(action: Exclude<ComputerAction, { readonly type: "screenshot" }>): Promise<void> {
    this.performed.push(action);
  }

  async activeWindowTitle(): Promise<string | undefined> {
    return this.title;
  }

  async windowTitles(): Promise<string[]> {
    return this.title === undefined ? [] : [this.title];
  }

  async readFile(): Promise<string> {
    return "";
  }

  async writeFile(): Promise<void> {}

  async openViewer(): Promise<ComputerViewerEndpoint> {
    this.viewersOpened += 1;
    return {
      protocol: "vnc",
      host: "127.0.0.1",
      port: 5999,
      password: "testpass",
      close: async () => {
        this.viewersClosed += 1;
      }
    };
  }

  async stop(): Promise<void> {
    this.running = false;
  }
}

/** The stderr a successful write or upload script ends with for `bytes`: the tag the host requires after the rename. */
export function writtenTag(bytes: Uint8Array): string {
  return `\n#omega-written ${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}\n`;
}

/** Whether a command a desktop ran is the look for its apps' programs that each start makes. */
export function isAppLookup(argv: readonly string[]): boolean {
  return argv.includes("omega-programs");
}

/** The app's own argument vector when a command a desktop ran opens an app; `undefined` for any other command. */
export function openedApp(argv: readonly string[]): string[] | undefined {
  const at = argv.indexOf("omega-open-app");
  return at < 0 ? undefined : argv.slice(at + 3);
}
