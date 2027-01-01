/**
 * Every part with all its states, in the words of one small shop. The tests draw them in every window and every way that a terminal shows
 * colours, and the pages for the people who build with them are drawn from here, too: so what stands on such a page is what the program draws.
 */
import { Text } from "ink";
import type { ReactElement } from "react";
import {
  drawNews,
  drawOwnMessage,
} from "../../scroll-rows.js";
import { marginOf, sizesOf } from "../../page.js";
import { highlightLines } from "../../syntax-highlight.js";
import type { TuiTheme } from "../../theme.js";
import { codePieces } from "./AnswerParts.js";
import {
  AskCard,
  breakCode,
  FieldRow,
  hangOf,
  KeyCard,
  keysOf,
  justDone,
  ListCard,
  LiveRow,
  Notice,
  NowCard,
  OmegaPart,
  PageCard,
  RaisedRow,
  Row,
  Said,
  StepRow,
  Surface,
  TableRow,
  usePlace,
  WaysCard,
  WaysClosed,
  WriteBox,
  YouBlock,
  type ListItem,
} from "./index.js";

export interface State {
  readonly says: string;
  readonly node: ReactElement;
  /** Rows that were painted as text: they are no component. */
  readonly painted?: string;
}
type States = (theme: TuiTheme, columns: number, rows: number) => readonly State[];

const command = (name: string, words: string, right?: string): ListItem => ({
  name: [{ text: name, tone: "omega" }],
  words,
  ...(right === undefined ? {} : { right }),
});
const COMMANDS: readonly ListItem[] = [
  {
    ...command("/model", "Choose the AI model", "Opus 5.6"),
    about: "Opens the list of models, with what each one costs.",
  },
  command("/diff", "See what changed"),
  command("/cost", "What this chat has cost so far", "$0.41"),
  command("/login", "Connect a model by sign-in or key", "Anthropic"),
  command("/new", "Start a fresh chat"),
  command("/resume", "Go back to an earlier chat", "or Ctrl+X"),
  command("/help", "See what you can do here", "or ?"),
  command("/undo", "Undo the last changes"),
  command("/add", "Share a file or folder with the chat", "or @"),
  command("/mode", "Choose what Omega may do without asking", "asks first"),
  command("/motion", "Animations on, fewer or off", "on"),
];
const setting = (group: string, name: string, value: string, about?: string): ListItem => ({
  group,
  name,
  value,
  ...(about === undefined ? {} : { about }),
});
const SETTINGS: readonly ListItem[] = [
  setting("Answers", "Model", "Opus 5.6"),
  setting("Answers", "Effort", "high"),
  setting("Screen", "Message box", "stays at the bottom"),
  setting(
    "Screen",
    "Show a hint now and then",
    "on",
    "One hint under an answer, when it helps. Never while Omega works.",
  ),
  setting("At the end", "Call you when Omega is done", "on"),
];
const PRIVACY: readonly ListItem[] = [
  {
    group: "Goes out",
    name: "Your messages",
    words: "to Anthropic, who make Opus 5.6, with what Omega reads to answer",
    right: "always",
    isStill: true,
  },
  {
    group: "Goes out",
    name: "Usage and crash reports",
    words: "what was used and what broke, never your messages, paths or keys",
    right: "on",
    about: "Never your messages, paths or keys.",
  },
  { group: "Stays here", name: "Your chats", words: "until you delete them" },
];
const chat = (name: string, value?: string): ListItem => ({
  group: "This chat",
  name,
  ...(value === undefined ? {} : { value }),
});
const NOW: readonly ListItem[] = [
  {
    group: "Needs you",
    state: "Needs you",
    name: "Which country first?",
    value: "agent tax",
    right: "1m ago",
    about: "Enter: answer it. Until then the agent waits, everything else goes on.",
  },
  {
    group: "Now",
    state: "Running",
    name: "node server.mjs",
    value: "GET /cart/12 200 in 5 ms",
    right: "34m",
  },
  {
    group: "Now",
    state: "Running",
    name: "npm run build",
    value: "last: transforming src/pages/products.js, 12m ago. May be stuck",
    right: "14m",
  },
  {
    group: "Now",
    state: "Scheduled",
    name: "run the tests",
    value: "every hour",
    right: "at 14:36",
  },
  {
    group: "Now",
    state: "Failed",
    name: "npm start",
    value: "after 13s: port 5870 is in use",
    right: "17m ago",
  },
  {
    group: "Last job",
    name: "See what changed",
    value: "2 files",
    about: "Every change, file by file.",
  },
  { group: "Last job", name: "Undo the changes" },
  chat("All steps in this chat", "41 steps"),
  chat("Files in this chat", "3 files"),
  chat("Model", "Opus 5.6"),
  chat("Effort", "high"),
  chat("Context", "88% left"),
  chat("Search your messages"),
];

