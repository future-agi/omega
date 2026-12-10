// Release notes use the same ship-set coordinates as npm staging, never an invented scope rename.
import { npmNameMap } from "../../release/coordinates.mjs";

// Take the maximal name-character run; never resolve a known prefix of an unknown name.
// Markdown is not parsed here. Versions, anchors and subpaths remain untouched suffixes.
const MENTION = /@omega\/[a-z0-9._-]*/gu;
const SHIPPED_NAME = /^@omega\/[a-z0-9-]+$/u;

export function notesNameMapper(distribution) {
  const names = npmNameMap(distribution);
  for (const name of names.keys()) {
    if (!SHIPPED_NAME.test(name)) {
      throw new Error(`release notes ship map names must match @omega/[a-z0-9-]+: ${name}`);
    }
  }
  const unmapped = new Map();
  return {
    map(text, source) {
      return text.replace(MENTION, (token, offset) => {
        // The asserted ship-map grammar makes trailing punctuation/emphasis unambiguous.
        const mention = token.replace(/[._]+$/u, "");
        const published = names.get(mention);
        if (published === undefined) {
          // Keep the wildcard visible in diagnostics, without treating it as a name character.
          const diagnostic = mention === "@omega/" && text[offset + token.length] === "*" ? "@omega/*" : mention;
          const sources = unmapped.get(diagnostic) ?? new Set();
          sources.add(source);
          unmapped.set(diagnostic, sources);
          return token;
        }
        return published + token.slice(mention.length);
      });
    },
    finish() {
      if (unmapped.size) {
        const details = [...unmapped].map(([name, sources]) => `${name}: ${[...sources].join("; ")}`);
        throw new Error(`release notes have no published npm name for these mentions (release/distribution.json ship set):\n${details.join("\n")}`);
      }
    }
  };
}
