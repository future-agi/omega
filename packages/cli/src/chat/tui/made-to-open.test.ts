/** After an answer the one file that a person wants to see is offered: which one, and when none. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { opensAlone } from "../made-pages.js";
import type { FilePlaces } from "./answer-files.js";
import { type LastWork, madeToOpen } from "./made-to-open.js";

const PAGE = "<!doctype html><h1>Shop</h1>\n";

describe.skipIf(process.platform === "win32")("the file that an answer is about", () => {
  let home = "";
  let shop = "";
  let places: FilePlaces;
  const since = Date.now() - 60_000;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-made-to-open-")));
    shop = path.join(home, "shop");
    mkdirSync(shop);
    places = { folders: () => [shop], home, env: {} };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const put = (name: string, text = PAGE): string => {
    const file = path.join(shop, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return name;
  };
  const offered = (
    answer: string,
    names: readonly string[],
    last?: LastWork,
  ): string | undefined => {
    const messages = [
      { role: "user", text: "make it" } as const,
      { role: "assistant", text: answer } as const,
      { role: "system", text: "✓ 4m" } as const,
    ];
    const file = madeToOpen(messages, last ?? { names, since }, opensAlone, places);
    return file === undefined ? undefined : path.relative(shop, file.path);
  };

  it("is the start page of a site, whatever else was made and in whatever order", () => {
    const names = ["site/index.html", "site/shop/index.html", "site/find-us.html"].map((name) =>
      put(name),
    );
    names.push(put("site/style.css", "a{}"), put("site/logo.png", "x"));
    expect(offered("The site is ready.", names)).toBe("site/index.html");
    expect(offered("The site is ready.", [...names].reverse())).toBe("site/index.html");
  });

  it("is the page that the answer names, before another one", () => {
    const names = [put("index.html"), put("game.html")];
    expect(offered("Open `game.html` in a browser.", names)).toBe("game.html");
    expect(offered(`xdg-open ${path.join(shop, "game.html")}`, names)).toBe("game.html");
  });

  it("without a page is a picture or a document that the answer names and that this message made", () => {
    put("chart.png", "x");
    expect(offered("Here is chart.png.", [])).toBe("chart.png");
    expect(offered("The numbers are drawn.", ["chart.png"])).toBeUndefined();
    const old = path.join(shop, "chart.png");
    utimesSync(old, new Date(since - 60_000), new Date(since - 60_000));
    expect(offered("chart.png shows the old numbers.", [])).toBeUndefined();
  });

  it("is never a page that needs more than a browser", () => {
    const vite = put("app/index.html", '<!doctype html><script src="/src/main.tsx"></script>');
    put("app/package.json", '{"devDependencies":{"vite":"6"}}');
    const template = put("views/shop.html", "<!doctype html>{% block a %}");
    expect(offered("Changed.", [vite, template])).toBeUndefined();
    expect(offered(`Changed ${vite}.`, [vite])).toBeUndefined();
  });

  it("is never code, a program, a file that is gone, or one outside the folder of the chat", () => {
    const names = [
      put("cart.ts", "1"),
      put("run.sh", "ls"),
      put("start.command", "ls"),
      "gone.html",
    ];
    writeFileSync(path.join(home, "other.html"), PAGE);
    writeFileSync(path.join(home, "report.pdf"), "x");
    const answer = `cart.ts, run.sh, start.command, gone.html, ${home}/other.html, ${home}/report.pdf`;
    expect(offered(answer, [...names, path.join(home, "other.html")])).toBeUndefined();
  });

  it("is nothing after a message that did nothing, or that was stopped", () => {
    put("index.html");
    const messages = [{ role: "assistant", text: "Open index.html." } as const];
    expect(madeToOpen(messages, undefined, opensAlone, places)).toBeUndefined();
  });
});
