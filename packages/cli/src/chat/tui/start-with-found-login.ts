import { useMemo, useRef } from "react";
import type { ReusableLoginVendor } from "../reusable-login.js";
import { safeTuiError } from "./error-safety.js";
import { completeTuiOnboardingAfterProviderAuth } from "./onboarding-completion.js";
import { signInFailureText } from "./sign-in-failure.js";
import { foundLoginName, foundLoginRefusal } from "./found-login-rows.js";
import type { ChatTuiController } from "./types.js";

type StartController = Pick<
  ChatTuiController,
  "loginReuse" | "completeOnboarding" | "selectModel" | "signInRefusal"
>;

/** The found sign-ins that this chat may start with: none in a chat that signs nothing in, none that a policy refuses. */
export function startableLogins(
  found: readonly ReusableLoginVendor[],
  controller: StartController,
  env: NodeJS.ProcessEnv = process.env,
): readonly ReusableLoginVendor[] {
  if (controller.loginReuse === undefined || controller.signInRefusal !== undefined) return [];
  return found.filter((login) => foundLoginRefusal(login, env) === undefined);
}

export interface FoundLoginStart {
  readonly controller: StartController;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly say: (text: string) => void;
  /** The chat is ready. */
  readonly onStarted: () => void;
  /** The sign-in could not be used: offer the other ways to connect. */
  readonly onFailed: () => void;
}

/** Start a new chat with the sign-in the person chose on the start screen. It is read only now. Never rejects. */
export async function startWithFoundLogin(
  login: ReusableLoginVendor,
  host: FoundLoginStart,
): Promise<void> {
  const name = foundLoginName(login);
  const failed = (why: string): void => {
    host.say(`${why} Pick another way to connect below.`);
    host.onFailed();
  };
  try {
    const refusal = foundLoginRefusal(login, host.env);
    if (refusal !== undefined) {
      host.say(`Login blocked by managed settings: ${refusal}`);
      return;
    }
    host.say(`starting with your ${name}…`);
    const result = await host.controller.loginReuse?.([login]);
    if (result?.ok !== true) {
      failed(signInFailureText(result?.reason, `Your ${name} could not be used.`));
      return;
    }
    const completed = await completeTuiOnboardingAfterProviderAuth(host.controller, result, true);
    if (completed?.ok !== true) {
      failed(
        signInFailureText(completed?.reason, safeTuiError("TUI-PROVIDER-002", "Provider setup")),
      );
      return;
    }
    host.onStarted();
    host.say(`✓ setup complete — using your ${name}.`);
  } catch {
    failed(safeTuiError("TUI-AUTH-001", "Using a saved login"));
  }
}

/** The start screen's props for found sign-ins: the rows it may offer, and what Enter on one of them does. */
export function useFoundLoginRows(
  host: FoundLoginStart & { readonly found: readonly ReusableLoginVendor[] },
): {
  readonly foundLogins: readonly ReusableLoginVendor[];
  readonly onStartWithLogin: (login: ReusableLoginVendor) => void;
} {
  const { found, controller, env } = host;
  const foundLogins = useMemo(
    () => startableLogins(found, controller, env),
    [found, controller, env],
  );
  const startingRef = useRef(false);
  return {
    foundLogins,
    onStartWithLogin: (login) => {
      if (startingRef.current) return; // a second Enter while the first one starts the chat
      startingRef.current = true;
      void startWithFoundLogin(login, host).finally(() => {
        startingRef.current = false;
      });
    },
  };
}
