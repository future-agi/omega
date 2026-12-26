import type { TuiModelOption } from "./types.js";

/** The options as the model step lists them: with the model asked for, which setup starts, in place of the default. */
export function withAskedModels(options: readonly TuiModelOption[]): readonly TuiModelOption[] {
  return options.map((option) =>
    option.asked?.model === undefined ? option : { ...option, defaultModel: option.asked.model },
  );
}