const lists: States = (theme, columns, rows) => {
  const at = { theme, columns, rows };
  const most = rows - 8;
  const tabs = ["All", "Chat", "Code", "Agents", "Settings"].map((label) => ({
    label,
    isChosen: label === "All",
  }));
  const enter = keysOf({ hasGroups: true });
  return [
    {
      says: "groups in the head, more things than rows",
      node: (
        <ListCard
          {...at}
          title="Commands"
          tabs={tabs}
          items={COMMANDS}
          marked={0}
          room={Math.min(most, 15)}
          names={16}
          keys={enter}
        />
      ),
    },
    {
      says: "letters are searched",
      node: (
        <ListCard
          {...at}
          title="Commands"
          note="3 of 178"
          items={COMMANDS.filter(({ name }) => JSON.stringify(name).includes("mo"))}
          marked={0}
          names={16}
          find="/mo"
          keys={keysOf()}
        />
      ),
    },
    {
      says: "nothing found",
      node: (
        <ListCard
          {...at}
          title="Commands"
          says={["Nothing found for “zebra”. Try fewer letters."]}
          items={[]}
          marked={undefined}
          keys={["Down: open one", "Esc clears the search"]}
        />
      ),
    },
    {
      says: "groups at the left, how each stands, one was just changed",
      node: (
        <ListCard
          {...at}
          title="Settings"
          items={SETTINGS}
          marked={3}
          done="Saved."
          keys={keysOf({ enter: ": on or off", isSearched: true })}
        />
      ),
    },
    {
      says: "something that is only read, and long words",
      node: (
        <ListCard
          {...at}
          title="What goes out, what stays here"
          items={PRIVACY}
          marked={1}
          keys={keysOf({ enter: ": on or off" })}
        />
      ),
    },
    {
      says: "the keys are elsewhere: nothing is marked",
      node: (
        <ListCard
          {...at}
          title="Last chats"
          items={[
            { name: "explain this project", right: "yesterday" },
            { name: "why is the checkout so slow?", right: "14 Dec" },
          ]}
          marked={undefined}
          keys={["Down: open one of them"]}
        />
      ),
    },
  ];
};

const now: States = (theme, columns, rows) => [
  {
    says: "what asks you stands first",
    node: (
      <NowCard theme={theme} columns={columns} rows={rows} items={NOW} marked={0} room={rows - 6} />
    ),
  },
  {
    says: "further down, while Omega works",
    node: (
      <NowCard
        theme={theme}
        columns={columns}
        rows={rows}
        items={NOW}
        marked={9}
        room={Math.min(rows - 6, 16)}
        isWorking
      />
    ),
  },
];

const pages: States = (theme, columns, rows) => {
  const at = { theme, columns, rows };
  const lines = [
    "14:03:11  GET /products 200 in 1,204 ms",
    "14:03:12  GET /cart 200 in 288 ms",
    "14:04:40  GET / 200 in 3 ms",
    "14:05:02  POST /cart/12 201 in 9 ms",
    "14:05:58  GET /cart/12 200 in 5 ms",
  ];
  return [
    {
      says: "one thing that runs, and what one can do with it",
      node: (
        <PageCard
          {...at}
          room={rows - 6}
          state={{ text: "Running" }}
          title="node server.mjs"
          how="for 35m"
          facts={[
            { name: "Started", value: ["by Omega, in ", { text: "shop", tone: "omega" }] },
            { name: "Command", value: "PORT=5870 node server.mjs --watch-path=src" },
            { name: "Output", lines },
          ]}
          ways={[
            { name: "Open http://localhost:5870", more: "in your browser" },
            { name: "Watch it", more: "all it prints, 214 lines so far" },
            { name: "Stop it" },
          ]}
          marked={0}
        />
      ),
    },
    {
      says: "a small window: of what it printed the newest lines stay",
      node: (
        <PageCard
          {...at}
          room={12}
          state={{ text: "Running" }}
          title="node server.mjs"
          how="for 35m"
          facts={[{ name: "Output", lines }]}
          ways={[{ name: "Watch it" }, { name: "Stop it" }]}
          marked={0}
        />
      ),
    },
    {
      says: "the answer of a command that only prints",
      node: (
        <PageCard
          {...at}
          title="This chat"
          facts={[
            { name: "Folder", value: "shop, branch main" },
            { name: "Model", value: "Opus 5.6, effort high" },
            {
              name: "What Omega may do",
              value:
                "asks first, before changing files and before most commands that change or send something",
            },
          ]}
        />
      ),
    },
    {
      says: "sentences first, then the ways on",
      node: (
        <PageCard
          {...at}
          title="Does everything work?"
          says={[
            "Nothing is broken on this computer, and Opus 5.6 has answered in this chat.",
            "One thing is missing: Omega cannot look at web pages yet.",
          ]}
          ways={[
            { name: "Let Omega install the browser", more: "asks you first" },
            { name: "Try your key again", more: "asks Anthropic, costs nothing" },
          ]}
          marked={0}
        />
      ),
    },
  ];
};

