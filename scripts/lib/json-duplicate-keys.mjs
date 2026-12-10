// The keys a JSON text names twice in one object, at any depth (PPOLL-RUNTIME-OPTS-b, lead ruling 331 (6)).
//
// `JSON.parse` keeps only the last of two equal keys in one object, so a config that a clean merge left with two
// `gateFileFields` blocks parses without an error and silently drops the first block's entries. This reads the raw
// text instead: a small recursive-descent reader that records every object's keys (after unescaping) and reports each
// one named again in the same object, with the JSON path of that object (`$`, `$.projects[2]`, ...). It throws a
// SyntaxError on text that is not JSON, at the offset where it stops.

/** Every `{ path, key }` a JSON `text` names more than once in one object, in the order the repeats appear. */
export function duplicateJsonKeys(text) {
  const duplicates = [];
  let at = 0;
  const fail = (what) => { throw new SyntaxError(`${what} at offset ${at}`); };
  const space = () => { while (at < text.length && " \t\n\r".includes(text[at])) at += 1; };
  const string = () => {
    if (text[at] !== "\"") fail("expected a string");
    const start = at;
    at += 1;
    while (at < text.length && text[at] !== "\"") at += text[at] === "\\" ? 2 : 1;
    if (at >= text.length) fail("unterminated string");
    at += 1;
    return JSON.parse(text.slice(start, at));
  };
  const literal = () => {
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(text.slice(at));
    if (match === null) fail("expected a value");
    at += match[0].length;
  };
  const value = (path) => {
    space();
    if (text[at] === "{") return object(path);
    if (text[at] === "[") return array(path);
    if (text[at] === "\"") return void string();
    return literal();
  };
  const object = (path) => {
    at += 1;
    const seen = new Set();
    space();
    if (text[at] === "}") { at += 1; return; }
    for (;;) {
      space();
      const key = string();
      if (seen.has(key)) duplicates.push({ path, key });
      seen.add(key);
      space();
      if (text[at] !== ":") fail("expected a colon");
      at += 1;
      value(`${path}.${key}`);
      space();
      if (text[at] === ",") { at += 1; continue; }
      if (text[at] === "}") { at += 1; return; }
      fail("expected a comma or a closing brace");
    }
  };
  const array = (path) => {
    at += 1;
    space();
    if (text[at] === "]") { at += 1; return; }
    for (let index = 0; ; index += 1) {
      value(`${path}[${index}]`);
      space();
      if (text[at] === ",") { at += 1; continue; }
      if (text[at] === "]") { at += 1; return; }
      fail("expected a comma or a closing bracket");
    }
  };
  value("$");
  space();
  if (at !== text.length) fail("unexpected text after the value");
  return duplicates;
}
