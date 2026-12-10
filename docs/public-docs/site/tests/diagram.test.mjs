/**
 * Diagrams (diagram/mermaid.mjs and its helpers) and the diagram-ids gate
 * (scripts/docs/gates/diagram-ids.mjs): one fixture per supported construct, every refused
 * construct failing with its message, the layout's geometry, the theme contract, and the
 * build and gate failing end to end.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { STYLE, figure } from "../diagram/_common.mjs";
import { parseDiagram } from "../diagram/_diagram.mjs";
import { layoutFlowchart } from "../diagram/_flowchart-svg.mjs";
import { renderMermaid } from "../diagram/mermaid.mjs";
import { diagramFor } from "../diagram/index.mjs";
import { checkDiagram, gate } from "../../../../scripts/docs/gates/diagram-ids.mjs";
import { build, BUILD, FENCE, makeFixture, read, REAL_ROOT } from "./_fixture.mjs";

const SITE_CSS = path.join(REAL_ROOT, "docs/public-docs/site/assets/css");
const draw = (source, title = "A test diagram") => renderMermaid(source, { info: `mermaid title="${title}"` });
const svgBody = (html) => html.slice(html.indexOf("</style>") + 8);
const count = (html, pattern) => (html.match(pattern) ?? []).length;

test("mermaid fences are claimed by the diagram registry", () => {
  assert.equal(typeof diagramFor("mermaid")?.render, "function");
  assert.equal(diagramFor("js"), null);
});

// ---- one fixture per supported construct -------------------------------------------------

test("flowchart shapes: rectangle, rounded, decision, database, bare id", () => {
  const html = draw("flowchart TD\n  A[Rect] --> B(Round)\n  B --> C{Decide?}\n  C --> D[(Store)]\n  D --> E");
  assert.match(html, /^<figure class="diagram"><svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" class="omega-diagram" viewBox="0 0 \d+ \d+"/);
  assert.equal(count(html, /<rect class="dg-n" [^>]*rx="3"\/>/g), 2); // A and the bare E
  assert.equal(count(html, /<rect class="dg-n" [^>]*rx="1[0-9.]*"\/>/g), 1); // B, rounded
  assert.equal(count(html, /<polygon class="dg-n"/g), 1);
  assert.equal(count(html, /class="dg-n dg-lip"/g), 1);
  for (const text of ["Rect", "Round", "Decide?", "Store", ">E<"]) assert.ok(html.includes(text), text);
});

test("flowchart links: solid, dotted, thick, labels and chains", () => {
  const html = draw("flowchart LR\n  A --> B -.-> C ==> D\n  A -->|yes| D\n  B -.->|\"maybe (later)\"| D");
  assert.equal(count(html, /class="dg-e solid"/g), 2);
  assert.equal(count(html, /class="dg-e dotted"/g), 2);
  assert.equal(count(html, /class="dg-e thick"/g), 1);
  assert.equal(count(html, /class="dg-h"/g), 5, "one arrowhead per link");
  assert.equal(count(html, /<g class="dg-l">/g), 2);
  assert.match(html, />yes</);
  assert.match(html, />maybe \(later\)</);
});

test("flowchart direction: TD runs down, LR runs right", () => {
  const centre = (source, id) => {
    const { layout } = layoutFlowchart(parseDiagram(source, 'title="t"').graph);
    return layout.nodes.find((placed) => placed.node.id === id);
  };
  const down = "flowchart TD\n  A --> B";
  assert.ok(centre(down, "B").y > centre(down, "A").y);
  assert.equal(centre(down, "B").x, centre(down, "A").x);
  const right = "flowchart LR\n  A --> B";
  assert.ok(centre(right, "B").x > centre(right, "A").x);
  assert.equal(centre(right, "B").y, centre(right, "A").y);
});

test("flowchart subgraphs: one box per subgraph, holding exactly its nodes", () => {
  const source = [
    "flowchart TD",
    '  subgraph API["The API"]',
    "    A[Handler] --> B[Validator]",
    "  end",
    "  subgraph Store",
    "    C[(Rows)]",
    "  end",
    "  X[Client] --> A",
    "  B --> C",
    "  X --> Y[Outside]"
  ].join("\n");
  const html = draw(source);
  assert.equal(count(html, /<g class="dg-g">/g), 2);
  assert.match(html, />The API</);
  assert.match(html, />Store</);
  assertGeometry(source);
});

test("flowchart theme classes: classDef, class and :::", () => {
  const html = draw("flowchart TD\n  A:::accent --> B --> C --> D\n  class B muted\n  class C,D ok\n  classDef accent fill:#eaf0fd,stroke:#2f5bd0\n  E:::warn");
  assert.match(html, /<g class="dg-node accent">/);
  assert.match(html, /<g class="dg-node muted">/);
  assert.equal(count(html, /<g class="dg-node ok">/g), 2);
  assert.match(html, /<g class="dg-node warn">/);
  assert.ok(!svgBody(html).includes("#eaf0fd"), "classDef styles are ignored: the theme colours the class");
});

test("flowchart cycles and self-links lay out, and every link is drawn", () => {
  const source = [
    "flowchart TD",
    "  U[User] --> M(Model call)",
    "  M -->|tool calls| T{Approve?}",
    "  T -->|yes| X[Run tools]",
    "  T -->|no| D[Denied]",
    "  X --> R[(Results)]",
    "  R --> M",
    "  D --> M",
    "  M -->|final text| O[Answer]",
    "  O --> O"
  ].join("\n");
  const html = draw(source);
  assert.equal(count(html, /class="dg-e /g), 9);
  assert.equal(count(html, /class="dg-h"/g), 9);
  assertGeometry(source);
  // The links that close a cycle end at the bottom of Model call, pointing up.
  const { layout } = layoutFlowchart(parseDiagram(source, 'title="t"').graph);
  const model = layout.nodes.find((placed) => placed.node.id === "M");
  const upward = layout.routes.filter((route) => route.arrow.dy === -1);
  assert.equal(upward.length, 2);
  for (const route of upward) assert.ok(Math.abs(route.arrow.y - (model.y + model.node.height / 2)) < 0.5);
});

test("labels: `code` in monospace without backticks, <br/> breaks, long text wraps, HTML escaped", () => {
  const html = draw('flowchart TD\n  A["calls `runAgent` & waits"] --> B["one<br/>two"]\n  B --> C["a label long enough that it has to wrap onto more than one line in the node"]');
  assert.match(html, /calls <tspan class="dg-c">runAgent<\/tspan> &amp; waits/);
  assert.ok(!svgBody(html).includes("`"));
  assert.match(html, /<tspan x="[\d.]+" y="[\d.]+">one<\/tspan><tspan x="[\d.]+" y="[\d.]+">two<\/tspan>/);
  const wrapped = /<g class="dg-node"><rect[^>]*\/><text[^>]*>((?:<tspan[^>]*>[^<]*<\/tspan>)+)<\/text><\/g>$/.exec(html.replace(/<\/svg><\/figure>$/, ""));
  assert.ok(wrapped && count(wrapped[1], /<tspan /g) >= 2, "the long label wraps");
});

test("alt text: title= is the accessible name, accTitle is the fallback, accDescr the description", () => {
  const titled = renderMermaid("flowchart TD\n  A --> B", { info: `mermaid title='Say "hi" & go'` });
  assert.match(titled, /role="img" aria-label="Say &quot;hi&quot; &amp; go"/);
  assert.match(titled, /<title>Say &quot;hi&quot; &amp; go<\/title>/);
  const fallback = renderMermaid("flowchart TD\n  accTitle: From the source\n  accDescr: A to B\n  %% a comment\n  A --> B", { info: "mermaid" });
  assert.match(fallback, /aria-label="From the source"/);
  assert.match(fallback, /<desc>A to B<\/desc>/);
});

test("sequence diagrams: participants, the four arrows, self-messages and notes", () => {
  const html = draw(
    [
      "sequenceDiagram",
      "  participant App as Your app",
      "  participant R as `runAgent`",
      "  App->>R: run(input)",
      "  R-->>App: RunOutput",
      "  R->M: fire and forget",
      "  M-->R: plain dotted",
      "  R->>R: execute tool",
      "  Note over R,M: repeats",
      "  Note left of App: start",
      "  Note right of M: end",
      "  Note over App: one"
    ].join("\n")
  );
  assert.equal(count(html, /<g class="dg-node">/g), 3, "App, R and M (used without a declaration)");
  assert.match(html, />Your app</);
  assert.match(html, /<tspan class="dg-c">runAgent<\/tspan>/);
  assert.equal(count(html, /class="dg-e solid"/g), 3);
  assert.equal(count(html, /class="dg-e dotted"/g), 2);
  assert.equal(count(html, /class="dg-h"/g), 3, "->> and -->> have heads; -> and --> do not");
  assert.equal(count(html, /class="dg-note"/g), 4);
  assert.equal(count(html, /class="dg-life"/g), 3);
});

test("the same source draws the same bytes", () => {
  const source = "flowchart LR\n  subgraph S\n    A --> B\n  end\n  B --> C\n  C --> A";
  assert.equal(draw(source), draw(source));
});

// ---- refused constructs --------------------------------------------------------------------

const REFUSED = [
  ["flowchart TD\n  A --> B", /needs alt text/, "mermaid"],
  ["flowchart BT\n  A --> B", /direction "BT"/],
  ["flowchart TD\n  classDef accent fill:#eaf0fd", /needs at least one node/],
  ["sequenceDiagram", /needs at least one participant/],
  ["pie\n  \"a\" : 1", /diagram type pie is not supported/],
  ["classDiagram\n  A <|-- B", /diagram type classDiagram/],
  ["flowchart TD\n  A((x))", /circle shape/],
  ["flowchart TD\n  A([x])", /stadium shape/],
  ["flowchart TD\n  A[[x]]", /subroutine shape/],
  ["flowchart TD\n  A{{x}}", /hexagon shape/],
  ["flowchart TD\n  A>x]", /asymmetric shape/],
  ["flowchart TD\n  A[/x/]", /parallelogram/],
  ["flowchart TD\n  A --- B", /without an arrowhead/],
  ["flowchart TD\n  A <--> B", /two-way links/],
  ["flowchart TD\n  A --x B", /cross arrowhead/],
  ["flowchart TD\n  A --o B", /circle arrowhead/],
  ["flowchart TD\n  A ---> B", /the link ---> is not supported/],
  ["flowchart TD\n  A -- text --> B", /write A -->\|text\| B/],
  ["flowchart TD\n  A ~~~ B", /invisible links/],
  ["flowchart TD\n  A & B --> C", /& \(several nodes/],
  ["flowchart TD\n  subgraph S\n    subgraph T\n      A\n    end\n  end", /one level only/],
  ["flowchart TD\n  subgraph S\n    direction LR\n    A\n  end", /direction inside a subgraph/],
  ["flowchart TD\n  subgraph S\n    A\n  end\n  S --> B", /links to or from a subgraph/],
  ["flowchart TD\n  subgraph S\n  end", /subgraph S is empty/],
  ["flowchart TD\n  subgraph S\n    A", /subgraph S has no end/],
  ["flowchart TD\n  A\n  end", /end without a subgraph/],
  ["flowchart TD\n  subgraph S\n    A\n  end\n  subgraph T\n    A\n  end", /node A is in two subgraphs/],
  ["flowchart TD\n  classDef red fill:#f00", /class red is not a theme class/],
  ["flowchart TD\n  A\n  class A red", /class red is not a theme class/],
  ["flowchart TD\n  A:::red", /class red is not a theme class/],
  ["flowchart TD\n  A\n  class Z accent", /class names node Z/],
  ["flowchart TD\n  A\n  style A fill:#f00", /style: colour nodes with a theme class/],
  ["flowchart TD\n  A --> B\n  linkStyle 0 stroke:#f00", /linkStyle is not supported/],
  ["flowchart TD\n  A\n  click A href \"x\"", /click is not supported/],
  ["---\ntitle: x\n---\nflowchart TD\n  A", /front matter/],
  ["%%{init: {'theme': 'dark'}}%%\nflowchart TD\n  A", /init}%% directives/],
  ["flowchart TD\n  A[<b>bold</b>]", /HTML tag <b>/],
  ["flowchart TD\n  A[`open]", /unclosed `/],
  ["flowchart TD\n  A[One]\n  A[Two]", /defined twice/],
  ["flowchart TD\n  A[text (x)]", /put text with quotes or brackets in quotes/],
  ["flowchart TD\n  title Nope", /title statement is not supported/],
  ["flowchart TD\n  accDescr {\n  x\n  }", /multi-line accDescr/],
  ["sequenceDiagram\n  loop Every minute\n    A->>B: x\n  end", /loop is not supported/],
  ["sequenceDiagram\n  alt ok\n    A->>B: x\n  end", /alt is not supported/],
  ["sequenceDiagram\n  actor U\n  U->>B: x", /actor is not supported/],
  ["sequenceDiagram\n  autonumber\n  A->>B: x", /autonumber is not supported/],
  ["sequenceDiagram\n  A->>+B: x", /activation/],
  ["sequenceDiagram\n  activate A", /activate is not supported/],
  ["sequenceDiagram\n  A-xB: x", /this arrow is not supported/],
  ["sequenceDiagram\n  A-)B: x", /this arrow is not supported/],
  ["sequenceDiagram\n  A->>B: x\n  participant A", /declared after it is used/],
  ["sequenceDiagram\n  Note left of A,B: x", /names one participant/],
  ["sequenceDiagram\n  A says hi", /cannot read this line/]
];

test("every construct outside the subset fails with a message naming it", () => {
  for (const [source, message, info = 'mermaid title="t"'] of REFUSED) {
    assert.throws(() => renderMermaid(source, { info }), (error) => {
      assert.match(error.message, /^mermaid diagram /, source);
      assert.match(error.message, message, source);
      return true;
    });
  }
  assert.throws(() => renderMermaid("flowchart TD\n  A", { info: 'mermaid titel="typo"' }), /unknown fence attribute titel=/);
  // The message points at the fence line and quotes it.
  assert.throws(() => renderMermaid("flowchart TD\n  A --> B\n  B((c))", { info: 'mermaid title="Flow"' }), {
    message: /^mermaid diagram "Flow", line 3 of the fence: the circle shape B\(\(… {2}is not supported: use A\[text\], A\(text\), A\{text\}, A\[\(text\)\]\n {4}B\(\(c\)\)$/
  });
});

// ---- layout geometry ---------------------------------------------------------------------

/** No two nodes overlap, no node sits in a box it does not belong to, no two boxes overlap. */
function assertGeometry(source) {
  const graph = parseDiagram(source, 'title="t"').graph;
  const { layout } = layoutFlowchart(graph);
  const rect = (placed) => ({ id: placed.node.id, x: placed.x - placed.node.width / 2, y: placed.y - placed.node.height / 2, width: placed.node.width, height: placed.node.height });
  const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;
  const nodes = layout.nodes.map(rect);
  for (const [i, a] of nodes.entries()) for (const b of nodes.slice(i + 1)) assert.ok(!overlaps(a, b), `${a.id} overlaps ${b.id}`);
  for (const box of layout.boxes) {
    for (const node of nodes) {
      if (graph.nodes.get(node.id).cluster === box.id) assert.ok(inside(node, box), `${node.id} is outside its subgraph ${box.id}`);
      else assert.ok(!overlaps(node, box), `${node.id} overlaps subgraph ${box.id}`);
    }
  }
  for (const [i, a] of layout.boxes.entries()) for (const b of layout.boxes.slice(i + 1)) assert.ok(!overlaps(a, b), `subgraphs ${a.id} and ${b.id} overlap`);
  for (const node of nodes) assert.ok(node.x >= 0 && node.y >= 0 && node.x + node.width <= layout.width && node.y + node.height <= layout.height);
}

