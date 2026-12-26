import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { OmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_ARGUMENTS,
  environmentOfTheBrowser,
  fileOf,
  KEY_HEADER,
  lookAtPage,
  NO_BROWSER,
  serve,
  takesMoves,
} from "./page-look.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "page-look-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function put(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
}

/** A figure on a street; cars drive by themselves, and `walks` is what happens in each picture. */
const game = (
  walks: string,
): string => `<!doctype html><title>g</title><style>body{margin:0}</style>
  <canvas width="1280" height="700"></canvas><div id="start-card"><p>Night shift</p><button id="go">ENTER THE CITY</button></div>
  <script>
    const pen = document.querySelector("canvas").getContext("2d"), keys = {}, me = { x: 300, y: 300 };
    let on = false, cars = 0;
    document.querySelector("#go").onclick = () => { on = true; document.querySelector("#start-card").remove(); };
    addEventListener("keydown", (e) => { keys[e.code] = true; });
    addEventListener("keyup", (e) => { keys[e.code] = false; });
    (function frame() {
      cars = (cars + 3 + Math.random() * 4) % 1280;
      if (on) { ${walks} }
      pen.fillStyle = "#123"; pen.fillRect(0, 0, 1280, 700);
      pen.fillStyle = "#f55"; pen.fillRect(cars, 100, 90, 40); pen.fillRect(1280 - cars, 500, 90, 40);
      pen.fillStyle = "#fff"; pen.fillRect(me.x, me.y, 40, 40);
      requestAnimationFrame(frame);
    })();
  </script>`;
const WALKS = `me.x += 5 * ((keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0)); me.y += 5 * ((keys.KeyS ? 1 : 0) - (keys.KeyW ? 1 : 0));`;
/** Stands in a house: every step is taken back. */
const STUCK = `const was = { ...me }; ${WALKS} if (true) Object.assign(me, was);`;

