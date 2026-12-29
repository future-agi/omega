// string-width builds one pattern out of all emoji when it loads: 21 ms before the first screen of the chat, and its first uses take 10 ms
// more. A sign that is no emoji by itself does not need it. In the bundle it is built for the first text that can be one.
import { readFile } from "node:fs/promises";

const BUILDS = "const rgiEmojiRegex = /^\\p{RGI_Emoji}$/v;";
/**
 * Every emoji of the standard holds a sign that is shown as a picture by itself (flags, skin tones and joined ones do too), or the sign
 * that asks for the picture (U+FE0F).
 */
const LATE = `const mayBeEmojiRegex = /[\\p{Emoji_Presentation}\\uFE0F]/u;
let builtEmojiRegex;
const rgiEmojiRegex = { test: segment => mayBeEmojiRegex.test(segment) && (builtEmojiRegex ??= /^\\p{RGI_Emoji}$/v).test(segment) };`;

export function lateEmoji(source) {
  if (source.split(BUILDS).length !== 2 || source.split("rgiEmojiRegex").length !== 3)
    throw new Error(
      "string-width looks for emoji in another way now; review bundle-late-emoji.mjs",
    );
  return source.replace(BUILDS, () => LATE);
}

export function lateEmojiPlugin() {
  let isApplied = false;
  return {
    plugin: {
      name: "late-emoji",
      setup(build) {
        build.onLoad(
          { filter: /[\\/]string-width@8[^\\/]*[\\/]node_modules[\\/]string-width[\\/]index\.js$/ },
          async (args) => {
            isApplied = true;
            return { contents: lateEmoji(await readFile(args.path, "utf8")), loader: "js" };
          },
        );
      },
    },
    assertApplied() {
      if (!isApplied)
        throw new Error("the bundle has no string-width 8 any more; review bundle-late-emoji.mjs");
    },
  };
}
