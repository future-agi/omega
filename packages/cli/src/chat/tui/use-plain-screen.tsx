/** The App's part of the plain screen (components/PlainChatScreen.tsx): when it is there, where it starts, and what it does with an open question. */
import { useEffect, type ReactNode, type RefObject } from "react";
import {
  cancelElicitation,
  type ElicitationRequest,
  type ElicitationResult,
} from "../elicitation.js";
import { tuiSlashQuestionOf, type SlashQuestion } from "../slash-question-channel.js";
import { PlainChatScreen, type PlainChatScreenProps } from "./components/PlainChatScreen.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalDenyCause,
  TuiApprovalRequest,
  TuiMessage,
} from "./types.js";

/** Set at the moment the normal screen gave way. */
export interface PlainScreenStart {
  /** The first message to write, for the transcript of `resetKey`. */
  readonly from: number;
  readonly resetKey: number;
  /** The approval card that was open. Keys on their way were meant for the screen before, so it asks for them anew. */
  readonly approvalId?: string | undefined;
}

export interface PlainScreenApp {
  readonly controller: ChatTuiController;
  readonly started: PlainScreenStart | undefined;
  readonly start: (from: PlainScreenStart) => void;
  readonly messages: readonly TuiMessage[];
  readonly transcriptKey: number;
  readonly approval: TuiApprovalRequest | undefined;
  /**
   * The setup guide, or a form that reads a key or an answer, is open. What is being typed there would land in the
   * message box, in plain sight, so the chat closes instead. (Nothing runs behind the setup guide yet.)
   */
  readonly formOpen: boolean;
  readonly historySearch: RefObject<boolean>;
  readonly elicitation: ElicitationRequest | undefined;
  readonly finishElicitation: (id: string, result: ElicitationResult) => void;
  readonly slashQuestion: SlashQuestion | undefined;
  readonly decide: (
    request: TuiApprovalRequest,
    decision: TuiApprovalDecision,
    cause?: TuiApprovalDenyCause,
  ) => void;
  readonly interruptFrom: (request: TuiApprovalRequest) => void;
  readonly say: (text: string) => void;
}

type ScreenProps = Omit<PlainChatScreenProps, "messages" | "from" | "resetKey" | "approval">;

/** Undefined while the plain screen cannot take over; else what the crash boundary needs to show it. */
export function usePlainScreen(app: PlainScreenApp) {
  const { controller, started, elicitation, slashQuestion } = app;
  useEffect(() => {
    if (started === undefined) return;
    if (elicitation !== undefined) app.finishElicitation(elicitation.id, cancelElicitation());
    else if (
      slashQuestion === undefined ||
      tuiSlashQuestionOf(controller)?.cancel(slashQuestion.id) !== true
    )
      return;
    app.say(
      "This question needs the normal screen, so it was cancelled. Type /restart to get that screen back, then try again.",
    );
  }, [started, elicitation, slashQuestion, controller]);
  if (started === undefined && app.formOpen) return undefined;

  /** Nobody can answer a card that cannot be drawn. It gets the answer an interrupt gives, never a yes. */
  const refuse = (request: TuiApprovalRequest): void => {
    if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("deny")) {
      app.interruptFrom(request);
      return;
    }
    app.decide(request, "deny", "interrupted");
    app.say(
      "⏹ a question about an action could not be shown, so the answer was no and nothing ran. Type /restart, then ask for it again.",
    );
  };
  return {
    onFallback: (): void => {
      app.historySearch.current = false; // it went with the message box
      const lastTurn = app.messages.map((message) => message.role).lastIndexOf("user");
      const from = lastTurn === -1 ? app.messages.length : lastTurn;
      app.start({ from, resetKey: app.transcriptKey, approvalId: app.approval?.id });
    },
    draw: (card: ReactNode, screen: ScreenProps): ReactNode => (
      <PlainChatScreen
        {...screen}
        messages={app.messages}
        from={started?.resetKey === app.transcriptKey ? started.from : 0}
        resetKey={app.transcriptKey}
        approval={
          app.approval === undefined || card === undefined
            ? undefined
            : { id: app.approval.id, card, onFail: () => refuse(app.approval!) }
        }
      />
    ),
  };
}
