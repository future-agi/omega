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

export function completeTuiOnboardingSelection(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
  modelId?: string,
): Promise<TuiOnboardingSelectionCompletion> {
  return completeTuiOnboardingSelectionAsync(controller, vendor, modelId);
}

async function completeTuiOnboardingSelectionAsync(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
  modelId: string | undefined,
): Promise<TuiOnboardingSelectionCompletion> {
  const completed: TuiOnboardingCompletion | undefined = await (modelId === undefined
    ? controller.completeOnboarding?.(vendor)
    : controller.completeOnboarding?.(vendor, modelId));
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
