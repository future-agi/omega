export interface JunitIssue {
  readonly type?: string;
  readonly message?: string;
}

export interface JunitCaseRead {
  readonly name: string;
  readonly classname?: string;
  readonly failure?: JunitIssue;
  readonly error?: JunitIssue;
  readonly skipped?: JunitIssue;
  readonly systemOut?: string;
}

export interface JunitRead {
  readonly name: string;
  readonly tests: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly properties: Record<string, string>;
  readonly cases: JunitCaseRead[];
}

interface XmlElement {
  readonly name: string;
  readonly attributes: Map<string, string>;
  readonly children: XmlElement[];
  readonly text: string;
}

const invalidXmlChar = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const blank = /^[ \t\r\n]*$/u;
const declaration = /^\uFEFF?<\?xml[ \t\n]+version[ \t\n]*=[ \t\n]*(?:"1\.0"|'1\.0')(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\n]*\?>/u;
const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);

const invalid = (message: string) => {
  throw new Error(`Invalid JUnit XML: ${message}`);
};

function decode(text: string): string {
  return text.replace(/&(?:([^&;\s<]*);)?/gu, (reference: string, body?: string) => {
    if (body === undefined) return invalid("bare '&' or unterminated entity reference");
    const predefined = entities.get(body);
    if (predefined !== undefined) return predefined;
    if (!/^#(?:[0-9]+|x[0-9a-fA-F]+)$/u.test(body)) return invalid(`unknown or malformed entity ${reference}`);
    const hex = body.startsWith("#x");
    const point = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (point > 0x10FFFF) return invalid(`character reference out of range: ${reference}`);
    const char = String.fromCodePoint(point);
    if (invalidXmlChar.test(char)) return invalid(`XML 1.0 forbids character reference ${reference}`);
    return char;
  });
}

// Read the XML subset used by the report writer: elements, attributes, and character data.
function readXml(xml: string): XmlElement {
  if (invalidXmlChar.test(xml)) return invalid("XML 1.0 forbids a character in the document");
  const input = xml.replace(/\r\n?/gu, "\n");
  const header = declaration.exec(input);
  if (header === null) return invalid("expected an XML 1.0 declaration at the start");
  let offset = header[0].length;
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = offset;
    const value = pattern.exec(input)?.[0];
    if (value !== undefined) offset += value.length;
    return value;
  };
  const consume = (token: string): boolean => {
    if (!input.startsWith(token, offset)) return false;
    offset += token.length;
    return true;
  };
  const fail = (message: string) => invalid(`${message} at offset ${offset}`);
  const space = () => take(/[ \t\n]+/uy);
  const name = (): string => take(/[A-Za-z_:][A-Za-z0-9_.:-]*/uy) ?? fail("expected an element or attribute name");

  function element(depth: number): XmlElement {
    if (depth > 8) return fail("element nesting exceeds the report format");
    if (!consume("<")) return fail("expected an opening tag");
    const tag = name();
    const attributes = new Map<string, string>();
    const children: XmlElement[] = [];
    let text = "";
    for (;;) {
      const separator = space();
      if (consume("/>")) return { name: tag, attributes, children, text };
      if (consume(">")) break;
      if (separator === undefined) return fail(`expected whitespace before an attribute or the end of <${tag}>`);
      const key = name();
      if (attributes.has(key)) return fail(`duplicate attribute ${key} on <${tag}>`);
      space();
      if (!consume("=")) return fail(`expected '=' after attribute ${key}`);
      space();
      const value = take(/"[^"]*"|'[^']*'/uy) ?? fail(`expected a quoted value for attribute ${key}`);
      if (value.includes("<")) return fail(`raw '<' in attribute ${key}`);
      attributes.set(key, decode(value.slice(1, -1).replace(/[\t\n]/gu, " ")));
    }
    for (;;) {
      if (consume("</")) {
        const closing = name();
        if (closing !== tag) return fail(`expected </${tag}>, got </${closing}>`);
        space();
        if (!consume(">")) return fail(`expected '>' after </${tag}`);
        return { name: tag, attributes, children, text };
      }
      const data = take(/[^<]+/uy);
      if (data !== undefined) {
        if (data.includes("]]>")) return fail("raw ']]>' in character data");
        text += decode(data);
      } else if (offset < input.length) {
        children.push(element(depth + 1));
      } else {
        return fail(`missing </${tag}>`);
      }
    }
  }

  space();
  const root = element(0);
  space();
  if (offset !== input.length) return fail("unexpected content after the root element");
  return root;
}

