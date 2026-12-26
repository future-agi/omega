/**
 * Opens a page Omega made once, in a browser nobody sees, and says in plain facts what was there: errors, missing files,
 * an empty window and, for a game, whether a held key moves anything. No model is asked.
 *
 * The page gets the files of the open folder that a browser can show, from a small server on this computer that ends with
 * the look, and nothing else: no network, no profile and no sign-in of the person, no window. The browser package's own
 * `allowedOrigins` closes the rest. Nobody was asked about this page, so its browser runs in its own sandbox and without the
 * keys of the person's environment, or not at all.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { chatForbiddenPaths } from "./sandbox-policy.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

export interface PageLook {
  /** The page, from the open folder on. */
  readonly page: string;
  readonly opened: boolean;
  /** Why it was not opened. */
  readonly why?: string;
  /** False when it needs more than its files, so its errors here say nothing about it. */
  readonly judged: boolean;
  /** What is wrong with the page itself. */
  readonly faults: readonly string[];
  /** What else was seen, and what this look cannot tell. */
  readonly seen: readonly string[];
}

export interface PageLookOptions {
  readonly signal?: AbortSignal;
  /** How long the whole look may take. */
  readonly atMostMs?: number;
  readonly hasBrowser?: () => Promise<boolean>;
  /** A build wrote this page: what it asks for lies beside it, whatever address it was built for. */
  readonly isBuilt?: boolean;
}

export const NO_BROWSER =
  "there is no browser on this computer that Omega can use. An installed Google Chrome, Chromium or Edge is enough";
export const NO_SANDBOX =
  "the browser's own sandbox does not start here, and without it Omega does not open a page";
const CHROME_HELPS = "An installed Google Chrome usually helps, Omega uses it then";
export const AS_ROOT =
  "Omega runs as root here, where a browser has no sandbox of its own, and without it Omega does not open a page. Started by an ordinary user it does";
export const BROWSER_ARGUMENTS: readonly string[] = [
  "--mute-audio",
  // Without a graphics card a 3D page is drawn by the processor.
  "--enable-unsafe-swiftshader",
  // A name is looked up before a connection is refused, and a page can write what it read into a name.
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
];
const LOOK_AT_MOST_MS = 45_000;
const LOAD_AT_MOST_MS = 10_000;
const WINDOW = { width: 1280, height: 800 };
const HELD_MS = 1_000;
/** A change of this size is a movement for sure. A smaller one can be an arm or a weapon that only turns. */
const MOVED_FOR_SURE_PIXELS = 120;
const DIALOGS_WITHOUT_END = 20;
/** A larger file is left out: it would fill the memory of the chat. */
const LARGEST_FILE = 50 * 1024 * 1024;
/** What the browser gets of the environment: no key of the person, nor the way to their screen and their other programs. */
const FOR_THE_BROWSER =
  /^(?:PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_\w+|TZ|TMPDIR|TEMP|TMP|XDG_(?:CACHE|CONFIG|DATA)_\w+|LD_LIBRARY_PATH|FONTCONFIG_\w+|SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?)$/iu;
/** What a browser shows. Other files of the folder are not given out. */
const TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json"],
  [".csv", "text/csv"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".wav", "audio/wav"],
  [".mp3", "audio/mpeg"],
  [".ogg", "audio/ogg"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".wasm", "application/wasm"],
  [".glb", "model/gltf-binary"],
  [".gltf", "model/gltf+json"],
]);

/** What the browser says about an error no script caught. Its lines begin at 0. */
interface Thrown {
  readonly text: string;
  readonly exception?: { readonly description?: string; readonly value?: unknown };
  readonly url?: string;
  readonly lineNumber: number;
}

interface Channel {
  send(method: string): Promise<unknown>;
  on(
    event: "Runtime.exceptionThrown",
    listener: (event: { readonly exceptionDetails: Thrown }) => void,
  ): unknown;
}

/** The part of the browser's page this look uses. */
interface Tab {
  context(): { newPage(): Promise<Tab>; newCDPSession(tab: Tab): Promise<Channel> };
  on(event: "console", listener: (message: { type(): string; text(): string }) => void): unknown;
  on(
    event: "request",
    listener: (request: { url(): string; resourceType(): string }) => void,
  ): unknown;
  on(event: "websocket", listener: (socket: { url(): string }) => void): unknown;
  on(
    event: "dialog",
    listener: (dialog: { accept(): Promise<void>; dismiss(): Promise<void> }) => void,
  ): unknown;
  addInitScript(script: { readonly content: string }): Promise<unknown>;
  goto(
    url: string,
    options: { readonly waitUntil: "domcontentloaded"; readonly timeout: number },
  ): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(script: string): Promise<T>;
  screenshot(options: {
    readonly animations: "disabled";
    readonly timeout: number;
  }): Promise<Buffer>;
  close(): Promise<void>;
  readonly mouse: { click(x: number, y: number): Promise<void> };
  readonly keyboard: {
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    press(key: string): Promise<void>;
  };
}