test("layout geometry holds on subgraph-heavy diagrams, both directions", () => {
  // The architecture diagram from the universal model-selection design note.
  const design = [
    'subgraph REG["1 · REGISTRY (pure data, no secrets, no I/O)"]',
    '  P["providers[]<br/>identity · auth methods · aliases"]',
    '  E["endpoints[]<br/>baseUrl · transport · ENDPOINT CONSTRAINTS"]',
    '  M["models[]<br/>limits · MODEL CAPABILITIES · price"]',
    "end",
    'subgraph CRED["2 · CREDENTIALS (secrets, never in the registry)"]',
    '  L["local store<br/>~/.omega/providers.json + secrets"]',
    '  S["server store<br/>AES-256-GCM · AAD-bound · sealed ledger"]',
    "end",
    'subgraph SEL["3 · SELECTION (user intent, portable, no secrets)"]',
    '  SR["ModelSelection / ModelPolicy<br/>per-conversation · per-agent · per-role"]',
    "end",
    'subgraph RES["4 · RESOLVER (the only place these three meet)"]',
    '  R1["resolve ref → endpoint + model"]',
    '  R2["meet capabilities → EffectiveCapabilities"]',
    '  R3["bind credential → live ModelProvider"]',
    '  R4["preflight request → proceed | degrade | reroute | refuse"]',
    "end",
    "P --> R1",
    "E --> R1",
    "M --> R1",
    "R1 --> R2 --> R3 --> R4",
    "SR --> R1",
    "L --> R3",
    "S --> R3",
    'R4 --> OUT["ModelProvider + CapabilityReceipt"]'
  ].join("\n  ");
  for (const direction of ["TD", "LR"]) {
    assertGeometry(`flowchart ${direction}\n  ${design}`);
    assertGeometry(
      `flowchart ${direction}\n  subgraph A\n    a1 --> a2 --> a3\n  end\n  subgraph B\n    b1 --> b2\n  end\n  x --> a1\n  x --> b1\n  a1 --> y --> a3\n  b2 --> a3\n  a3 --> x`
    );
  }
});

