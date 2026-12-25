import { recommendedModelVendor } from "../onboarding-model-picker.js";
import type { StartAsked, TuiModelOption } from "./types.js";

/** The providers that the launch or the settings asked for and that can answer: the one named, else those with the model. */
function askedFor(options: readonly TuiModelOption[]): readonly TuiModelOption[] {
  const ready = options.filter(
    (option) => option.configured && option.vendor !== "echo" && option.asked !== undefined,
  );
  const named = ready.filter((option) => option.asked?.provider === true);
  return named.length > 0 ? named : ready;
}

/** The provider asked for, when it is ready. The first row of the start screen offers it before any other. */
export function askedPick(options: readonly TuiModelOption[]): TuiModelOption | undefined {
  return recommendedModelVendor(askedFor(options));
}

/** Whether the chat did not start because nothing here can answer for what was asked: no other model is offered as if it were it. */
export function askedIsMissing(
  options: readonly TuiModelOption[],
  asked: StartAsked | undefined,
): boolean {
  return asked !== undefined && !asked.unavailable && askedPick(options) === undefined;
}

const list = (options: readonly TuiModelOption[], word: string): string => {
  const names = options.slice(0, 3).map((option) => option.label);
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`;
};

/** What the start screen says about the model or provider asked for: what is missing, or who else has the model. */
export function askedNote(
  options: readonly TuiModelOption[],
  asked: StartAsked | undefined,
): string | undefined {
  if (asked === undefined) return undefined;
  if (asked.unavailable)
    return `${asked.name} is not available there, so quick setup starts with another model.`;
  const first = askedPick(options);
  if (first !== undefined) {
    const others = askedFor(options).filter((option) => option !== first);
    return others.length === 0
      ? undefined
      : `Also ready with ${asked.name}: ${list(others, "and")} (option 2).`;
  }
  const have = options.filter((option) => option.asked !== undefined && option.waiting !== true);
  if (asked.model === false) return `${have[0]?.label ?? asked.name} has no key or sign-in here.`;
  return have.length > 0
    ? `${asked.name} needs ${list(have, "or")}, and there is no key or sign-in for it here.`
    : `No provider here lists ${asked.name}. If you know which one has it, start again with --backend <provider>.`;
}

/** The two rows of the start screen: what each one does, in the words for this start. */
export function startRows(
  options: readonly TuiModelOption[],
  pick: TuiModelOption | undefined,
  asked: StartAsked | undefined,
): readonly { readonly key: string; readonly title: string; readonly desc: string }[] {
  if (pick !== undefined) {
    const model =
      pick.asked?.model ?? (asked?.unavailable === true ? pick.defaultModel : undefined);
    return [
      {
        key: "quick",
        title: "quick setup",
        desc: `use ${pick.label}${model === undefined ? "" : ` with ${model}`} and jump straight into chat`,
      },
      {
        key: "guided",
        title: "complete setup",
        desc: "full tour: log in · pick a model · connect tools · index your project",
      },
    ];
  }
  const connect = {
    key: "quick",
    title: "connect a model",
    desc: "log in or paste an API key — about a minute (recommended)",
  };
  const other =
    asked === undefined
      ? undefined
      : recommendedModelVendor(options.filter((option) => option.vendor !== "echo"));
  return other === undefined
    ? [
        connect,
        {
          key: "guided",
          title: "look around first",
          desc: "take the setup tour — you can connect a model on the way",
        },
      ]
    : [
        connect,
        {
          key: "guided",
          title: "use another model",
          desc: `take the setup tour and pick one — ${other.label} is ready`,
        },
      ];
}

/** The options as the model step lists them: with the model asked for, which setup starts, in place of the default. */
export function withAskedModels(options: readonly TuiModelOption[]): readonly TuiModelOption[] {
  return options.map((option) =>
    option.asked?.model === undefined ? option : { ...option, defaultModel: option.asked.model },
  );
}