/** The browser package hands out the page of a closed browser under this symbol: no name of its public API. */
const CLOSED_PAGE = Symbol.for("omega.browser-tools.closed-page");

/** False when this computer has no browser the page could be opened in. */
async function chromiumIsHere(): Promise<boolean> {
  try {
    return (await import("@omega/browser-tools-provider")).chromiumExecutableAvailable();
  } catch {
    return false;
  }
}

/** `page` is a path below `root`. */
export async function lookAtPage(
  root: string,
  page: string,
  options: PageLookOptions = {},
): Promise<PageLook> {
  const look = await lookWith(undefined, root, page, options);
  if (look.why !== NO_SANDBOX) return look;
  // Ubuntu lets the Chrome of its maker start its sandbox, and not the Chromium that Playwright brings.
  const { resolveChromiumExecutablePath } = await import("@omega/browser-tools-provider");
  const installed = resolveChromiumExecutablePath({ bundledPath: "" });
  return installed === undefined
    ? { ...look, why: `${NO_SANDBOX}. ${CHROME_HELPS}` }
    : await lookWith(installed, root, page, options);
}

async function lookWith(
  executablePath: string | undefined,
  root: string,
  page: string,
  options: PageLookOptions,
): Promise<PageLook> {
  const notOpened = (why: string): PageLook => ({
    page,
    opened: false,
    judged: false,
    why,
    faults: [],
    seen: [],
  });
  options.signal?.throwIfAborted();
  if (!(await (options.hasBrowser ?? chromiumIsHere)())) return notOpened(NO_BROWSER);
  // Chromium has no sandbox for a program of the administrator.
  if (process.getuid?.() === 0) return notOpened(AS_ROOT);
  const { OmegaPlaywrightBrowserToolsProvider: Browser } = await import(
    "@omega/browser-tools-provider"
  );
  const served = await serve(root, page, options.isBuilt);
  const browser = new Browser({
    headless: true,
    allowedOrigins: [served.origin],
    launchOptions: {
      ...(executablePath === undefined ? {} : { executablePath }),
      args: [...BROWSER_ARGUMENTS],
      chromiumSandbox: true,
      env: environmentOfTheBrowser(process.env),
    },
    contextOptions: {
      viewport: WINDOW,
      acceptDownloads: false,
      extraHTTPHeaders: { [KEY_HEADER]: served.key },
    },
  });
  const time = AbortSignal.timeout(options.atMostMs ?? LOOK_AT_MOST_MS);
  const end = options.signal === undefined ? time : AbortSignal.any([time, options.signal]);
  // A page in an endless loop holds up the closing of its browser, so its scripts are ended from outside first.
  const scripts: (() => void)[] = [];
  let ending: ReturnType<typeof setInterval> | undefined;
  const endScripts = (): void => {
    for (const endOne of scripts) endOne();
  };
  const stop = (): void => {
    endScripts();
    ending ??= setInterval(endScripts, 200);
    void browser.close().catch(() => undefined);
  };
  end.addEventListener("abort", stop, { once: true });
  const found = new Findings(served);
  try {
    const first = await (browser as unknown as Record<symbol, () => Promise<Tab>>)[CLOSED_PAGE]!();
    const open = async (tab: Tab): Promise<Tab> => {
      const channel = await tab.context().newCDPSession(tab);
      scripts.push(() => void channel.send("Runtime.terminateExecution").catch(() => undefined));
      return tab;
    };
    await look(await open(first), open, served, found);
  } catch (error) {
    options.signal?.throwIfAborted();
    // Only a page that does not answer at its first opening is to blame. All else that fails here is this look's own.
    if (error instanceof DoesNotAnswer) found.doesNotAnswer();
    else if (/sandboxing failed|no usable sandbox/iu.test(String(error)) && !found.wasSeen)
      return notOpened(NO_SANDBOX);
    else if (found.wasSeen) found.notFinished();
    else return notOpened(`it could not be opened here: ${short(error, 160)}`);
  } finally {
    end.removeEventListener("abort", stop);
    stop();
    await browser.close().catch(() => undefined);
    clearInterval(ending);
    served.close();
  }
  options.signal?.throwIfAborted();
  return {
    page,
    opened: true,
    judged: found.hasAll(),
    faults: found.faults(),
    seen: found.seen(),
  };
}

