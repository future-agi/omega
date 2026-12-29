import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";
import { lateEmoji } from "./bundle-late-emoji.mjs";

const store = fileURLToPath(new URL("../../../node_modules/.pnpm/", import.meta.url));
const folder = readdirSync(store).find((name) => /^string-width@8/u.test(name));
const source = readFileSync(path.join(store, folder, "node_modules/string-width/index.js"), "utf8");

/** The pattern of the package, and the two that stand in for it. */
const whole = /^\p{RGI_Emoji}$/v;
const written = /const mayBeEmojiRegex = (\/.*\/u);/u.exec(lateEmoji(source))[1];
const mayBe = new RegExp(written.slice(1, -2), "u");

test("every sign that is an emoji by itself is asked about, and so are those of several signs", () => {
  let found = 0;
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const sign = String.fromCodePoint(code);
    for (const text of [sign, `${sign}\uFE0F`, `${sign}\uFE0F\u20E3`, `${sign}\u{1F3FB}`]) {
      if (!whole.test(text)) continue;
      found += 1;
      assert.ok(mayBe.test(text), `U+${code.toString(16)}`);
    }
  }
  assert.ok(found > 1_400, String(found));
  const joined = ["👨‍👩‍👧", "❤️‍🔥", "🏴󠁧󠁢󠁥󠁮󠁧󠁿", "🇮🇳", "⛹🏻‍♂️", "🏳️‍🌈", "👁️‍🗨️", "🧑🏽‍🚀", "⛓️‍💥"];
  for (const text of joined)
    assert.deepEqual([text, whole.test(text), mayBe.test(text)], [text, true, true]);
});

test("the signs that the chat draws do not have the large pattern built", () => {
  for (const sign of ["·", "▸", "─", "│", "❯", "✦", "⏺", "…", "é", "漢", "▄", "◆", "✓", "↑"])
    assert.ok(!mayBe.test(sign), sign);
});

test("another form of the package is told, not passed over", () => {
  assert.throws(
    () => lateEmoji(source.replaceAll("rgiEmojiRegex", "emoji")),
    /review bundle-late-emoji\.mjs/u,
  );
});