describe("which files and pages count", () => {
  it("gives out files of the folder that a browser shows, and no hidden one", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "page-look-outside-"));
    writeFileSync(path.join(outside, "secret.json"), "{}");
    put({ "index.html": "", "notes.txt": "", ".env.js": "", ".git/x.js": "", "a/b.js": "" });
    symlinkSync(path.join(outside, "secret.json"), path.join(folder, "link.json"));
    const isGiven = (name: string): boolean => fileOf(folder, name) !== undefined;
    expect(["index.html", "a/b.js"].filter(isGiven)).toHaveLength(2);
    expect(
      [
        "notes.txt",
        ".env.js",
        ".git/x.js",
        "link.json",
        "../x.js",
        path.join(outside, "secret.json"),
        "a",
        "",
        "gone.js",
      ].filter(isGiven),
    ).toEqual([]);
    rmSync(outside, { recursive: true, force: true });
  });

  it("keeps back what the chat's own file tools may not read", () => {
    put({ "secrets/keys.json": "{}", "Secrets/other.json": "{}", "src/secrets/list.js": "" });
    expect(fileOf(folder, "secrets/keys.json")).toBeUndefined();
    expect(fileOf(folder, "Secrets/other.json")).toBeUndefined();
    expect(fileOf(folder, "src/secrets/list.js")).toBeDefined();
    symlinkSync(path.join(folder, "secrets"), path.join(folder, "open"));
    expect(fileOf(folder, "open/keys.json")).toBeUndefined();
  });

  it("answers only the browser of the look, and outlives a file it cannot give", async () => {
    put({ "index.html": "<h1>x</h1>", "film.mp4": "" });
    truncateSync(path.join(folder, "film.mp4"), 60 * 1024 * 1024);
    const served = await serve(folder, "index.html");
    const status = async (name: string, headers: Record<string, string> = {}): Promise<number> =>
      (await fetch(`${served.origin}/${name}`, { headers })).status;
    try {
      const key = { [KEY_HEADER]: served.key };
      expect(await status("index.html")).toBe(403);
      expect(await status("index.html", { [KEY_HEADER]: "x" })).toBe(403);
      expect(await status("index.html", key)).toBe(200);
      expect(await status("film.mp4", key)).toBe(404);
      expect([...served.leftOut]).toEqual(["film.mp4"]);
      expect([...served.missing]).toEqual([]);
    } finally {
      served.close();
    }
  });

  it.each([
    ["/", "/assets/a.js"],
    ["/game/", "/game/assets/a.js"],
    ["/", "./assets/a.js"],
  ])("gives a built page the address it was built for: %s", async (base, asked) => {
    put({
      "g/dist/index.html": `<script type="module" src="${asked}"></script>`,
      "g/dist/assets/a.js": "1",
      "assets/a.js": "another one",
    });
    const served = await serve(folder, path.join("g", "dist", "index.html"), true);
    const text = async (address: string | URL): Promise<string> =>
      await (await fetch(address, { headers: { [KEY_HEADER]: served.key } })).text();
    try {
      expect(served.address).toBe(served.origin + base);
      expect(await text(served.address)).toContain(asked);
      expect(await text(new URL(asked, served.address))).toBe("1");
      await text(new URL("/assets/gone.js", served.address));
      expect([...served.missing]).toEqual(["assets/gone.js"]);
    } finally {
      served.close();
    }
  });

  it("gives a page that somebody wrote in such a folder the files around it", async () => {
    put({ "build/index.html": "<p>hi</p>", "src/a.js": "1", "shared/b.js": "2" });
    const served = await serve(folder, path.join("build", "index.html"));
    try {
      for (const [asked, text] of [["../src/a.js", "1"], ["/shared/b.js", "2"]] as const) {
        const answer = await fetch(new URL(asked, served.address), {
          headers: { [KEY_HEADER]: served.key },
        });
        expect(await answer.text()).toBe(text);
      }
      expect([...served.missing]).toEqual([]);
    } finally {
      served.close();
    }
  });

  it("gives the browser no key of the person", () => {
    const env = {
      PATH: "/bin",
      HOME: "/h",
      LC_ALL: "C.UTF-8",
      XDG_CACHE_HOME: "/c",
      SystemRoot: "C:\\Windows",
    };
    expect(
      environmentOfTheBrowser({
        ...env,
        OPENAI_API_KEY: "x",
        GITHUB_TOKEN: "x",
        HTTPS_PROXY: "http://u:p@x",
        DISPLAY: ":0",
        DBUS_SESSION_BUS_ADDRESS: "x",
        PATHS: "x",
      }),
    ).toEqual(env);
  });

  it("holds keys only in a page that names them for the ways to go and draws", () => {
    expect(takesMoves([game(WALKS)])).toBe(true);
    const loop =
      "addEventListener('keydown', (e) => { keys[e.key.toLowerCase()] = true; }); requestAnimationFrame(draw);";
    expect(
      takesMoves([`${loop} dx = (keys.d || keys.arrowright) - (keys.a || keys.arrowleft);`]),
    ).toBe(true);
    expect(
      takesMoves([`addEventListener("keydown", (e) => { if (e.key === "Enter") send(); })`]),
    ).toBe(false);
    expect(
      takesMoves([
        `el.onkeydown = (e) => { if (["ArrowUp", "ArrowDown", "ArrowLeft"].includes(e.key)) pick(e); }`,
      ]),
    ).toBe(false);
    expect(takesMoves(["<canvas></canvas><script>requestAnimationFrame(draw)</script>"])).toBe(
      false,
    );
  });

  it("does not open anything when there is no browser", async () => {
    put({ "index.html": "<h1>x</h1>" });
    expect(await lookAtPage(folder, "index.html", { hasBrowser: async () => false })).toEqual({
      page: "index.html",
      opened: false,
      judged: false,
      why: NO_BROWSER,
      faults: [],
      seen: [],
    });
  });

  it("gets the browser's page only from a browser that is closed to other addresses", async () => {
    const open = new OmegaPlaywrightBrowserToolsProvider({ headless: true });
    const page = (open as unknown as Record<symbol, () => Promise<unknown>>)[
      Symbol.for("omega.browser-tools.closed-page")
    ]!;
    await expect(page.call(open)).rejects.toThrow("only with allowedOrigins");
    expect(
      Object.getOwnPropertyNames(OmegaPlaywrightBrowserToolsProvider.prototype).filter((name) =>
        /closed.?page/iu.test(name),
      ),
    ).toEqual([]);
  });
});

/** Some Linux systems do not let Playwright's Chromium start its own sandbox. Then no page is opened there. */
const opensPages = await (async () => {
  const place = mkdtempSync(path.join(tmpdir(), "page-look-first-"));
  writeFileSync(path.join(place, "index.html"), "<h1>x</h1>");
  try {
    return (await lookAtPage(place, "index.html")).opened;
  } finally {
    rmSync(place, { recursive: true, force: true });
  }
})();

