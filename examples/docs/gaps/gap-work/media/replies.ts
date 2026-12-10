// The recorded model turn of the media examples: the art direction a text model writes for the brief.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const PLAN = {
  title: "Autumn menu hero",
  prompt: "Warm morning light on a rustic bakery counter with pumpkin loaves, 16:9",
  alt: "Pumpkin loaves on a wooden bakery counter in morning light",
  aspectRatio: "16:9"
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("You are a senior image-generation art director")) {
      return { text: JSON.stringify(PLAN) };
    }
    throw new Error(`no recorded turn for: ${view.system.slice(0, 60)}`);
  };
}