async function look(
  tab: Tab,
  open: (tab: Tab) => Promise<Tab>,
  served: Served,
  found: Findings,
): Promise<void> {
  const judge = await tab.context().newPage();
  await found.listen(tab);
  await answers(load(tab, served));
  // Some pages fade in: an empty window gets a second look.
  for (const wait of [900, 2_500]) {
    await tab.waitForTimeout(wait);
    const words = await answers(
      tab.evaluate<number>("(document.body?.innerText ?? '').trim().length"),
    );
    found.isEmpty = words === 0 && (await onlyColor(judge, await pictureOf(tab))) > 99.9;
    if (!found.isEmpty) break;
  }
  found.wasSeen = true;
  if (!found.isWhole() || !takesMoves(served.texts())) return;
  const changes = async (one: Played, other: Played): Promise<Difference[]> => [
    await difference(judge, one.halfway, other.halfway),
    await difference(judge, one.picture, other.picture),
  ];
  let clicked: string | undefined;
  const changed = new Set<string>();
  for (const start of STARTS) {
    if (start.isPatient === true && changed.size > 0) break;
    const play = (held: readonly string[]): Promise<Played> =>
      playOnce(tab, open, served, start, held, found);
    const alone = await play([]);
    if (start.isFirst === true && alone.clicked === clicked) continue;
    const again = await play([]);
    const itself = await changes(alone, again);
    const most = Math.max(...itself.map(({ share }) => share));
    if (most > 1) return found.movesByItself();
    for (const [name, held] of MOVES) {
      const more = (await changes(alone, await play(held))).filter(
        ({ share }) => share > most * 2 + 0.01,
      );
      if (more.some(({ width, height }) => Math.max(width, height) >= MOVED_FOR_SURE_PIXELS))
        return found.keyMoves(name);
      if (more.length > 0) changed.add(name);
    }
    if (clicked === undefined) found.pressed = alone.pressed;
    clicked ??= alone.clicked;
  }
  if (changed.size === 0) found.noKeyMoves = true;
  else found.keysChangeLittle([...changed]);
}

/** A way to start a game. */
interface Start {
  readonly alsoPress: readonly string[];
  /** The first button of all, whatever it says, when none says that it starts. */
  readonly isFirst?: boolean;
  /** It loads for a while, asks for more after its first button, or counts down. */
  readonly isPatient?: boolean;
}
/** A menu may take the click on its button, or wait for Enter or the space bar. The later ones are for a game that did nothing. */
const STARTS: readonly Start[] = [
  { alsoPress: [] },
  { alsoPress: ["Enter", "Space"] },
  { alsoPress: [], isFirst: true },
  { alsoPress: ["Digit1"], isPatient: true },
];
const LOADS_MS = 3_000;
const COUNTS_DOWN_MS = 5_000;
const BUTTONS_AFTER_THE_FIRST = 2;

const MOVES: readonly (readonly [name: string, keys: readonly string[]])[] = [
  ["D and →", ["KeyD", "ArrowRight"]],
  ["W and ↑", ["KeyW", "ArrowUp"]],
  ["A and ←", ["KeyA", "ArrowLeft"]],
  ["S and ↓", ["KeyS", "ArrowDown"]],
];

interface Button {
  readonly x: number;
  readonly y: number;
  readonly words: string;
}
interface Played {
  /** While the keys are held: who jumps has often landed again at the end. */
  readonly halfway: string;
  readonly picture: string;
  /** Where it was clicked. */
  readonly clicked: string;
  /** The words on the button that was clicked. */
  readonly pressed: string;
}

/**
 * Opens the page anew, starts it as a person would and holds keys for a second. Time stands still in it except where this
 * moves it on, and chance falls the same way each time: two pictures differ by what the keys did and by nothing else.
 */