const questions: States = (theme, columns, rows) => {
  const at = { theme, columns, rows };
  const why = ["This installs packages, and what they bring can run on this computer."];
  const may = keysOf({ enter: "answers", esc: "denies", isPermission: true });
  const instead = "Or write what it should do instead.";
  const title = "Omega wants to run npm install better-sqlite3 in shop";
  return [
    {
      says: "it has just come: no key counts yet, nothing is marked",
      node: (
        <AskCard
          {...at}
          title={title}
          why={why}
          answers={["Yes", "No"]}
          marked={1}
          isReady={false}
          instead={instead}
          keys={may}
        />
      ),
    },
    {
      says: "ready",
      node: (
        <AskCard
          {...at}
          title={title}
          why={why}
          answers={["Yes", "No"]}
          marked={1}
          instead={instead}
          keys={may}
        />
      ),
    },
    {
      says: "words of one's own",
      node: (
        <AskCard
          {...at}
          title={title}
          why={why}
          answers={["Yes", "No"]}
          marked={1}
          typed="take the one that comes with node"
          keys={["Enter: no, and Omega reads this", "Backspace deletes"]}
        />
      ),
    },
    {
      says: "changed lines, and an answer that is longer than a narrow window",
      node: (
        <AskCard
          {...at}
          title="Omega wants to change src/cart.js"
          note="2 lines added, 1 removed"
          answers={["Yes", "No", "Yes, and all edits in shop in this chat"]}
          marked={2}
          instead={instead}
          keys={may}
        >
          <Row
            theme={theme}
            fill="removed"
            pieces={[
              { at: 0, words: "5 -", tone: "bad", bold: true },
              { at: 5, words: "sum += await getPrice(id);" },
            ]}
          />
          <Row
            theme={theme}
            fill="added"
            pieces={[
              { at: 0, words: "5 +", tone: "good", bold: true },
              { at: 5, words: "sum += prices[id];" },
            ]}
          />
        </AskCard>
      ),
    },
    {
      says: "Omega needs to know something",
      node: (
        <AskCard
          {...at}
          title="Where should the shop keep the coupons?"
          note="1 of 3"
          isNoteAtRight
          answers={[
            { words: "SQLite", more: "what Omega would take: one small file, nothing to set up" },
            { words: "Postgres", more: "needs a server, good for several shops" },
            { words: "In the code", more: "simple, each new code changes the shop" },
          ]}
          marked={0}
          instead="Or write your own answer."
          keys={keysOf({ enter: "answers", esc: ": answer later" })}
        />
      ),
    },
    {
      says: "taking something away: the harmless answer first",
      node: (
        <AskCard
          {...at}
          title="Undo Omega's changes in 5 files?"
          answers={["No, keep them", "Yes, undo them"]}
          marked={0}
          keys={keysOf({ esc: ": no" })}
        />
      ),
    },
  ];
};

const ways: States = (theme, columns, rows) => {
  const at = { theme, columns, rows };
  const on = [{ name: "Send it again" }, { name: "Change it" }, { name: "Choose another model" }];
  return [
    {
      says: "nothing usable came back",
      node: (
        <WaysCard
          {...at}
          word="No answer"
          what="Anthropic had a fault of its own"
          safe={["Your message is kept."]}
          ways={on}
          marked={0}
        />
      ),
    },
    {
      says: "it has just come: Enter does not count yet",
      node: (
        <WaysCard
          {...at}
          word="No answer"
          what="Anthropic had a fault of its own"
          safe={["Your message is kept."]}
          ways={on}
          marked={0}
          isReady={false}
          note="tried 3 times"
        />
      ),
    },
    {
      says: "a job broke off, with a long sentence",
      node: (
        <WaysCard
          {...at}
          word="Stopped"
          what="This chat broke off while Omega changed src/checkout.js and three other files of the shop"
          safe={["4 steps are done, and the 2 changed files are kept. `/diff` shows them."]}
          ways={[
            { name: "Continue" },
            { name: "Choose another model" },
            { name: "See what changed", more: "2 files" },
            { name: "Leave it" },
          ]}
          marked={2}
        />
      ),
    },
    {
      says: "after Esc, or where one can simply go on",
      node: (
        <WaysClosed
          theme={theme}
          columns={columns}
          word="Not saved"
          what="The disk is full, this chat is only in this window"
          more={["You can go on. Omega saves all of it as soon as there is room."]}
          down="save a copy elsewhere"
        />
      ),
    },
    {
      says: "it is no longer so",
      node: (
        <WaysClosed
          theme={theme}
          columns={columns}
          word="Not saved"
          what="The disk was full for 4m. All of it is saved now"
          isOver
        />
      ),
    },
  ];
};