// ---- theme ---------------------------------------------------------------------------------

test("colours come only from the theme: classes in the SVG, tokens with light and dark values", () => {
  const html = draw("flowchart TD\n  A:::accent --> B:::muted -.-> C:::ok ==> D:::warn\n  subgraph G\n    E[(E)]\n  end\n  D -->|x| E");
  const sequence = draw("sequenceDiagram\n  A->>B: x\n  Note over A: n");
  for (const drawn of [html, sequence]) {
    const body = svgBody(drawn);
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, "no literal colour outside the stylesheet");
    assert.doesNotMatch(body, /\s(?:fill|stroke|color)="/, "no presentation colour attributes");
  }

  const css = readdirSync(SITE_CSS).filter((name) => name.endsWith(".css")).map((name) => readFileSync(path.join(SITE_CSS, name), "utf8")).join("\n");
  const darkMedia = /@media \(prefers-color-scheme: ?dark\)\{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? "";
  const darkTheme = /:root\[data-theme="dark"\]\{([^}]*)\}/.exec(css)?.[1] ?? "";
  const colourTokens = [...STYLE.matchAll(/(?:fill|stroke|color):var\((--[\w-]+)/g)].map((match) => match[1]);
  const siteTokens = [...new Set(colourTokens)].filter((token) => !token.startsWith("--dg-"));
  assert.ok(siteTokens.length >= 6);
  for (const token of siteTokens) {
    assert.match(darkMedia, new RegExp(`${token}:`), `${token} has a prefers-color-scheme dark value in assets/css`);
    assert.match(darkTheme, new RegExp(`${token}:`), `${token} has a data-theme=dark value in assets/css`);
  }
  // The colours the site has no token for are set here, for light and for both dark selectors.
  const light = /\.omega-diagram\{[^}]*\}/.exec(STYLE)[0];
  const media = /@media \(prefers-color-scheme: dark\)\{:root:not\(\[data-theme="light"\]\) \.omega-diagram\{([^}]*)\}\}/.exec(STYLE)[1];
  const forced = /:root\[data-theme="dark"\] \.omega-diagram\{([^}]*)\}/.exec(STYLE)[1];
  const own = [...new Set([...STYLE.matchAll(/var\((--dg-[\w-]+)/g)].map((match) => match[1]))];
  assert.deepEqual(own.sort(), ["--dg-ok", "--dg-ok-soft", "--dg-warn", "--dg-warn-soft"]);
  for (const token of own) {
    const value = (block) => new RegExp(`${token}:([^;}]+)`).exec(block)?.[1];
    assert.ok(value(light), `${token} light`);
    assert.equal(value(media), value(forced), `${token}: one dark value for both selectors`);
    assert.notEqual(value(media), value(light), `${token}: dark differs from light`);
  }
});

