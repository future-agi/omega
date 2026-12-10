/**
 * @module diagram/mermaid
 *
 * ```mermaid fences drawn as inline SVG at build time, with no dependency and no client
 * script. GitHub draws the same fence with mermaid itself, so a page reads the same in
 * both places. The site draws a documented subset, and any construct outside it fails
 * the build with the line and a suggestion, rather than drawing something wrong.
 *
 * Every diagram needs alt text, from the fence info string or an accTitle line:
 *
 *   ```mermaid title="The agent loop"
 *   flowchart TD
 *     ...
 *   ```
 *
 * It becomes the SVG's accessible name (`role="img"`, `aria-label`, `<title>`), and an
 * `accDescr: …` line becomes its `<desc>`. `%%` comment lines are ignored.
 *
 * FLOWCHART (`flowchart TD`, `flowchart TB` or `flowchart LR`; `graph` is accepted too)
 *
 *   Nodes      A[text]  rectangle        A(text)    rounded
 *              A{text}  decision         A[(text)]  database
 *              A        rectangle labelled with its id
 *              Put text with brackets or quotes in quotes: A["run(input)"].
 *              Ids are letters, digits and _. A node may be defined once and then
 *              referred to by id; redefining it with other text fails.
 *   Links      A --> B  solid     A -.-> B  dotted     A ==> B  thick
 *              A -->|label| B  labels any of the three. Chains: A --> B --> C.
 *              A --> A draws a loop. Cycles are fine: the link that closes one
 *              is laid out against the flow and still points the way it was written.
 *   Subgraphs  subgraph ID["Title"] … end   (or subgraph ID[Title], or subgraph Title)
 *              One level only. A node belongs to the subgraph it is used inside
 *              (using it inside two fails). Link the nodes, not the subgraph.
 *   Classes    Four theme classes, coloured by the site theme in light and dark:
 *              accent (emphasis), muted (optional or external), ok (success), warn
 *              (failure or refusal). Apply with A:::accent or class A,B accent.
 *              classDef accent fill:#… is accepted for GitHub's rendering, and its
 *              styles are ignored here; classDef of any other name fails.
 *   Labels     Plain text; `code` is set in monospace (backticks are not drawn); <br/>
 *              breaks a line. Long lines wrap. No other HTML.
 *   Refused    other shapes ((circle)), ([stadium]), [[subroutine]], {{hexagon}},
 *              >asymmetric], [/slanted/]; links ---, <-->, --x, --o, --->, ~~~,
 *              A -- text --> B; A & B; nested subgraphs; direction in a subgraph;
 *              links to a subgraph; style, linkStyle, click; front matter; %%{init}%%.
 *
 * SEQUENCE DIAGRAM (`sequenceDiagram`)
 *
 *   participant A            participant A as Label (declare before first use)
 *   A->>B: text   solid, arrowhead         A-->>B: text   dotted, arrowhead
 *   A->B: text    solid, no arrowhead      A-->B: text    dotted, no arrowhead
 *   A->>A: text   a message to itself
 *   Note over A: text   Note over A,B: text   Note left of A: text   Note right of A: text
 *   Participants used without a declaration get a column in order of first use.
 *   Refused: actor, loop, alt/else, opt, par, critical, break, rect, autonumber,
 *   activate/deactivate and +/- activations, -x and -) arrows, box, create, destroy.
 *
 * Output: `<figure class="diagram">` holding the SVG. Colours are classes resolved by the
 * diagram's own stylesheet against the site's theme tokens (see _common.mjs), so the same
 * markup is right in the light and the dark theme. The helpers: _diagram.mjs (parse and
 * draw one fence, shared with scripts/docs/gates/diagram-ids.mjs), _flowchart-parse.mjs,
 * _flowchart-layout.mjs and _flowchart-place.mjs (the layered layout),
 * _flowchart-svg.mjs, _sequence.mjs, _text.mjs (labels) and _common.mjs.
 */

import { DiagramError } from "./_common.mjs";
import { drawDiagram, infoTitle, parseDiagram } from "./_diagram.mjs";

/**
 * Render one fence. A DiagramError becomes a build failure whose message names the
 * diagram, the line in the fence and the construct.
 */
export function renderMermaid(source, { info = "" } = {}) {
  try {
    return drawDiagram(parseDiagram(source, info));
  } catch (error) {
    if (!(error instanceof DiagramError)) throw error;
    throw new Error(describeFailure(error, source, info), { cause: error });
  }
}

/** The build-failure message for a DiagramError. */
export function describeFailure(error, source, info = "") {
  let title = null;
  try {
    title = infoTitle(info);
  } catch {
    // the info string is what failed; the message says so
  }
  const first = String(source).split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  const name = title ? `"${title}"` : `starting "${first}"`;
  const where = error.line > 0 ? `, line ${error.line} of the fence` : "";
  const text = error.text ? `\n    ${error.text}` : "";
  return `mermaid diagram ${name}${where}: ${error.message}${text}`;
}

export const diagram = {
  fences: ["mermaid"],
  render(source, context) {
    return renderMermaid(source, context);
  }
};