async function playOnce(
  first: Tab,
  open: (tab: Tab) => Promise<Tab>,
  served: Served,
  { alsoPress, isFirst = false, isPatient = false }: Start,
  held: readonly string[],
  found: Findings,
): Promise<Played> {
  const tab = await open(await first.context().newPage());
  try {
    await found.listen(tab);
    await tab.addInitScript({ content: STILL });
    await load(tab, served);
    await pass(tab, isPatient ? LOADS_MS : 300);
    const buttonOf = async (which: Which): Promise<Button | null> =>
      await tab.evaluate<Button | null>(startButton(which));
    const press = async (button: Button | null): Promise<string> => {
      const [x, y] = [button?.x ?? WINDOW.width / 2, button?.y ?? WINDOW.height / 2];
      await tab.mouse.click(x, y);
      await tab.evaluate(LET_GO_OF_THE_BUTTON);
      await pass(tab, 400);
      return `${x},${y}`;
    };
    if (isPatient) await tab.evaluate(GIVE_A_NAME);
    const button =
      (await buttonOf(isFirst ? "first" : "start")) ?? (isPatient ? await buttonOf("first") : null);
    const clicked = await press(button);
    let last = button;
    for (let more = 0; isPatient && more < BUTTONS_AFTER_THE_FIRST; more += 1) {
      const next = await buttonOf("any");
      if (next === null || (next.x === last?.x && next.y === last.y)) break;
      await press(next);
      last = next;
    }
    for (const key of alsoPress) {
      await tab.keyboard.press(key);
      await pass(tab, 200);
    }
    if (isPatient) await pass(tab, COUNTS_DOWN_MS);
    for (const key of held) await tab.keyboard.down(key);
    await pass(tab, HELD_MS / 2);
    const halfway = await pictureOf(tab);
    await pass(tab, HELD_MS / 2);
    const picture = await pictureOf(tab);
    for (const key of held) await tab.keyboard.up(key);
    return { halfway, picture, clicked, pressed: button?.words ?? "" };
  } finally {
    await tab.close().catch(() => undefined);
  }
}

const load = async (tab: Tab, served: Served): Promise<unknown> =>
  await tab.goto(served.address, { waitUntil: "domcontentloaded", timeout: 3 * LOAD_AT_MOST_MS });

class DoesNotAnswer extends Error {}

/** A page on this computer that has not answered after this time runs a script without end, or opens dialog after dialog. */
async function answers<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DoesNotAnswer()), LOAD_AT_MOST_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

const pass = async (tab: Tab, ms: number): Promise<unknown> =>
  await tab.evaluate(`globalThis[Symbol.for("omega.page-look.pass")](${ms})`);

const pictureOf = async (tab: Tab): Promise<string> =>
  (await tab.screenshot({ animations: "disabled", timeout: LOAD_AT_MOST_MS })).toString("base64");

/** What the look has found so far, and what of it the page is to blame for. */
class Findings {
  /** The page was opened and a picture of it was made. */
  wasSeen = false;
  isEmpty = false;
  noKeyMoves = false;
  pressed = "";
  /** Each error, and whether it is a script that the browser could not read at all. */
  private readonly errors = new Map<string, boolean>();
  private readonly code = new Set<string>();
  private readonly looks = new Set<string>();
  private readonly said: string[] = [];
  private dialogs = 0;
  private hangs: string | undefined;

  constructor(private readonly served: Served) {}