describe.skipIf(!opensPages)("looking at a page", { timeout: 90_000 }, () => {
  let other: Server | undefined;
  afterEach(() => {
    other?.close();
    other = undefined;
  });
  const look = async (files: Record<string, string>, atMostMs?: number) => {
    put(files);
    const { page, opened, why, judged, ...found } = await lookAtPage(
      folder,
      "index.html",
      atMostMs === undefined ? {} : { atMostMs },
    );
    expect({ page, opened, why }).toEqual({ page: "index.html", opened: true, why: undefined });
    expect(judged).toBe(!found.seen.some((seen) => /so it did not see the page/u.test(seen)));
    return found;
  };

  it("finds nothing wrong with a game whose figure walks while cars drive by themselves", async () => {
    expect(await look({ "index.html": game(WALKS) })).toEqual({
      faults: [],
      seen: ["with D and → held, the picture changes in a way it does not without"],
    });
  });

  it.each([
    [STUCK, 1],
    [WALKS, 0],
  ])("does not press the pause of a game that runs already, nor take the ring of a button for a movement", async (walks, faults) => {
    const pause = `<button id="pause" onclick="on = !on">PAUSE</button>`;
    const page = game(walks)
      .replace(/<div id="start-card">.*?<\/div>/u, pause)
      .replace("let on = false", "let on = true")
      .replace(/document\.querySelector\("#go"\)[^\n]*\n/u, "");
    put({ "index.html": page });
    const found = await lookAtPage(folder, "index.html");
    expect(found.faults).toHaveLength(faults);
    if (faults > 0) expect(found.faults[0]).toContain("no key moves anything: after a click on it");
  });

  it("says of a figure that only turns its arm that it cannot tell", async () => {
    const arm = `<div id="arm" style="position:absolute;top:310px;left:340px;width:30px;height:8px;background:#fff"></div><canvas `;
    const turns = `${STUCK} for (const [key, left] of [["KeyD", 340], ["KeyA", 270]]) if (keys[key]) arm.style.left = left + "px";`;
    expect(await look({ "index.html": game(turns).replace("<canvas ", arm) })).toEqual({
      faults: [],
      seen: [expect.stringMatching(/^with A and ← held only a small part .* cannot tell/u)],
    });
  });

  it.each([
    ["a sign", `<button>🔇</button><button title="Start game">▶</button>`, 1],
    ["a picture with a name", `<button>?</button><button><svg width="40" height="40"><title>Play</title></svg></button>`, 1],
    ["one button that starts and stops", `<button>Start / Pause</button>`, 0],
    ["words behind the rules", `<button>How to play</button><button>Start</button>`, 1],
    ["the first of all", `<button>Load level 1</button>`, 0],
  ])("starts a game by %s", async (_what, buttons, at) => {
    const page = game(WALKS)
      .replace(/<div id="start-card">.*?<\/div>/u, buttons)
      .replace(/document\.querySelector\("#go"\)[^\n]*\n/u, `document.querySelectorAll("button")[${at}].onclick = () => { on = true; };\n`);
    expect((await look({ "index.html": page })).seen).toEqual([
      expect.stringContaining("the picture changes"),
    ]);
  });

  it.each([
    ["one step for a key press", `if (keys.KeyD && !me.went) { me.went = true; me.x += 40; }`],
    ["one small step", `if (keys.KeyD && !me.went) { me.went = true; me.x += 8; }`],
    ["to one of two places", `if (keys.KeyD) me.x = 360; if (keys.KeyA) me.x = 300;`],
  ])("does not call a game dead whose figure goes %s", async (_what, walks) => {
    const page = game(`void [keys.KeyW, keys.KeyS, keys.KeyA]; ${walks}`);
    expect(await look({ "index.html": page })).toEqual({
      faults: [],
      seen: [expect.stringContaining("with D and → held only a small part")],
    });
  });

  it.each([
    ["counts down", `<button>Start</button>`, `button.onclick = () => { button.remove(); setTimeout(() => { on = true; }, 3_000); };`],
    ["loads first", ``, `setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<button>Start</button>"); document.querySelector("button").onclick = () => { on = true; }; }, 2_000);`],
    ["asks for a car", `<button>Start</button>`, `button.onclick = () => { button.outerHTML = "<p>Your car</p><button>Red</button>"; document.querySelector("button").onclick = () => { on = true; }; };`],
    ["asks for a name and a card", `<input><button>Start</button>`, `button.onclick = () => { if (document.querySelector("input").value === "") return; button.outerHTML = "<div style='width:200px;height:60px;cursor:pointer'>Red</div>"; document.querySelector("div").addEventListener("click", () => { on = true; }); };`],
    ["waits for a key of its own", ``, `addEventListener("keydown", (e) => { if (e.code === "Digit1") on = true; });`],
  ])("does not call a game dead that %s before it starts", async (_what, buttons, script) => {
    const page = game(WALKS)
      .replace(/<div id="start-card">.*?<\/div>/u, buttons)
      .replace(/document\.querySelector\("#go"\)[^\n]*\n/u, () => `const button = document.querySelector("button"); ${script}\n`);
    expect((await look({ "index.html": page })).seen).toEqual([
      expect.stringContaining("the picture changes in a way"),
    ]);
  });

  it("sees a jump that has landed again after a second", async () => {
    const jumps = `void [keys.KeyA, keys.KeyS, keys.KeyD]; if (keys.KeyW && me.up === undefined) me.up = 40;
      if (me.up > 0) { me.up -= 1; me.y = 300 - 90 * Math.sin(Math.PI * me.up / 40); }`;
    expect((await look({ "index.html": game(jumps) })).seen).toEqual([
      expect.stringContaining("with W and ↑ held"),
    ]);
  });

  it("finds a figure that no key moves, though the cars drive", async () => {
    expect(await look({ "index.html": game(STUCK) })).toEqual({
      faults: [expect.stringMatching(/^no key moves anything: after a click on “ENTER THE CITY”/u)],
      seen: [],
    });
  });

  it("finds an error that only a held key brings, and gives a page that fades in its time", async () => {
    const found = await look({
      "index.html": game(`${WALKS} if (keys.KeyW) null.x;`).replace("(keys.KeyD ? 1 : 0)", "0"),
    });
    expect(found.faults[0]).toContain("Cannot read properties of null");
    const late =
      "<!doctype html><script>setTimeout(() => { document.body.textContent = 'Hello'; }, 2000)</script>";
    expect(await look({ "index.html": late })).toEqual({ faults: [], seen: [] });
  });

  it("says where a script is broken", async () => {
    expect(
      await look({
        "index.html": '<!doctype html><p>x</p><script src="js/a.js"></script>',
        "js/a.js": "let a = 1;\nlet b = );\n",
      }),
    ).toEqual({
      faults: ["error in the console: “SyntaxError: Unexpected token ')'” at “js/a.js:2”"],
      seen: [],
    });
  });

  it.each([
    [
      "a form",
      '<form><label>Name <input id="n"></label><button>Start now</button></form><script>document.querySelector("#n").addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });</script>',
    ],
    ["a text page", "<h1>Bread</h1><p>Flour, water, salt.</p>"],
    [
      "a chart that is drawn once",
      '<canvas width="400" height="300"></canvas><script>document.querySelector("canvas").getContext("2d").fillRect(9, 9, 90, 90)</script>',
    ],
  ])("does not call %s broken because no key moves it", async (_what, body) => {
    expect(await look({ "index.html": `<!doctype html>${body}` })).toEqual({
      faults: [],
      seen: [],
    });
  });

  it("names a missing file, an empty window and an error nobody caught", async () => {
    expect(await look({ "index.html": '<!doctype html><script src="gone.js"></script>' })).toEqual({
      faults: ["it asks for “gone.js”, which is not there", "the window stays empty"],
      seen: [],
    });
    expect(
      (await look({ "index.html": "<!doctype html><p>x</p><script>\nnull.x;\n</script>" })).faults,
    ).toEqual([
      "error in the console: “TypeError: Cannot read properties of null (reading 'x')” at “index.html:2”",
    ]);
  });

  it("gives a page its own files in each way it asks for them, and leaves a huge one out", async () => {
    put({ "film.mp4": "" });
    truncateSync(path.join(folder, "film.mp4"), 60 * 1024 * 1024);
    const found = await look({
      "index.html": `<!doctype html><p id="p">x</p><video src="film.mp4"></video><script type="module" crossorigin src="js/main.js"></script>`,
      "js/main.js": `import { add } from "./add.js"; const w = new Worker("js/work.js"); w.onerror = () => console.error("worker"); w.onmessage = (e) => { if (e.data !== add(1, 2)) console.error("wrong"); fetch("map.json", { credentials: "omit" }).then((r) => r.json()).then((m) => { if (m.a !== 1) console.error("map"); }); };`,
      "js/add.js": "export const add = (a, b) => a + b;",
      "js/work.js": "fetch('/map.json').then((r) => r.json()).then((m) => postMessage(m.a + 2));",
      "map.json": '{"a":1}',
    });
    expect(found).toEqual({
      faults: [],
      seen: ["“film.mp4” was left out: larger than 50 MB, or not readable"],
    });
  });

  it("cleans what the page says", async () => {
    const found = await look({
      "index.html":
        "<!doctype html><p>x</p><script>console.error('\\u001b[2J\\u001b]0;evil\\u0007red\\u0000 \\u202etxt “no quote”')</script>",
    });
    expect(found.faults).toEqual(['error in the console: “red txt "no quote"”']);
  });

  it("does not judge a page that needs the internet or a server of its own", async () => {
    const found = await look({
      "index.html":
        '<!doctype html><p>x</p><script src="https://cdn.example.com/three.js"></script><script>new THREE.Scene()</script>',
    });
    expect(found).toEqual({
      faults: [],
      seen: [expect.stringContaining("it loads code or data from cdn.example.com")],
    });
    const api = await look({
      "index.html":
        "<!doctype html><p>x</p><script>fetch('/api/items').then((r) => r.json()).then((l) => l.map(String));</script>",
    });
    expect(api).toEqual({
      faults: [],
      seen: [expect.stringContaining("it asks its server for “api/items”")],
    });
  });

  it("lets the page reach nothing but its folder", async () => {
    let asked = 0;
    other = createServer((_request, response) => {
      asked += 1;
      response.setHeader("access-control-allow-origin", "*");
      response.end("secret");
    });
    await new Promise<void>((resolve) => other!.listen(0, "127.0.0.1", resolve));
    const near = `127.0.0.1:${(other.address() as AddressInfo).port}`;
    const outside = `${folder}-outside.json`;
    writeFileSync(outside, "secret");
    symlinkSync(outside, path.join(folder, "link.json"));
    // It says aloud what it got. Keys are looked at too, so the tabs of that part are closed in the same way.
    const found = await look({
      ".hidden.json": "secret",
      "index.html": game(WALKS).replace(
        "<script>",
        `<script>
        for (const url of ["http://${near}/x", "https://example.com/", "/link.json", "/../${path.basename(outside)}", "/.hidden.json", "file://${outside}"])
          fetch(url).then((r) => r.ok ? r.text() : "").then((t) => t && console.error("GOT " + url)).catch(() => {});
        try { new WebSocket("ws://${near}/"); } catch {}
        new Image().src = "http://${near}/picture.png";
        navigator.sendBeacon("http://${near}/beacon", "x");
        const call = new RTCPeerConnection({ iceServers: [{ urls: "turn:secret.example.com:3478?transport=tcp", username: "x", credential: "x" }] });
        call.createDataChannel("x"); call.createOffer().then((offer) => call.setLocalDescription(offer));
        window.open("http://${near}/window");`,
      ),
    });
    rmSync(outside);
    expect(asked).toBe(0);
    // Not even a name goes out: a lookup shows in no request, so the rule itself is what can be checked here.
    expect(BROWSER_ARGUMENTS).toContain(
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    );
    expect(found.faults.filter((fault) => fault.includes("GOT"))).toEqual([]);
    expect(found.seen.join("\n")).toContain(near);
  });

  it("ends a page that never lets go, and one that asks without end, and says so", async () => {
    const at = Date.now();
    expect(
      (await look({ "index.html": "<!doctype html><h1>x</h1><script>for (;;);</script>" })).faults,
    ).toEqual([expect.stringMatching(/^it did not answer for 10 seconds after it was opened/u)]);
    expect(
      (
        await look({
          "index.html": "<!doctype html><h1>x</h1><script>for (;;) alert('x');</script>",
        })
      ).faults,
    ).toEqual(["it opens one dialog after the other, without end"]);
    expect(Date.now() - at).toBeLessThan(40_000);
  });

  it("answers the dialogs of a page that opens some", async () => {
    expect(
      await look({
        "index.html": "<!doctype html><h1>x</h1><script>alert('Hello'); confirm('Sure?');</script>",
      }),
    ).toEqual({
      faults: [],
      seen: ["it opened 2 dialogs"],
    });
  });

  it("does not blame the page when the look runs out of time at its keys", async () => {
    const found = await look(
      {
        "index.html": game(
          `${WALKS} for (const end = performance.timeOrigin + 1e15, at = new Uint8Array(2e8); at[0] < 1; at[0] += 1) at.fill(1);`,
        ),
      },
      6_000,
    );
    expect(found.faults).toEqual([]);
  });

  it("stops at once when the person stops", async () => {
    put({ "index.html": "<!doctype html><h1>x</h1><script>for (;;);</script>" });
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 1_500);
    const at = Date.now();
    await expect(lookAtPage(folder, "index.html", { signal: stop.signal })).rejects.toThrow(
      "stopped",
    );
    expect(Date.now() - at).toBeLessThan(6_000);
  });
});
