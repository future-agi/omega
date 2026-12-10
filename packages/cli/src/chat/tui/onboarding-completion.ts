import { modelRecommendationRank } from "../onboarding-model-picker.js";
import type {
  ChatTuiController,
  TuiModelOption,
  TuiOnboardingCompletion,
} from "./types.js";

export { modelRecommendationRank };

export type TuiOnboardingSelectionCompletion =
  | {
      readonly ok: true;
      readonly persisted: boolean;
      readonly vendor: string;
      readonly model?: string;
      readonly completedAt?: string;
      readonly providerId?: string;
      readonly liveRebound?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface TuiOnboardingAuthProviderResult {
  readonly ok: boolean;
  readonly vendor?: string;
  readonly reason?: string;
}

/**
 * The best quick-start model: the highest-RANKED CONFIGURED option (native > compatible > local), NOT
 * merely the first configured vendor in table order (the prior behavior, which contradicted its own
 * "best" contract). Stable: ties keep the caller's order. Returns undefined when nothing is configured.
 */
export function pickQuickStartModelOption(
  options: readonly TuiModelOption[],
): TuiModelOption | undefined {
  let best: TuiModelOption | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const option of options) {
    if (!option.configured || option.vendor === "echo") {
      continue;
    }
    const rank = modelRecommendationRank(option.vendor);
    if (rank < bestRank) {
      best = option;
      bestRank = rank;
    }
  }
  return best;
}

export function completeTuiOnboardingSelection(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
): Promise<TuiOnboardingSelectionCompletion> {
  return completeTuiOnboardingSelectionAsync(controller, vendor);
}

async function completeTuiOnboardingSelectionAsync(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
): Promise<TuiOnboardingSelectionCompletion> {
  const completed: TuiOnboardingCompletion | undefined = await controller.completeOnboarding?.(vendor);
  if (completed !== undefined) {
    return completed.ok
      ? {
          ok: true,
          persisted: true,
          vendor: completed.backend,
          model: completed.model,
          completedAt: completed.completedAt,
          ...(completed.providerId !== undefined ? { providerId: completed.providerId } : {}),
          ...(completed.liveRebound !== undefined ? { liveRebound: completed.liveRebound } : {}),
        }
      : completed;
  }
  controller.selectModel?.(vendor);
  return {
    ok: true,
    persisted: false,
    vendor,
  };
}

export function completeTuiOnboardingAfterProviderAuth(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  auth: TuiOnboardingAuthProviderResult,
  onboardingActive: boolean,
): Promise<TuiOnboardingSelectionCompletion | undefined> {
  if (!onboardingActive || !auth.ok || auth.vendor === undefined) {
    return Promise.resolve(undefined);
  }
  return completeTuiOnboardingSelection(controller, auth.vendor);
}