  async listen(tab: Tab): Promise<void> {
    const channel = await tab.context().newCDPSession(tab);
    channel.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
      this.errors.set(errorOf(exceptionDetails), isUnreadable(exceptionDetails));
    });
    await channel.send("Runtime.enable");
    tab.on("console", (message) => {
      if (message.type() === "error" && !/Failed to load resource|ERR_/u.test(message.text()))
        this.errors.set(quoted(message.text(), 220), false);
    });
    tab.on("request", (request) => this.asks(request.url(), request.resourceType()));
    tab.on("websocket", (socket) => this.asks(socket.url(), "websocket"));
    let dialogs = 0;
    tab.on("dialog", (dialog) => {
      dialogs += 1;
      this.dialogs = Math.max(this.dialogs, dialogs);
      const answer = dialogs > DIALOGS_WITHOUT_END ? dialog.dismiss() : dialog.accept();
      void answer.catch(() => undefined);
    });
  }

  private asks(address: string, kind: string): void {
    const url = URL.parse(address);
    if (url === null || !/^(?:https?|wss?):$/u.test(url.protocol)) return;
    if (this.served.origin.endsWith(`//${url.host}`)) return;
    (/^(?:image|stylesheet|font|media)$/u.test(kind) ? this.looks : this.code).add(url.host);
  }

  doesNotAnswer(): void {
    this.hangs =
      this.dialogs > DIALOGS_WITHOUT_END
        ? "it opens one dialog after the other, without end"
        : `it did not answer for ${LOAD_AT_MOST_MS / 1_000} seconds after it was opened: a script in it seems to run without end`;
  }

  notFinished(): void {
    this.said.push("the look ended before it was known what its keys do");
  }

  /** Nothing the page needs to run was kept from it, and it runs. */
  isWhole(): boolean {
    return this.hasAll() && this.faults().length === 0;
  }

  hasAll(): boolean {
    return this.code.size === 0 && this.served.answers.size === 0;
  }

  movesByItself(): void {
    this.said.push(
      "it moves by itself in another way each time, so this look cannot tell what its keys do",
    );
  }

  keyMoves(name: string): void {
    this.said.push(`with ${name} held, the picture changes in a way it does not without`);
  }

  /** A game that lives may do no more, such as one step to the next lane, so this is no fault. */
  keysChangeLittle(names: readonly string[]): void {
    this.said.push(
      `with ${names.join(", or ")} held only a small part of the picture changes. This look cannot tell whether something moves there or only turns`,
    );
  }

  faults(): string[] {
    // Without what the internet or its own server gives it a page fails in ways that say nothing about it.
    const errors = [...this.errors].flatMap(([error, isUnread]) =>
      this.hasAll() || isUnread ? [error] : [],
    );
    return [
      ...(this.hangs === undefined ? [] : [this.hangs]),
      ...errors.slice(0, 6).map((error) => `error in the console: ${error}`),
      ...[...this.served.missing]
        .slice(0, 8)
        .map((file) => `it asks for ${quoted(file, 120)}, which is not there`),
      ...(this.isEmpty && this.hasAll() && errors.length === 0 ? ["the window stays empty"] : []),
      ...(this.noKeyMoves
        ? [
            `no key moves anything: after a click on ${this.pressed === "" ? "it" : quoted(this.pressed, 40)}, and once more with Enter and the space bar after that, W, A, S, D and the arrow keys were held for a second each. Nothing left its place that stays there without them`,
          ]
        : []),
    ];
  }

  seen(): string[] {
    return [
      ...(this.code.size > 0
        ? [
            `it loads code or data from ${[...this.code].slice(0, 5).join(", ")}. This look has no network, so it did not see the page as a person sees it`,
          ]
        : []),
      ...(this.served.answers.size > 0
        ? [
            `it asks its server for ${[...this.served.answers]
              .slice(0, 5)
              .map((name) => quoted(name, 120))
              .join(
                ", ",
              )}. This look gives it files only, so it did not see the page as a person sees it`,
          ]
        : []),
      ...(this.served.leftOut.size > 0
        ? [
            `${[...this.served.leftOut]
              .slice(0, 5)
              .map((name) => quoted(name, 120))
              .join(
                ", ",
              )} ${this.served.leftOut.size === 1 ? "was" : "were"} left out: larger than ${LARGEST_FILE / 1024 / 1024} MB, or not readable`,
          ]
        : []),
      ...(this.looks.size > 0
        ? [
            `pictures or fonts from ${[...this.looks].slice(0, 5).join(", ")} were left out (no network)`,
          ]
        : []),
      ...(this.dialogs > 0 && this.dialogs <= DIALOGS_WITHOUT_END
        ? [`it opened ${this.dialogs === 1 ? "a dialog" : `${this.dialogs} dialogs`}`]
        : []),
      ...this.said,
    ];
  }
}

/** Whether the page draws something that keys are to move: it draws again and again, and names the keys for all sides. */
export function takesMoves(texts: readonly string[]): boolean {
  const code = texts.join("\n");
  if (!/keydown|keypress/u.test(code)) return false;
  if (!/requestAnimationFrame|<canvas|setInterval/u.test(code)) return false;
  const named = new Set(
    [
      ...code.matchAll(
        /\b(?:Key([WASD])|[Aa]rrow([Uu]p|[Dd]own|[Ll]eft|[Rr]ight))\b|["'`]([wasd])["'`]|\bkeys?\.([wasd])\b|(?:keyCode|which)\s*={2,3}\s*(37|38|39|40|65|68|83|87)\b/gu,
      ),
    ].map((match) =>
      match
        .slice(1)
        .find((part) => part !== undefined)!
        .toLowerCase(),
    ),
  );
  return named.size >= 3;
}

export const KEY_HEADER = "x-omega-look";

export function environmentOfTheBrowser(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        FOR_THE_BROWSER.test(entry[0]) && entry[1] !== undefined,
    ),
  );
}

interface Served {
  readonly origin: string;
  /** Only the browser of this look knows it, and the server answers nobody else. */
  readonly key: string;
  readonly address: string;
  /** Files asked for, and not there. */
  readonly missing: ReadonlySet<string>;
  /** What it asked for that is no file: a server's own answers. */
  readonly answers: ReadonlySet<string>;
  /** Files that are too large, or that cannot be read. */
  readonly leftOut: ReadonlySet<string>;
  /** The pages and scripts the page got. */
  texts(): string[];
  close(): void;
}

