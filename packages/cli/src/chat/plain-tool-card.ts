/**
 * What a call of a tool does, in words for the person who is asked about it. Every word is Omega's own: from the name of
 * the tool and its server, and from the fields of the call. What a server says about its own tool is never repeated, since
 * nobody has checked it.
 */
import { isRule, ruleCard } from "./rule-tool.js";
import { builtInToolCallName, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { ownField, regExpTest } from "../own-fields.js";
import type { PageInWords } from "./page-on-card.js";
import type { CardYes } from "./types.js";

export interface PlainCall {
  /** What stands on the card below its first line: the text that goes out, or the fields of the call. All of it. */
  readonly shows: string;
  readonly card: CardYes;
}

const SECRET_FIELD = /(?:api[_-]?key|authorization|credential|password|passwd|secret|token(?!s))/iu;
/** So short that the first line can hold it. */
const SHORT_TEXT = 48;

/** The email addresses of a text of any length: from each `@` outwards, so a long text without a blank costs no more than another one. */
function countEmails(text: string): number {
  let count = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (
      regExpTest(/[^\s@,;<>"']$/u, text.slice(Math.max(0, at - 2), at)) &&
      regExpTest(/^[^\s@,;<>"']+\.[a-z]{2,}/iu, text.slice(at + 1, at + 256))
    )
      count += 1;
  }
  return count;
}

/** Marks around words that are not Omega's own. Such marks and line ends inside them become plain signs, so the words end where they end. */
export const quoted = (words: string): string =>
  `“${words
    .trim()
    .replace(/[“”„‟«»]/gu, '"')
    .replace(/[\r\n\u2028\u2029]+/gu, "\\n")}”`;
/** A selector or a role as it is; in marks when a bracket or a line end in it could end the brackets around it. */
const inBrackets = (where: string): string =>
  regExpTest(/^[^()“”\r\n\u2028\u2029]*$/u, where) ? where : quoted(where);

/** `16 email addresses, as a table,`, `640 characters`: only what can be counted. */
export function describeText(text: string): string {
  const lines = text.split(/\r\n|\r|\n/u).filter((line) => line.trim() !== "");
  const cells = lines.map((line) => line.split("\t").length);
  const emails = countEmails(text);
  const also = emails > 2 ? ` with ${emails} email addresses` : "";
  if (lines.length > 1 && (cells[0] ?? 0) > 1 && cells.every((count) => count === cells[0]))
    return emails === lines.length
      ? `${emails} email addresses, as a table,`
      : `a table of ${lines.length} rows${also}`;
  const only = lines.length === 1 ? text.trim() : "";
  if (only !== "" && only.length <= SHORT_TEXT) return quoted(only);
  const { length } = Array.from(text);
  return `${length.toLocaleString("en-US")} character${length === 1 ? "" : "s"}${also}`;
}

const text = (args: JsonObject, name: string): string | undefined => {
  const value = ownField(args, name);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};
/** How a `ref` of the browser's own looks (browser-tools-provider: ACCESSIBILITY_REF_TOKEN_PATTERN). */
const OWN_REF = /^s\d+_[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

/**
 * What a browser call acts on. The browser goes by one field and looks at no other: a `ref` first, then a selector, and only
 * then the words of the page, in the order of `words` (browser-tools-provider: locatorFromClickInput, locatorFromTypeInput,
 * locatorFromFormField). So a name counts as the name of the thing only where the browser finds it by that name. Beside a
 * `ref` or a selector it is what Omega calls it, and the card says it like that.
 */
interface Target {
  /** The field that decides, and for a name beside it that field too. */
  readonly by: readonly string[];
  /** Whole, for the body of the card. */
  readonly whole: string;
  /** For the first line; absent when that has no room for it. */
  readonly short: string | undefined;
  /** The browser finds it by these words. */
  readonly isNamed: boolean;
}

function targetOf(args: JsonObject, words: readonly string[], thing: string): Target {
  const given = (name: string): string | undefined => {
    const value = ownField(args, name);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  // Of a `ref` that is not one of its own the browser takes no notice.
  const place = ["ref", "selector"].find(
    (name) => given(name) !== undefined && (name !== "ref" || regExpTest(OWN_REF, given(name)!)),
  );
  // The browser looks for a `name` only together with a `role`.
  const found =
    place !== undefined
      ? undefined
      : words.find(
          (one) => given(one) !== undefined && (one !== "name" || given("role") !== undefined),
        );
  if (found !== undefined) {
    const says = quoted(given(found)!);
    return {
      by: [found],
      whole: says,
      short: given(found)!.length <= SHORT_TEXT ? says : undefined,
      isNamed: true,
    };
  }
  const name = words.find((one) => given(one) !== undefined);
  const points = ["x", "y"].flatMap((one) =>
    typeof ownField(args, one) === "number" ? [`${one} ${String(ownField(args, one))}`] : [],
  );
  const where =
    place !== undefined
      ? given(place)!
      : given("role") !== undefined
        ? `a ${given("role")!}`
        : points.join(", ");
  const by = [
    place ?? (given("role") !== undefined ? "role" : undefined),
    ...(place === undefined && given("role") === undefined && points.length > 0 ? ["x", "y"] : []),
  ].filter((one): one is string => one !== undefined);
  const at = where === "" ? "" : ` (${inBrackets(where)})`;
  const called =
    name === undefined
      ? `${thing} that Omega cannot name`
      : `${thing} that Omega calls ${quoted(given(name)!)}`;
  const short = `${called}${at}`;
  return {
    by: name === undefined ? by : [...by, name],
    whole: short,
    short: short.length <= 2 * SHORT_TEXT ? short : undefined,
    isNamed: false,
  };
}

/** Longer than any password: a text of this length is shown, whatever its field is called. */
const LONGEST_SECRET = 100;
/** What the further lines of a value begin with. No field begins like that, so no value can look like the next field. */
const FURTHER = "    ";
/** A field that is called like a secret keeps its value to itself, and says how long that is. */
function valueInWords(isSecret: boolean, value: unknown): string {
  const shown = String(typeof value === "string" ? value : JSON.stringify(value));
  return isSecret &&
    typeof value !== "number" &&
    typeof value !== "boolean" &&
    shown.length <= LONGEST_SECRET
    ? `not shown, it can be a secret (${shown.length} characters)`
    : shown.split(/\r\n|\r|\n|\u2028|\u2029/u).join(`\n${FURTHER}`);
}
/** The name of a field; in marks when it holds more than a name does. */
const nameInWords = (name: string): string =>
  regExpTest(/^[\p{L}\p{N}_$][\p{L}\p{N} _.()/*$-]*$/u, name) ? name : quoted(name);
/** The short fields first: below a long text nobody looks for another field. */
const shortFirst = (fields: readonly string[]): string => {
  const isShort = (field: string): boolean =>
    field.length <= 2 * LONGEST_SECRET && !field.includes("\n");
  return [...fields.filter(isShort), ...fields.filter((field) => !isShort(field))].join("\n");
};

/** Whether this is a call of the chat's own save tool that keeps a rule for every message. */
export function keepsRule(request: ToolApprovalRequest): boolean {
  const provenance = ownField(ownField(request, "annotations") ?? {}, "provenance");
  const source = provenance === undefined ? undefined : ownField(provenance as object, "source");
  return (
    request.toolName === "remember" &&
    source === "@omega/cli/chat/memory-tools" &&
    isRule(request.arguments)
  );
}

/** Undefined for a tool that has its own words elsewhere. `page`: where the browser was last seen. */
export function plainCall(
  request: ToolApprovalRequest,
  page: PageInWords | undefined,
): PlainCall | undefined {
  const args = (request.arguments ?? {}) as JsonObject;
  const tool = builtInToolCallName(request);
  if (tool?.startsWith("browser_") === true) return browserCall(tool, args, page);
  if (tool !== undefined && tool !== "") return undefined;
  const provenance = ownField(ownField(request, "annotations") ?? {}, "provenance") as
    { readonly kind?: unknown; readonly source?: unknown } | undefined;
  const source = provenance === undefined ? undefined : ownField(provenance, "source");
  const kind = provenance === undefined ? undefined : ownField(provenance, "kind");
  const server = kind === "mcp" && typeof source === "string" && source !== "" ? source : undefined;
  if (keepsRule(request)) return ruleCard(args, ownField(request, "reason"));
  const { shows, count } = fieldsInWords(args);
  return {
    shows,
    card: {
      title: `use ${plainToolName(String(request.toolName), server)}${server === undefined ? "" : ` of ${server}`}`,
      about: count === 0 ? "nothing goes along" : "what goes along",
    },
  };
}

/** `create_page` for `mcp__notion__create_page` of the server `notion`, which the card names. Any other name stays whole: it says where the tool is from. */
function plainToolName(name: string, server: string | undefined): string {
  const before =
    server === undefined
      ? undefined
      : [`mcp__${server}__`, `${server}__`, `${server}_`].find(
          (one) => name.startsWith(one) && name.length > one.length,
        );
  return before === undefined ? name : name.slice(before.length);
}

/** Each field on lines of its own, whole. What can be a secret is named and not shown. */
function fieldsInWords(args: JsonObject): { readonly shows: string; readonly count: number } {
  const names = Object.keys(args);
  const shows = shortFirst(
    names.map(
      (name) => `${nameInWords(name)}: ${valueInWords(regExpTest(SECRET_FIELD, name), args[name])}`,
    ),
  );
  return { shows: names.length === 0 ? "nothing" : shows, count: names.length };
}

/** What a browser call says besides, in words. None of it is left out. */
function inWords(name: string, value: unknown): readonly string[] {
  const shown = valueInWords(false, value);
  switch (name) {
    case "clear":
      return [
        value === true ? "It empties the field first." : "It adds to what stands in the field.",
      ];
    case "ref":
      // One of the browser's own is a name inside Omega. It says nothing to a person.
      return typeof value === "string" && regExpTest(OWN_REF, value)
        ? []
        : [`Where on the page: ${shown}.`];
    case "selector":
    case "role":
      return [`Where on the page: ${shown}.`];
    case "submit":
      return [`Then it presses: ${shown}.`];
    case "type":
      return [`It is a ${shown} field.`];
    case "selectBy":
      return [`It chooses by the ${shown}.`];
    case "timeoutMs":
      return typeof value === "number"
        ? [`It waits at most ${Math.ceil(value / 1000)} s.`]
        : [`${nameInWords(name)}: ${shown}`];
    case "includeScreenshot":
      return [
        value === true ? "It takes a picture of the page." : "It takes no picture of the page.",
      ];
    default:
      return [`${nameInWords(name)}: ${shown}`];
  }
}

/** The card of a text or a form for a web page. A lasting yes to it would cover only the very same text, so it is not offered. */
export const typesIntoPage = (yes: CardYes | undefined): boolean =>
  yes?.shows !== undefined && (yes.about === "text" || yes.about === "fields");

function browserCall(
  tool: string,
  args: JsonObject,
  page: PageInWords | undefined,
): PlainCall | undefined {
  const at = page === undefined ? "a web page" : page.place;
  /** Every field of the call but those that the card has said already. */
  const technical = (
    said: readonly (string | undefined)[],
    first: readonly string[] = [],
  ): { readonly fields?: string } => {
    const lines = [
      ...first,
      ...Object.entries(args)
        .filter(([name]) => !said.includes(name))
        .flatMap(([name, value]) => inWords(name, value)),
    ];
    // The page can have gone elsewhere since Omega last looked at it.
    return lines.length === 0 && page === undefined
      ? {}
      : {
          fields: [
            ...lines,
            ...(page === undefined ? [] : [`Omega last saw the browser at ${page.line}.`]),
          ].join("\n"),
        };
  };
  switch (tool) {
    case "browser_type": {
      const typed = ownField(args, "text");
      if (typeof typed !== "string") return undefined;
      // Without emptying the field first the browser types sign by sign: there each line end is an Enter, and each tab a Tab.
      const isTyped = ownField(args, "clear") === false;
      const pressed = isTyped && regExpTest(/[\r\n]/u, typed);
      const enter = ownField(args, "pressEnter") === true || pressed ? " and press Enter" : "";
      const besides = [
        ...(ownField(args, "clear") === undefined ? inWords("clear", true) : []),
        ...(pressed ? ["It presses Enter at each line end of the text."] : []),
        ...(isTyped && typed.includes("\t")
          ? ["It presses Tab at each tab of the text, and goes on in the next field."]
          : []),
      ];
      const target = targetOf(args, ["label", "name"], "a field");
      // A `ref` alone says nothing to a person: there the page is the place, and the whole text has the `ref`.
      const isBare = !target.isNamed && target.by.every((name) => name === "ref");
      const into = isBare ? undefined : target.short;
      return {
        shows: typed,
        card: {
          title: `type ${describeText(typed)} into ${into === undefined ? "" : `${into} on `}${at}${enter}`,
          about: "text",
          ...technical(
            [
              "text",
              ...(ownField(args, "pressEnter") === true ? ["pressEnter"] : []),
              ...(into === undefined ? [] : target.by),
            ],
            besides,
          ),
        },
      };
    }
    case "browser_fill_form": {
      const fields = ownField(args, "fields");
      if (!Array.isArray(fields)) return undefined;
      const besides: string[] = [];
      const shows = fields
        .map((one) => {
          const field = (typeof one === "object" && one !== null ? one : {}) as JsonObject;
          const target = targetOf(field, ["label", "name"], "a field");
          const name = target.isNamed
            ? nameInWords(String(ownField(field, target.by[0]!)))
            : target.whole;
          const rest = Object.entries(field)
            .filter(([key]) => !target.by.includes(key) && key !== "value")
            .flatMap(([key, entry]) => inWords(key, entry));
          if (rest.length > 0) besides.push(`${name}: ${rest.join(" ")}`);
          const isSecret = ["label", "name", "selector"].some((key) =>
            regExpTest(SECRET_FIELD, text(field, key) ?? ""),
          );
          return `${name}: ${valueInWords(isSecret, ownField(field, "value"))}`;
        })
        .join("\n");
      const submit = ownField(args, "submit");
      const button =
        typeof submit === "object" && submit !== null
          ? targetOf(submit as JsonObject, ["text", "name"], "something")
          : undefined;
      const sends =
        submit === undefined
          ? ""
          : button?.short === undefined
            ? " and send it"
            : ` and press ${button.short}`;
      return {
        shows:
          button === undefined || button.short !== undefined
            ? shows
            : `${shows}\nThen it presses ${button.whole}.`,
        card: {
          title: `fill in ${fields.length} field${fields.length === 1 ? "" : "s"} on ${at}${sends}`,
          about: "fields",
          ...technical(["fields"], besides),
        },
      };
    }
    case "browser_click": {
      const target = targetOf(args, ["text", "name"], "something");
      const isSaid = target.isNamed && target.short !== undefined;
      return {
        // The first line says where in short. Which page that is stands below it, by its title and its address.
        shows: [
          ...(isSaid && page !== undefined ? [] : [target.whole]),
          ...(page === undefined ? [] : [page.line]),
        ].join("\n"),
        card: {
          title: `click ${isSaid ? target.short : "something"} on ${at}`,
          about: isSaid && page !== undefined ? "page" : "what it clicks",
          ...(isSaid && page === undefined ? { isSaid: true as const } : {}),
          ...technical(target.by),
        },
      };
    }
    case "browser_press_key": {
      const key = String(ownField(args, "key") ?? "");
      // The name of a key has no blank in it; anything else is a text and stands in marks.
      const says = key === "" ? "a key" : regExpTest(/^\S{1,20}$/u, key) ? key : describeText(key);
      return {
        shows: page === undefined ? key : `${key}\n${page.line}`,
        card: {
          title: `press ${says} on ${at}`,
          about: page === undefined ? "key" : "key and page",
          ...technical(["key"]),
        },
      };
    }
    case "browser_select":
      return {
        shows: [
          valueInWords(false, ownField(args, "value") ?? ownField(args, "label") ?? ""),
          ...["selector", "ref"].flatMap((name) =>
            text(args, name) === undefined
              ? []
              : [`in the list ${valueInWords(false, text(args, name))}`],
          ),
        ].join("\n"),
        card: {
          title: `choose ${describeText(String(ownField(args, "value") ?? ownField(args, "label") ?? ""))} on ${at}`,
          about: "choice",
          ...technical([
            ownField(args, "value") === undefined ? "label" : "value",
            "selector",
            "ref",
          ]),
        },
      };
    case "browser_navigate":
    case "browser_open": {
      const url = text(args, "url");
      return url === undefined
        ? undefined
        : {
            shows: url,
            card: { title: "open a web page", about: "address", ...technical(["url"]) },
          };
    }
    default:
      return undefined;
  }
}
