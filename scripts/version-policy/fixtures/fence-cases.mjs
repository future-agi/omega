// B5 repair 4 corpus. Historical inputs below preserve repairs 1-3 and review counterexamples.
// Source: 5f16c119e3c7229869da86d8fc2349306ded375f, release-{changelog-notes,list-fences}.test.mjs.
export const sources = ["Unreleased", "[Unreleased]"];
export function document(entries, heading = "Unreleased", topic = "Configuration") {
  return ["# Changelog", "", `## ${heading}`, "", "### Breaking", "", `#### ${topic}`, "",
    ...entries.map((entry) => `- ${entry}`), "", "### Added", "", "- Unrelated addition.", "",
    "## Released", "", "### Breaking", "", "- Already released.", ""].join("\n");
}
// Link-mask counterexample (repair 4b), plus its backtick twin. Shared by rendered-note
// assertions and the differential; the original 44 historical inputs below remain untouched.
export const linkMaskCases = ["```", "~~~"].map((marker) => {
  const body = `Change A.\n\n  ${marker}text\n  ${marker}not-a-close\n  [literal](./example.md)\n  ${marker}\n  [guide](./guide.md)`;
  return { id: `review-sol-4b/link-mask/${marker}`, marker, body, text: document([body]) };
});
const unlistedHeading = "## Unreleased\n### Breaking\n- A.\n# Interlude\n  continuation\n- B.\n### Added\n- C.\n";
export const unlistedHeadingCases = [
  { id: "review-sol-4b/unlisted-h1", text: unlistedHeading },
  { id: "review-sol-4b/unlisted-h1-irrelevant-tilde", text: `~~~text\nliteral\n~~~\n${unlistedHeading}` }
];
export const latest = [
  { id: "review-sol-3/tab-opener", body: "Change A.\n\n\t```text\n\texample\n  ```" },
  { id: "review-sol-3/lazy-continuation", body: "Change A.\nContinuation of the same list paragraph.\n\n    ```text\n    example\n  ```" }
];
export function* historicalCases(rootText) {
  const add = (id, text, shipped = null) => ({ id, text, shipped });
  // Repair 1: grouped paragraphs/links, changed continuations and occurrence-consuming maintenance.
  const first = "Use the updated memory configuration.";
  const covered = `${first}\n  Keep the documented defaults.`;
  const pending = `${first}\n  - Review [the upgrade guide](docs/upgrade.md).\n  - Keep the transaction boundary.`;
  const changeDoc = (entries) => `# Changelog\n\n## Unreleased\n\n### Breaking\n\n#### Realtime\n\n${entries.map((e) => `- ${e}`).join("\n")}\n`;
  yield add("repair1/grouped", changeDoc([covered]) + `\n#### Memory\n\n- ${pending}\n`);
  const shipped = `${first}\n  - Keep the original transaction boundary.`;
  const changed = `${first}\n  - Use the updated transaction boundary.`;
  yield add("repair1/maintenance", changeDoc([changed, shipped, shipped]), changeDoc([shipped]));
  const realLines = rootText.split("\n");
  const pgStart = realLines.findIndex((l) => l.startsWith("- `PgVectorMemoryStore` in `ann` mode"));
  if (pgStart < 0) throw new Error("historical real pgvector fixture missing");
  const pgEnd = realLines.findIndex((l, i) => i > pgStart && /^(?:- |#{2,4} )/.test(l));
  const pg = realLines.slice(pgStart, pgEnd < 0 ? undefined : pgEnd).join("\n").trimEnd().slice(2);
  yield add("original/pgvector", changeDoc([pg]));
  yield add("original/pgvector-maintenance", changeDoc([`${pg}\n  - Review the updated configuration before upgrading.`]), changeDoc([pg]));
  const realtime = ["stops there, before it serves", "Missing media source", "calls `stop()` on the binding", "media sources: none required"]
    .map((s) => { const rows = realLines.filter((l) => l.startsWith("- ") && l.includes(s)); if (rows.length !== 1) throw new Error(s); return rows[0].slice(2); });
  yield add("original/realtime", changeDoc(realtime));
  yield add("original/realtime-pgvector", changeDoc([...realtime, pg]));
  yield add("original/simple-maintenance", changeDoc(["The old option is removed."]), changeDoc(["The old option is removed."]));
  const body = ["Use the updated configuration.", "  Continued on the next line.", "", "  Keep this follow-up paragraph and its example:", "",
    "  ````text", "## Example heading, not a release", "### Example heading, not a label", "- An example, not another entry", "  ```", "  ````"].join("\n");
  yield add("repair2/original-fenced", changeDoc([body]) + "\n#### Another topic\n\n- A second entry.\n\n### Added\n\n- Not a breaking entry.\n\n## Released\n\n### Breaking\n\n- Already released.\n");
  for (const fence of ["````", "~~~~"]) for (const heading of ["## Example heading, not a release", "### Example heading, not a label"]) {
    const old = [first, "", `  ${fence}text`, heading, `  ${fence.slice(0, 3)}`, "#### Example topic, not a group",
      "- An example, not another entry", "  Keep the original transaction boundary.", `  ${fence}`, "", "Keep this continuation after the example."].join("\n");
    const updated = old.replace("Keep the original transaction boundary.", "Use the updated transaction boundary.");
    const doc = (entries) => changeDoc(entries).replace("## Unreleased", "## [Unreleased]");
    yield add(`repair2/${fence}/${heading}`, doc([updated, old, old]), doc([old]));
  }
  for (const fence of ["```", "~~~"]) {
    const old = ["Change A.", "", `    ${fence}text`, "    example", `  ${fence}`].join("\n");
    for (const heading of sources) yield add(`repair3/mixed/${heading}/${fence}`, document([old, "Change B."], heading), document([old], heading));
    const longer = `${fence}${fence[0]}`, other = fence[0] === "`" ? "~~~~" : "````";
    const mixed = ["Use the updated configuration.", "", `    ${longer}text`, "## Example heading, not a release", "### Example heading, not a label",
      "- Example bullet, not an entry", `  ${fence}`, `  ${other}`, `  ${longer}not-a-close`, "#### Example topic, not a group",
      "- Another example bullet", `  ${longer}`, "", "Keep this continuation after the example."].join("\n");
    yield add(`repair3/marker-controls/${fence}`, document([mixed, "Change B."]));
    const nested = ["Keep both examples.", "", "  - Nested item.", "", `      ${fence}text`, "      nested example", `    ${fence}`, "",
      "  Back in the parent item.", "", `    ${fence}text`, "    parent example", `  ${fence}`].join("\n");
    yield add(`repair3/nested/${fence}`, document([nested, "Change B."]));
    // All SIX amended assertions: original inputs, explicit EXPECTED indentation divergences.
    const text = document(["Change B."]);
    yield add(`amendment/133/${fence}`, `    ${fence}text\n    example\n\n${text}`);
    const literal = ["Keep the literal code.", "", `      ${fence}text`, "      example"].join("\n");
    yield add(`amendment/135/${fence}`, document([literal, "Change B."]));
    yield add(`amendment/137/${fence}`, `- Earlier list.\n\n# Outside that list\n\n    ${fence}text\n    example\n\n${text}`);
    for (const indent of [0, 1, 2, 3]) {
      const example = ["Keep the existing example.", "", `${" ".repeat(indent)}${fence}text`, "## Example heading, not a release", "### Example heading, not a label", "- Example bullet", fence].join("\n");
      yield add(`repair3/historical-indent/${fence}/${indent}`, document([example, "Change B."]));
    }
    for (const thematic of ["* * *", "- - -"]) yield add(`review-astra-edge-3/${fence}/${thematic}`,
      `# Changelog\n\n${thematic}\n\n    ${fence}text\n    This is a literal indented-code sample.\n\n## Unreleased\n\n### Breaking\n- Actual API break.\n\n### Added\n- Unrelated addition.\n`);
  }
  for (const heading of sources) {
    const old = document(["Require explicit scope."], heading, "Socket");
    yield add(`repair3/duplicate-topic/${heading}`, old.replace("\n\n### Added", "\n\n#### Memory\n\n- Require explicit scope.\n\n### Added"), old);
    for (const row of latest) yield add(`${row.id}/${heading}`, document([row.body, "Change B."], heading), document([row.body], heading));
  }
}

// Full Cartesian fence dimensions; stream rows rather than retaining the corpus in memory.
export function* generatedCases() {
  const indents = ["", " ", "  ", "   ", "    ", "        ", "\t", "\t\t"];
  for (const [oi, openIndent] of indents.entries()) for (const [ci, closeIndent] of indents.entries())
  for (const context of ["top", "list", "lazy", "blank"]) for (const char of ["`", "~"])
  for (const length of [3, 4, 5]) for (const closeLength of [3, 4, 5]) for (const info of ["", "text"])
  for (const suffix of ["", " \t", "not-a-close", null]) {
    const id = `generated/o${oi}-c${ci}/${context}/${char}/${length}-${closeLength}/${info || "bare"}/${suffix === null ? "unclosed" : suffix === "" ? "bare" : suffix.trim() || "space"}`;
    const opener = `${openIndent}${char.repeat(length)}${info}`;
    const closer = suffix === null ? [] : [`${closeIndent}${char.repeat(closeLength)}${suffix}`];
    const example = [opener, "#### Example topic", "- Example bullet", ...closer];
    const lead = context === "top" ? [] : ["- Change A.", ...(context === "lazy" ? ["Continuation of the same list paragraph."] : []), ...(context === "blank" ? [""] : [])];
    const text = ["# Changelog", "", "## Unreleased", "", "### Breaking", "#### Socket", ...lead, ...example,
      "- Change B.", "", "#### Memory", "- Change B.", "", "### Added", "- Unrelated addition.", "", "## Released", "### Breaking", "- Already released.", ""].join("\n");
    yield { id, text, shipped: text.replace("#### Memory\n- Change B.\n", "") };
  }
  for (const text of ["", "## Unreleased\n### Breaking\n### Added\n", "## Unreleased\n### Added\n- Added only.\n", "## Released\n### Breaking\n- Old only.\n"]) {
    yield { id: `empty/${JSON.stringify(text)}`, text, shipped: text };
  }
}