const notices: States = (theme, columns) => {
  const at = { theme, columns };
  return [
    {
      says: "with a name in front",
      node: (
        <Notice
          {...at}
          name="Model"
          text="Sonnet 5.6 answers from now on, also in new chats in this project. `/model` changes it."
        />
      ),
    },
    {
      says: "bold words begin the sentence",
      node: (
        <Notice
          {...at}
          begins="Undone."
          text="5 files are as they were before your last message."
          down="redo it"
        />
      ),
    },
    {
      says: "what was summed up",
      node: (
        <Notice
          {...at}
          name="Summed up"
          text="62% of context left, was 9%."
          down="see what was kept"
        />
      ),
    },
    {
      says: "something waits for the person",
      node: (
        <Notice
          {...at}
          name="Needs you"
          tone="waits"
          text={[{ text: "tax: Which country first?", tone: "bright" }]}
        />
      ),
    },
  ];
};

const Cursor = ({
  theme,
  words,
  hint = "",
}: {
  readonly theme: TuiTheme;
  readonly words: string;
  readonly hint?: string;
}) => {
  const { on } = usePlace(undefined);
  void on;
  return (
    <Row
      theme={theme}
      pieces={[
        {
          at: 0,
          words: [
            { text: words, tone: "bright" },
            { text: "▏", tone: "accent" },
            { text: hint, tone: "dim" },
          ],
        },
      ]}
    />
  );
};
const boxes: States = (theme, columns, rows) => {
  const at = { theme, columns, isLow: !sizesOf(columns, rows).isAiry };
  return [
    {
      says: "empty",
      node: (
        <WriteBox {...at}>
          <Cursor theme={theme} words="" hint="Write what to do next" />
        </WriteBox>
      ),
    },
    {
      says: "a message waits, and what one can do with it",
      node: (
        <WriteBox
          {...at}
          kept={[{ when: "when done", words: "and check the tax file" }]}
          note="Up: change it"
          lastCells={1}
        >
          <Cursor theme={theme} words="" />
        </WriteBox>
      ),
    },
    {
      says: "something was just done",
      node: (
        <WriteBox {...at} said={justDone("Copied 3 lines")} lastCells={14}>
          <Cursor theme={theme} words="then the tests" />
        </WriteBox>
      ),
    },
    {
      says: "something did not work",
      node: (
        <WriteBox {...at} said={justDone("Not copied: the terminal said no", true)} lastCells={1}>
          <Cursor theme={theme} words="" />
        </WriteBox>
      ),
    },
    {
      says: "a list or a question has the keys",
      node: (
        <WriteBox {...at} hasKeys={false}>
          <Row theme={theme} pieces={[{ at: 1, words: "Esc: back to writing", tone: "dim" }]} />
        </WriteBox>
      ),
    },
  ];
};

const speakers: States = (theme, columns) => {
  const at = { theme, columns };
  const own = { text: "why is the checkout so slow?", columns, theme, hasMouse: true };
  const said = `${" ".repeat(marginOf(columns))}Ask once for the whole cart.`;
  return [
    {
      says: "what the person said",
      node: (
        <YouBlock
          {...at}
          text={
            "now I get this, what does it mean?\n\nError: 429\n    at getPrice (src/cart.js:5:42)"
          }
        />
      ),
    },
    {
      says: "in its first moment",
      node: <YouBlock {...at} text="why is the checkout so slow?" isNew />,
    },
    {
      says: "what Omega said",
      node: (
        <OmegaPart {...at}>
          <Row {...at} pieces={[{ at: 0, words: "The cart asks once for every item." }]} />
        </OmegaPart>
      ),
    },
    {
      says: "scrolled up: the own message at the top, a new message",
      node: <Text> </Text>,
      painted: [
        drawOwnMessage(own),
        "",
        said,
        "",
        drawNews(columns, theme),
      ].join("\n"),
    },
    {
      says: "the same while a list has the keys",
      node: <Text> </Text>,
      painted: drawOwnMessage({ ...own, hasKeys: false }),
    },
  ];
};

