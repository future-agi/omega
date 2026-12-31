import { useRef } from "react";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import {
  editorChosen,
  editorsHere,
  editorToOpen,
  isWindowEditor,
  NO_EDITOR,
  READ_HERE,
} from "../editor-links.js";
import { hasScreen } from "../open-file.js";
import type { WithTheme } from "../types.js";
import { ChoiceScreen } from "./ChoiceScreen.js";

/**
 * Where code opens: asked with the first click on a file, and by `/editor`. Omega's own page comes first, for nobody has to know how to leave
 * it. Behind it stand only editors that are on this computer, and the one that was chosen by its name. Who was asked by a click may be typing: an Enter that was on its way before the question could be read
 * chooses nothing.
 */
export function EditorQuestion({
  theme,
  columns,
  env,
  chosen,
  onChoose,
  onBack,
  onText,
}: WithTheme & {
  readonly columns: number;
  readonly env: NodeJS.ProcessEnv;
  /** What the person chose before. */
  readonly chosen: string | undefined;
  readonly onChoose: (id: string) => void;
  readonly onBack: () => void;
  readonly onText: (text: string, isPaste: boolean) => void;
}) {
  const opened = useRef(performance.now());
  // Looked up once: the list does not change under the mark.
  const lines = useRef<ReturnType<typeof linesOf> | undefined>(undefined);
  lines.current ??= linesOf(env, chosen);
  return (
    <ChoiceScreen
      theme={theme}
      columns={columns}
      title="Where should your code open?"
      digits={false}
      marked={lines.current.now ?? lines.current.all[0]!.value}
      lines={lines.current.all}
      tooEarly={() =>
        performance.now() - opened.current < QUESTION_NEW_MS
          ? "That was too quick to be read. Enter chooses."
          : undefined
      }
      onChoose={onChoose}
      onBack={onBack}
      onText={onText}
    />
  );
}

function linesOf(env: NodeJS.ProcessEnv, chosen: string | undefined) {
  const here = editorsHere(env, hasScreen(env));
  const known = chosen === NO_EDITOR ? undefined : editorToOpen(env, chosen);
  const now = known?.id ?? (chosen === NO_EDITOR || chosen === READ_HERE ? chosen : undefined);
  // Chosen by name, or set in the environment: it stands here, also when Omega did not find it.
  const all =
    known === undefined || here.some(({ id }) => id === known.id) ? here : [known, ...here];
  const nowWords =
    known !== undefined && editorChosen(chosen) === undefined ? "now, set outside of Omega" : "now";
  return {
    now,
    all: [
      {
        value: READ_HERE,
        words: "Read it here",
        more: `${now === READ_HERE ? "now, " : ""}Esc comes back`,
      },
      ...all.map((editor) => {
        const more = [
          ...(editor.id === now ? [nowWords] : []),
          ...(isWindowEditor(editor) ? [editor.back] : []),
        ];
        return {
          value: editor.id,
          words: isWindowEditor(editor) ? `${editor.name}, in this window` : editor.name,
          more: more.length === 0 ? undefined : more.join(", "),
        };
      }),
      {
        value: NO_EDITOR,
        words: "None of these",
        more: `${now === NO_EDITOR ? "now, " : ""}a script shows only its folder`,
      },
    ],
  };
}