/** Gives out files of this folder only, none of them hidden, and only to this computer. */
export async function serve(root: string, page: string, isBuilt = false): Promise<Served> {
  const missing = new Set<string>();
  const answers = new Set<string>();
  const leftOut = new Set<string>();
  const texts = new Map<string, string>();
  const key = randomBytes(32).toString("hex");
  /** The file at this address, seen from the folder of the page, without the first `cut` folders of the address. */
  const beside = (name: string, cut = 0): string | undefined =>
    fileOf(
      root,
      path.posix.join(path.posix.dirname(slashes(page)), name.split("/").slice(cut).join("/")),
    );
  const server = createServer((request, response) => {
    // Another page or program on this computer may find the port, but gets nothing.
    if (ownField(request.headers, KEY_HEADER) !== key) {
      response.writeHead(403).end();
      return;
    }
    const name = nameAsked(ownField(request, "url") ?? "/");
    // A page that is to lie at the root of its own server asks for "/app.js", and one built for "/game/" for "/game/app.js".
    const file =
      name === undefined
        ? undefined
        : isBuilt
          ? (beside(name) ?? beside(name, 1) ?? beside(name, 2))
          : (fileOf(root, name) ?? beside(name));
    if (file === undefined) {
      if (name !== undefined && !name.includes("favicon"))
        (TYPES.has(path.extname(name).toLowerCase()) ? missing : answers).add(short(name, 120));
      response.writeHead(404).end();
      return;
    }
    const body = bodyOf(file);
    if (body === undefined) {
      leftOut.add(short(name, 120));
      response.writeHead(404).end();
      return;
    }
    if (/\.(?:html?|m?js)$/iu.test(file)) texts.set(file, body.toString("utf8"));
    response
      .writeHead(200, { "content-type": TYPES.get(path.extname(file).toLowerCase())! })
      .end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    key,
    // A built page may look at its own address, so it gets the one it was built for.
    address: isBuilt
      ? `${origin}${builtFor(root, page)}`
      : `${origin}/${slashes(page).split("/").map(encodeURIComponent).join("/")}`,
    missing,
    answers,
    leftOut,
    texts: () => [...texts.values()],
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The address a built page expects to lie at: `/`, or `/game/` when it asks for `/game/assets/x.js`. */
function builtFor(root: string, page: string): string {
  const text = bodyOf(path.join(root, page))?.toString("utf8") ?? "";
  for (const [, asked] of text.matchAll(/(?:src|href)=["']\/(?!\/)([^"'?#]+)/gu)) {
    const folders = asked!.split("/");
    for (let cut = 0; cut <= 2 && cut < folders.length; cut += 1)
      if (fileOf(root, path.join(path.dirname(page), ...folders.slice(cut))) !== undefined)
        return `/${folders
          .slice(0, cut)
          .map((folder) => `${folder}/`)
          .join("")}`;
  }
  return "/";
}

function bodyOf(file: string): Buffer | undefined {
  try {
    return statSync(file).size > LARGEST_FILE ? undefined : readFileSync(file);
  } catch {
    return undefined;
  }
}

const slashes = (name: string): string => name.split(path.sep).join("/");

function nameAsked(url: string): string | undefined {
  try {
    const name = decodeURIComponent(url.split(/[?#]/u)[0]!).replace(/\/$/u, "/index.html");
    return path.posix.normalize(name).replace(/^\/+/u, "");
  } catch {
    return undefined;
  }
}

/**
 * A file below `root` that a browser shows, with its real path; none that the chat's own tools may not read. A link counts as
 * the file it leads to.
 */
export function fileOf(root: string, name: string): string | undefined {
  const isOpen = (below: string): boolean =>
    below !== "" &&
    !path.isAbsolute(below) &&
    !below.split(/[\\/]/u).some((part) => part.startsWith("."));
  if (!isOpen(name)) return undefined;
  try {
    const real = realpathSync(root);
    const file = realpathSync(path.join(root, name));
    return isOpen(path.relative(real, file)) &&
      !isClosed(real, file) &&
      TYPES.has(path.extname(file).toLowerCase()) &&
      statSync(file).isFile()
      ? file
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the chat's file tools refuse it, such as everything in the project's `secrets`. */
const isClosed = (root: string, file: string): boolean =>
  chatForbiddenPaths(root).some((entry) => {
    const below = path.relative(path.resolve(root, entry).toLowerCase(), file.toLowerCase());
    return (
      below === "" ||
      (below !== ".." && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below))
    );
  });

/** A script with a mistake in its grammar: no line of it ran, so the error has no line it came from. */
const isUnreadable = ({ exception }: Thrown): boolean =>
  /^SyntaxError: [^\n]*$/u.test(exception?.description ?? "");

/** An error and its place, without the address of the small server: `TypeError: … (js/cars.js:12)`. */
function errorOf(thrown: Thrown): string {
  const { text, exception, lineNumber } = thrown;
  const words =
    exception?.description?.split("\n")[0] ?? `${text} ${String(exception?.value ?? "")}`;
  const file = URL.parse(ownField(thrown, "url") ?? "")?.pathname.slice(1) ?? "";
  return (
    quoted(words, 220) + (file === "" ? "" : ` at ${quoted(`${file}:${lineNumber + 1}`, 120)}`)
  );
}

/** Words of the page itself. A model must not take them for Omega's, so no quotation mark in them ends the quote. */
const quoted = (value: unknown, most: number): string =>
  `“${short(value, most).replaceAll(/[“”]/gu, '"')}”`;

function short(value: unknown, most: number): string {
  const text = String(value instanceof Error ? value.message.split("\n")[0] : value);
  // From a page: no sign in it may steer the terminal.
  return sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim().slice(0, most);
}

/** How much of the picture is of one color, in per cent. */
async function onlyColor(judge: Tab, picture: string): Promise<number> {
  return await judge.evaluate<number>(`(async () => {
    const pixels = await (${PIXELS_OF})(${JSON.stringify(picture)});
    const counts = new Map();
    let most = 0;
    for (const color of pixels.data) {
      const count = (counts.get(color) ?? 0) + 1;
      counts.set(color, count);
      if (count > most) most = count;
    }
    return (most / pixels.data.length) * 100;
  })()`);
}

interface Difference {
  /** How much of the picture differs, in per cent. */
  readonly share: number;
  /** The size of the patch that holds all of it, in pixels. */
  readonly width: number;
  readonly height: number;
}

async function difference(judge: Tab, one: string, two: string): Promise<Difference> {
  return await judge.evaluate<Difference>(`(async () => {
    const read = ${PIXELS_OF};
    const [a, b] = [await read(${JSON.stringify(one)}), await read(${JSON.stringify(two)})];
    let count = 0, left = a.width, right = -1, top = a.height, bottom = -1;
    for (let at = 0; at < a.data.length; at += 1) {
      const [p, q] = [a.data[at], b.data[at]];
      if (p === q) continue;
      const far = Math.abs((p & 255) - (q & 255)) + Math.abs(((p >> 8) & 255) - ((q >> 8) & 255)) + Math.abs(((p >> 16) & 255) - ((q >> 16) & 255));
      if (far <= 30) continue;
      const x = at % a.width, y = Math.floor(at / a.width);
      count += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
    return { share: (count / a.data.length) * 100, width: Math.max(0, right - left + 1), height: Math.max(0, bottom - top + 1) };
  })()`);
}

const PIXELS_OF = `async (data) => {
  const picture = new Image();
  picture.src = "data:image/png;base64," + data;
  await picture.decode();
  const canvas = new OffscreenCanvas(picture.width, picture.height).getContext("2d");
  canvas.drawImage(picture, 0, 0);
  const { width, height, data: bytes } = canvas.getImageData(0, 0, picture.width, picture.height);
  return { width, height, data: new Uint32Array(bytes.buffer) };
}`;

/**
 * The button that starts it, where a click reaches it: one whose name says so, then one that says nothing else. The button of
 * a game that runs already often stops it or belongs to its sound. `isFirst`: the first button of all when none says so.
 */
type Which = "start" | "first" | "any";
const startButton = (which: Which): string => `(() => {
  const says = /[▶►⏵]|start|play|begin|launch|enter|drive|new game|\\bgo\\b|spiel|\\blos\\b|jouer|commenc|jugar|empezar|iniciar|jogar|gioca|inizia|играть|начать|开始|開始|スタート|시작|खेल|ابدأ/iu;
  const isOther = /[⏸⏹⏯🔇🔈🔉🔊🔔🔕🎵🎶⚙☰❓❔ℹ✕✖❌🏠↺↻🔄⛶]|^\\W*[?×x]\\W*$|pause|mute|sound|music|setting|option|help|control|credit|save|load|share|full ?screen|exit|quit|close|reset|about/iu;
  const isNever = /re-?start|pause|how ?-?to|instruction|rules/i;
  const buttons = [...document.querySelectorAll("button, [role=button], input[type=button], input[type=submit], a[href^='#']")];
  const others = [...document.querySelectorAll("[onclick], [id*=start i], [id*=play i], [class*=start i]")];
  const wordsOf = (one) => (one.innerText || one.value || "").trim();
  const nameOf = (one) => [wordsOf(one), one.id, one.getAttribute("aria-label"), one.title, one.querySelector("svg title")?.textContent, one.querySelector("img")?.alt].filter(Boolean).join(" ");
  const isElse = (one) => isOther.test(wordsOf(one)) || isOther.test(nameOf(one));
  const all = [...buttons, ...others], isRestart = /re-?start/i;
  const cards = ${which === "any"} ? [...document.body.querySelectorAll("*")].slice(0, 3000).filter((one) => one.onclick !== null || getComputedStyle(one).cursor === "pointer") : [];
  const wanted = ${which === "first"}
    ? [...all.filter((one) => says.test(wordsOf(one)) || says.test(one.id)), ...buttons].filter((one) => !isRestart.test(wordsOf(one) + " " + one.id))
    : [...all.filter((one) => says.test(nameOf(one)) && !isElse(one)), ...buttons.filter((one) => !isElse(one)), ...all.filter((one) => says.test(nameOf(one))), ...cards.filter((one) => !isElse(one))].filter((one) => !isNever.test(nameOf(one)));
  for (const one of wanted) {
    const box = one.getBoundingClientRect();
    if (box.width < 4 || box.height < 4) continue;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const top = document.elementFromPoint(x, y);
    if (top === null || !(top === one || one.contains(top))) continue;
    return { x, y, words: wordsOf(one).slice(0, 60) };
  }
  return null;
})()`;

/** Some games ask for a name before they start. */
const GIVE_A_NAME = `for (const one of document.querySelectorAll("input:not([type]), input[type=text]")) {
  one.value ||= "Sam";
  for (const kind of ["input", "change"]) one.dispatchEvent(new Event(kind, { bubbles: true }));
}`;

/** After a click a button is marked as soon as a key is pressed, and a ring around it is no movement. */
const LET_GO_OF_THE_BUTTON = `(() => {
  const one = document.activeElement;
  if (one !== null && /^(?:A|BUTTON|INPUT|SUMMARY)$/.test(one.tagName)) one.blur();
})()`;

/** Runs before the page's own scripts: a clock that only moves when it is told to, chance that repeats, a mouse that is held. */
const STILL = `(() => {
  const start = 1735689600000, OwnDate = Date, channel = new MessageChannel();
  let now = 0, last = 0, seed = 20250101, timers = [], frames = [];
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  globalThis.Date = class extends OwnDate {
    constructor(...given) { if (given.length === 0) super(start + now); else super(...given); }
    static now() { return start + now; }
  };
  Object.defineProperty(Performance.prototype, "now", { value: () => now, configurable: true });
  const later = (every) => (run, ms = 0, ...given) => {
    const wait = Math.max(every ? 1 : 0, Number(ms) || 0);
    timers.push({ id: ++last, at: now + wait, every: every ? wait : undefined, run, given });
    return last;
  };
  const drop = (id) => { timers = timers.filter((one) => one.id !== id); };
  globalThis.setTimeout = later(false);
  globalThis.setInterval = later(true);
  globalThis.clearTimeout = drop;
  globalThis.clearInterval = drop;
  globalThis.requestAnimationFrame = (run) => { frames.push({ id: ++last, run }); return last; };
  globalThis.cancelAnimationFrame = (id) => { frames = frames.filter((one) => one.id !== id); };
  const call = (run, given) => {
    try { if (typeof run === "function") run(...given); else (0, eval)(String(run)); }
    catch (error) { reportError(error); }
  };
  const breathe = () => new Promise((done) => { channel.port1.onmessage = done; channel.port2.postMessage(0); });
  Object.defineProperty(globalThis, Symbol.for("omega.page-look.pass"), { value: async (ms) => {
    for (const end = now + ms; now < end; ) {
      now += 1000 / 60;
      for (let runs = 0; runs < 1000; runs += 1) {
        const due = timers.filter((one) => one.at <= now).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        if (due.every === undefined) drop(due.id); else due.at += due.every;
        call(due.run, due.given);
      }
      const batch = frames;
      frames = [];
      for (const { run } of batch) call(run, [now]);
      await breathe();
    }
  } });
  // Some games take keys only while they hold the mouse, which a browser without a window does not give.
  let held = null;
  Object.defineProperty(Document.prototype, "pointerLockElement", { get: () => held, configurable: true });
  Element.prototype.requestPointerLock = function () { held = this; document.dispatchEvent(new Event("pointerlockchange")); return Promise.resolve(); };
  Document.prototype.exitPointerLock = () => { held = null; document.dispatchEvent(new Event("pointerlockchange")); };
})()`;