const CODE = [
  "const prices = await getPrices(items.map((item) => item.id));",
  "for (const item of items) sum += await getPrice(item.id);",
  'export const total = items.reduce((sum, item) => sum + prices[item.id], 0) + shipping("standard", country);',
];
/** Lines of code as every place draws them: folded by {@link breakCode}, the rest set in. */
function CodeRows({ theme }: { readonly theme: TuiTheme }) {
  const place = usePlace(undefined);
  const room = place.width - 2 * place.pad;
  return highlightLines(CODE, "typescript").flatMap((tokens, line) => {
    const pieces = codePieces(tokens, true);
    let from = 0;
    return breakCode(CODE[line]!, room).map((row, index) => {
      // The blank that a row ends with has no room of its own.
      const [start, end] = [from, from + row.trimEnd().length];
      from += row.length;
      let at = 0;
      const words = pieces.flatMap(({ text, tone }) => {
        const [a, b] = [Math.max(0, start - at), Math.min(text.length, end - at)];
        at += text.length;
        return b > a ? [{ text: text.slice(a, b), tone }] : [];
      });
      return (
        <Row
          key={`${line} ${index}`}
          theme={theme}
          pieces={[{ at: index === 0 ? 0 : hangOf(CODE[line]!, room), words }]}
        />
      );
    });
  });
}
const code: States = (theme, columns, rows) => [
  {
    says: "long lines go on where they tear least",
    node: (
      <Surface
        theme={theme}
        columns={columns}
        isTight={!sizesOf(columns, rows).isAiry}
        hasEdges
        head={
          <RaisedRow
            theme={theme}
            title={[{ text: "JavaScript", tone: "muted", bold: false }]}
            note={[{ text: "copy", tone: "omega", bold: true }]}
          />
        }
      >
        <CodeRows theme={theme} />
      </Surface>
    ),
  },
];

const work: States = (theme, columns, rows) => {
  const at = { theme, columns };
  return [
    {
      says: "finished steps, and one that failed",
      node: (
        <>
          <StepRow
            {...at}
            kind="Read"
            thing={[{ text: "src/cart.js", tone: "omega" }]}
            result="69 lines"
          />
          <StepRow
            {...at}
            kind="Changed"
            thing={[{ text: "src/cart.js", tone: "omega" }]}
            result={[{ text: "+2", tone: "good" }, " ", { text: "-1", tone: "bad" }]}
          />
          <StepRow
            {...at}
            kind="Failed"
            thing="npm start"
            result="port 5870 is in use"
            isResultBelow={columns < 50}
          />
        </>
      ),
    },
    {
      says: "the running command",
      node: (
        <Surface
          {...at}
          hasGap={false}
          isTight={!sizesOf(columns, rows).isAiry}
          hasEdges
          head={
            <StepRow
              {...at}
              kind="Running"
              thing="npm test"
              result="9 of 14 tests"
              time="4s"
              isNow
              isResultBelow={columns < 50}
              done={{ share: 9 / 14 }}
            />
          }
        >
          <Row
            theme={theme}
            pieces={[
              {
                at: columns < 50 ? 0 : columns < 100 ? 10 : 11,
                words: "an empty cart costs nothing",
                tone: "muted",
              },
            ]}
          />
        </Surface>
      ),
    },
    {
      says: "the live row",
      node: <LiveRow {...at} words="Running the tests" end=" · 9s · Esc stops" motion="off" />,
    },
    {
      says: "a table in an answer",
      node: (
        <>
          <TableRow
            {...at}
            cells={34}
            isHead
            pieces={[
              { at: 0, words: "Where" },
              { at: 20, words: "Time" },
            ]}
          />
          <TableRow
            {...at}
            cells={34}
            pieces={[
              { at: 0, words: [{ text: "src/cart.js:5", tone: "omega" }] },
              { at: 20, words: "1,840 ms", bold: true },
            ]}
          />
        </>
      ),
    },
    {
      says: "a card that one writes into",
      node: (
        <KeyCard
          {...at}
          rows={rows}
          hasEdges
          title="Paste an API key"
          hints={["Enter saves", "Esc back"]}
        >
          <Said theme={theme} words="Omega keeps it on this computer, in the keychain." />
          <FieldRow theme={theme} shown="" hint="It stays hidden" />
        </KeyCard>
      ),
    },
  ];
};

export const PARTS: Readonly<Record<string, States>> = {
  list: lists,
  now,
  page: pages,
  question: questions,
  ways,
  notice: notices,
  box: boxes,
  speakers,
  code,
  work,
};