// ---- end to end: the build and the gate --------------------------------------------------

test("a page's mermaid fence builds to an inline SVG figure", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": ["# Agents", "", `${FENCE}mermaid title="The agent loop"`, "flowchart LR", "  A[Ask] --> B[Answer]", FENCE, "", "After."].join("\n")
  });
  const result = await build(fixture);
  assert.equal(result.ok, true);
  const html = await read(fixture, "guides/agents");
  assert.match(html, /<figure class="diagram"><svg [^>]*role="img" aria-label="The agent loop"/);
  assert.doesNotMatch(html, /language-mermaid/);
  assert.match(html, /<\/figure>\n<p>After\.<\/p>/);
});

test("an unsupported construct fails the build through the CLI, naming the construct", async (t) => {
  const fixture = await makeFixture(t, {
    "docs/public-docs/guides/agents.md": ["# Agents", "", `${FENCE}mermaid title="Broken"`, "flowchart TD", "  A((circle)) --> B", FENCE].join("\n")
  });
  const cli = spawnSync(process.execPath, [BUILD, "--repo-root", fixture.root, "--out", fixture.out], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /docs site build failed: mermaid diagram "Broken", line 2 of the fence: the circle shape A\(\(… {2}is not supported/);
  assert.equal(existsSync(path.join(fixture.out, "index.html")), false);
});

test("diagram-ids: a backticked identifier must be an export; a broken fence is reported at its line", () => {
  const values = new Set(["runAgent", "createOmega"]);
  const known = (name) => values.has(name) || name === "RunOutput";
  const clean = 'flowchart TD\n  A["`runAgent()`"] -->|returns `RunOutput`| B[`app.run` and `omega run`]';
  assert.deepEqual(checkDiagram(clean, 'mermaid title="t"', known), []);
  const unknown = "flowchart TD\n  A[`runAgent`] --> B[`maxTurns`]\n  subgraph S[\"`notAnExport`\"]\n    C\n  end";
  assert.deepEqual(
    checkDiagram(unknown, 'mermaid title="t"', known).map(({ line, code, key }) => ({ line, code, key })),
    [
      { line: 2, code: "diagram-unknown-id", key: "maxTurns" },
      { line: 3, code: "diagram-unknown-id", key: "notAnExport" }
    ]
  );
  assert.deepEqual(checkDiagram("sequenceDiagram\n  participant R as `ghost`\n  R->>R: `createOmega`\n  Note over R: `nope()`", 'mermaid title="t"', known).map((problem) => problem.key), ["ghost", "nope"]);
  assert.deepEqual(checkDiagram("flowchart TD\n  A((x))", 'mermaid title="t"', known).map(({ line, code }) => ({ line, code })), [
    { line: 2, code: "diagram-unsupported" }
  ]);
  assert.equal(gate.name, "diagram-ids");
});

test("diagram-ids runs through check-public-docs: a known positive fails, a clean page passes", async (t) => {
  const exportsList = JSON.stringify({ sdk: [{ name: "runAgent" }], core: [{ importPath: "@omega/core", values: ["createOmega"] }] });
  const page = (label) => ["# Agents", "", `${FENCE}mermaid title="Loop"`, "flowchart TD", `  A[${label}] --> B[\`createOmega\`]`, FENCE, ""].join("\n");
  const run = async (label) => {
    const fixture = await makeFixture(t, {
      "docs/public-docs/guides/agents.md": page(label),
      "scripts/docs/sdk-reference.exports.json": exportsList,
      "packages/x/src/types.ts": "export interface RunOutput {\n  text: string;\n}\n" });
    const args = [path.join(REAL_ROOT, "scripts/check-public-docs.mjs"), "--root", fixture.root, "--only", "diagram-ids"];
    return spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  };
  const bad = await run("`notAnExport`");
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /docs\/public-docs\/guides\/agents\.md[\s\S]*L5\s+diagram-ids\/diagram-unknown-id\s+`notAnExport`/);
  const good = await run("`runAgent` gives `RunOutput`");
  assert.equal(good.status, 0, good.stdout + good.stderr);
});

test("a diagram wider than a phone column scrolls inside its figure; the page never scrolls sideways", () => {
  // Checked in headless Chromium at 390 px (2026-09-25): a 2,115 px diagram keeps the document
  // 390 px wide, and its figure is 358 px with overflow-x:auto. These are the two rules that do it.
  const html = figure({ width: 2115, height: 300, title: "Wide", description: "", body: "" });
  assert.match(html, /^<figure class="diagram"><svg [^>]*style="max-width:100%;height:auto;min-width:1269px"/, "it shrinks to 60%, no further");
  assert.match(STYLE, /figure\.diagram\{[^}]*overflow-x:auto/, "past that, the figure scrolls, not the page");
});