function required(element: XmlElement, key: string): string {
  return element.attributes.get(key) ?? invalid(`missing ${key} attribute on <${element.name}>`);
}

function totals(element: XmlElement) {
  const count = (key: string): number => {
    const raw = required(element, key);
    const value = Number(raw);
    if (raw === "" || /[^0-9]/u.test(raw) || !Number.isSafeInteger(value)) return invalid(`invalid ${key} count on <${element.name}>`);
    return value;
  };
  return { tests: count("tests"), failures: count("failures"), errors: count("errors"), skipped: count("skipped") };
}

function readCase(element: XmlElement): JunitCaseRead {
  if (!blank.test(element.text)) return invalid("unexpected text in <testcase>");
  const name = required(element, "name");
  const classname = element.attributes.get("classname");
  const issue: Partial<Record<"failure" | "error" | "skipped", JunitIssue>> = {};
  let systemOut: string | undefined;
  for (const child of element.children) {
    if (child.children.length > 0) return invalid(`unexpected nested element in <${child.name}>`);
    if (child.name === "system-out") {
      if (systemOut !== undefined) return invalid("duplicate <system-out> in <testcase>");
      systemOut = child.text;
    } else if (child.name === "failure" || child.name === "error" || child.name === "skipped") {
      if (Object.keys(issue).length > 0) return invalid("multiple outcome elements in <testcase>");
      const type = child.attributes.get("type");
      const message = child.attributes.get("message");
      issue[child.name] = { ...(type === undefined ? {} : { type }), ...(message === undefined ? {} : { message }) };
    } else {
      return invalid(`unexpected <${child.name}> in <testcase>`);
    }
  }
  return { name, ...(classname === undefined ? {} : { classname }), ...issue, ...(systemOut === undefined ? {} : { systemOut }) };
}

export function parseJunitXml(xml: string): JunitRead {
  const root = readXml(xml);
  const [suite] = root.children;
  if (root.name !== "testsuites" || !blank.test(root.text) || root.children.length !== 1 || suite?.name !== "testsuite") {
    return invalid("expected one <testsuite> inside <testsuites>");
  }
  if (!blank.test(suite.text)) return invalid("unexpected text in <testsuite>");
  const rootTotals = totals(root);
  const suiteTotals = totals(suite);
  for (const key of ["tests", "failures", "errors", "skipped"] as const) {
    if (rootTotals[key] !== suiteTotals[key]) return invalid(`${key} count differs between <testsuites> and <testsuite>`);
  }
  const cases: JunitCaseRead[] = [];
  const properties = new Map<string, string>();
  let seenProperties = false;
  for (const child of suite.children) {
    if (child.name === "testcase") {
      cases.push(readCase(child));
    } else if (child.name === "properties" && !seenProperties && blank.test(child.text)) {
      seenProperties = true;
      for (const property of child.children) {
        if (property.name !== "property" || property.children.length > 0 || !blank.test(property.text)) {
          return invalid("expected empty <property> elements in <properties>");
        }
        const key = required(property, "name");
        if (properties.has(key)) return invalid(`duplicate property ${JSON.stringify(key)}`);
        properties.set(key, required(property, "value"));
      }
    } else {
      return invalid(`unexpected <${child.name}> in <testsuite>`);
    }
  }
  if (suiteTotals.tests !== cases.length || suiteTotals.failures !== cases.filter((entry) => entry.failure !== undefined).length
    || suiteTotals.errors !== cases.filter((entry) => entry.error !== undefined).length || suiteTotals.skipped !== cases.filter((entry) => entry.skipped !== undefined).length) {
    return invalid("<testsuite> totals do not match its testcases");
  }
  return { name: required(suite, "name"), ...suiteTotals, cases, properties: Object.fromEntries(properties) };
}
