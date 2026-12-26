import { regExpTester } from "./own-fields.js";

/** Fields that hold a name or an id the program reads back, not text that someone wrote. */
const NAMING_FIELD = regExpTester(
  /^(?:role|type|kind|status|mode|protocol|outcome|route|scope|source|api|vendor|provider|model|name|tool|toolName|tools|toolNames|tags|file|id|ids)$|[a-z](?:Id|Ids|Role|At|Mode|Status|Kind|Protocol|Hash|Fingerprint)$/u,
);
/** Fields whose object is a tool's input or output, or a failure: whatever is inside is text, whatever its name is. */
const CONTENT_FIELD = regExpTester(
  /^(?:input|output|args|arguments|parameters|params|result|results|error|data|payload|body)$/u,
);
/** Words, numbers and version marks joined by punctuation: what names and ids are written with. */
const READABLE_NAME = regExpTester(
  /^(?:[A-Za-z]+|v?\d{1,8})(?:[-_.:/ ](?:[A-Za-z]+|v?\d{1,8}))*$/u,
);

/**
 * Tells, in the order JSON.stringify visits a document, whether a string is a name or an id. Pass each holder, field name
 * and value once. A run's own `input` object holds ids beside the text, so it is judged field by field.
 */
export function namingFields(): (holder: unknown, name: string, item: unknown) => boolean {
  let root: unknown;
  const content = new WeakSet<object>();
  const lists = new WeakSet<object>();
  return (holder, name, item) => {
    if (root === undefined) {
      root = item;
      return false;
    }
    const inContent = content.has(holder as object);
    const naming = !inContent && (lists.has(holder as object) || NAMING_FIELD(name));
    if (item === null || typeof item !== "object") return naming;
    if (inContent || (CONTENT_FIELD(name) && !(holder === root && name === "input")))
      content.add(item);
    else if (naming && Array.isArray(item)) lists.add(item);
    return false;
  };
}

/**
 * The values to hide in a name or an id: not the ones that read like a name themselves (a saved password that is the word
 * `assistant` would make a saved chat unreadable to Omega). A key with letters and digits mixed is hidden there too.
 */
export function hiddenInNames(values: readonly string[]): string[] {
  return values.filter((value) => !READABLE_NAME(value));
}
