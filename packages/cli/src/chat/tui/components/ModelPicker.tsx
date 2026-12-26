import { useMemo, useRef, useState } from "react";
import { regExpTest } from "../../../own-fields.js";
import { listedAs } from "../../../connect/models-dev.js";
import { needsPaidPlan } from "../../../connect/paid-plan-models.js";
import { isCustomModelEntry, modelRowsForVendor, modelsForVendor, type ModelCatalogRow } from "../model-catalog.js";
import { bestModel, canChat, compareAt, compareNewest, familyOf, newestFor, orderOverAccounts, type ModelOfAccount } from "../model-order.js";
import type { PickerKeyOutcome } from "../picker-input.js";
import type { TuiModelOption, WithTheme } from "../types.js";
import { modelPickerDetail } from "./model-picker-window.js";
import { PickList, searchRows, type PickRow } from "./PickList.js";

interface PickerKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  /** Ink reports Ctrl-C as `c` + ctrl: it cancels, and no other chord is a picker key. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type PickerAction =
  | { readonly kind: "select"; readonly index: number }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cancel" }
  | { readonly kind: "noop" };

/**
 * Pure key dispatch for the model picker — exported for deterministic testing of
 * the keystroke matrix without a fake stdin. Digits 1-9 quick-pick the n-th row;
 * Enter selects the highlighted row; arrows (and vim `j`/`k`) move within bounds; Esc cancels.
 * (`j`/`k` are safe here: the model list's `/` filter intercepts printable characters before this
 * machine ever sees them, as the session picker does.)
 */
export function modelPickerAction(ch: string, key: PickerKey, sel: number, count: number): PickerAction {
  if (key.escape || (key.ctrl === true && ch === "c")) {
    return { kind: "cancel" };
  }
  if (key.ctrl === true || key.meta === true) {
    return { kind: "noop" };
  }

  // One digit is a quick-pick; `2.5-pro` in one read is text.
  const digit = /^\d$/u.test(ch) ? Number(ch) : 0;
  if (digit >= 1 && digit <= Math.min(count, 9)) {
    return { kind: "select", index: digit - 1 };
  }

  if (key.return) {
    return count > 0 ? { kind: "select", index: sel } : { kind: "noop" };
  }

  if ((key.upArrow || ch === "k") && sel > 0) {
    return { kind: "move", delta: -1 };
  }

  if ((key.downArrow || ch === "j") && sel < count - 1) {
    return { kind: "move", delta: 1 };
  }

  return { kind: "noop" };
}

export interface ModelPickerProps extends WithTheme {
  readonly options: readonly TuiModelOption[];
  readonly terminalRows?: number | undefined;
  readonly columns?: number | undefined;
  readonly currentVendor?: string;
  readonly currentModel?: string;
  /** Only the models of this account: the list that opens by itself after it was connected. */
  readonly account?: string | undefined;
  /** The models that the company named for the key of `account`, when it told them. */
  readonly listed?: readonly string[] | undefined;
  /** Models that the provider of `account` refused, the last one first: the title names it, and none of them is offered. */
  readonly refused?: readonly string[] | undefined;
  /** Models of before in this window (`vendor:model`), the latest first: they stand right behind the one in use. */
  readonly used?: readonly string[];
  /** Nobody asked for the list, so the first keys after it opened are not for it, and it calls no model the one in use. */
  readonly openedItself?: boolean;
  /** A company with no key yet, or a server that does not run: the chat says or asks what is missing. */
  readonly onSelect: (vendor: string) => void;
  readonly onSelectModel: (vendor: string, modelId: string) => void;
  /** Enter on the model that is in use, which changes nothing. Without it the list just closes. */
  readonly onKeep?: (vendor: string, modelId: string) => void;
  readonly autoModel?: boolean;
  readonly onSelectAuto?: () => void;
  /** The list stays open and says what came of it. */
  readonly onRefresh?: () => Promise<string>;
  readonly onLogin?: () => void;
  readonly onCancel?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  /** What was typed when the list was left for a step that led back here, and who keeps it. */
  readonly typed?: string;
  readonly onTyped?: (text: string) => void;
}

/** How many models of companies without a key a search adds, and at how many accounts a name that is in no list can be used. */
const OTHER_MODELS_MAX = 12;
const OTHER_NAMES_MAX = 3;

const isAccount = (option: TuiModelOption): boolean =>
  option.configured && option.vendor !== "echo" && option.waiting !== true;

/** Whether some account of the person can be asked now. */
export const hasAccount = (options: readonly TuiModelOption[]): boolean => options.some(isAccount);

/** What has to be done before a company that is not connected can be used. */
function missingAt(option: TuiModelOption): string {
  if (option.waiting === true || option.serverStatus !== undefined) return modelPickerDetail(option);
  if (option.credential === "service-account") return "needs a Google service-account key file";
  if (option.credential === "local-cli") return "needs the claude program, signed in";
  return option.via === "local" ? "does not run now" : "needs a key";
}

const NONE_BEFORE: readonly string[] = [];

/** `-2026-04-24` or `-20260424`: a release of a model that the list also has without the date. */
const RELEASE_DATE = /-\d{4}-?\d{2}-?\d{2}$/u;

/** The rows of an account by what its key can use: `listed` decides, and what Omega knows of these models stands beside them. */
function rowsOfKey(rows: readonly ModelCatalogRow[], listed: readonly string[]): readonly ModelCatalogRow[] {
  const isKnown = (id: string): boolean => rows.some((row) => listedAs(id, row.id));
  const isOneOfTwo = (id: string): boolean => regExpTest(RELEASE_DATE, id) && listed.includes(id.replace(RELEASE_DATE, ""));
  return [
    ...rows.filter((row) => !isOneOfTwo(row.id)).map((row) => (row.custom || listed.some((id) => listedAs(id, row.id)) ? row : { ...row, unavailableReason: "not listed for this account" })),
    ...listed
      .filter((id) => !isKnown(id) && !isOneOfTwo(id))
      .map((id) => ({ id, custom: false })),
  ];
}

type Entry = PickRow &
  (
    | { readonly does: "model"; readonly vendor: string; readonly model: string }
    | { readonly does: "company"; readonly vendor: string }
    | { readonly does: "blocked" | "auto" | "refresh" | "login" }
  );

/** A company that cannot be asked yet, with what it needs. */
const companyRow = (option: TuiModelOption): Entry => ({
  id: `company:${option.vendor}`,
  words: option.label,
  more: missingAt(option),
  found: `${option.label} ${option.vendor}`,
  does: "company",
  vendor: option.vendor,
});

/**
 * The list of models: every model that works now, over all accounts, by its name. The one in use stands first and is marked, then the
 * newest. Typing finds a model or a company by name, also one that is not connected yet.
 */
export function ModelPicker({
  theme,
  options,
  terminalRows,
  columns,
  currentVendor,
  currentModel,
  account,
  listed,
  used = NONE_BEFORE,
  refused = NONE_BEFORE,
  openedItself = false,
  onSelect,
  onSelectModel,
  onKeep,
  autoModel,
  onSelectAuto,
  onRefresh,
  onLogin,
  onCancel,
  env,
  typed,
  onTyped,
}: ModelPickerProps) {
  const [note, setNote] = useState<string | undefined>(undefined);
  const refreshing = useRef(false);
  const accounts = options.filter(
    (option) => isAccount(option) && (account === undefined || option.vendor === account),
  );
  const namesAccounts = account === undefined && accounts.length > 1;
  const isCurrentVendorKnown = options.some((option) => option.vendor === currentVendor);
  const isCurrent = (vendor: string, model: string): boolean =>
    model === currentModel && (vendor === currentVendor || !isCurrentVendorKnown);

  // The lists of some companies hold hundreds of models: they are read when the accounts change, not with every key.
  const { working, notListed } = useMemo(() => {
    const rowsAt = (option: TuiModelOption): readonly ModelCatalogRow[] => {
      const rows = modelRowsForVendor(option.vendor, option.defaultModel, undefined, undefined, option.authMode, env, true);
      if (account === option.vendor && listed !== undefined) return rowsOfKey(rows, listed);
      // The model in use stands in the list also when only the company's own list names it.
      const misses = option.vendor === currentVendor && currentModel !== undefined && currentModel !== "" && !rows.some((row) => row.id === currentModel);
      return misses ? [...rows, { id: currentModel, custom: false }] : rows;
    };
    const all = accounts.flatMap((option) =>
      rowsAt(option)
        .filter((row) => !row.custom && !refused.includes(row.id) && (canChat(row.id) || isCurrent(option.vendor, row.id)))
        .map((row): Entry & { readonly works: boolean } => {
          const inUse = isCurrent(option.vendor, row.id);
          const works = option.ended === undefined && row.managedPolicyReason === undefined && row.unavailableReason === undefined;
          const more = [
            ...(namesAccounts ? [option.label] : []),
            ...(inUse && !openedItself ? ["in use"] : []),
            ...(option.ended !== undefined ? [option.ended] : []),
            ...modelRowNotes(row),
            ...(needsPaidPlan(option.vendor, row.id) ? ["needs a paid plan"] : []),
          ].join(" · ");
          return {
            id: `${option.vendor}:${row.id}`,
            words: row.id,
            ...(more === "" ? {} : { more }),
            warns: !works,
            found: `${row.id} ${option.label} ${option.vendor}`,
            works: works || inUse,
            ...(row.managedPolicyReason === undefined
              ? { does: "model" as const, vendor: option.vendor, model: row.id }
              : { does: "blocked" as const }),
          };
        }),
    );
    const inUse = (entry: Entry): boolean => entry.does === "model" && isCurrent(entry.vendor, entry.model);
    const isEnding = (entry: Entry): boolean => entry.more?.includes("deprecated") === true;
    const asModel = (entry: Entry): ModelOfAccount => ({ vendor: entry.does === "model" ? entry.vendor : "", id: entry.words, isEnding: isEnding(entry) });
    const overAll = orderOverAccounts(all.filter((entry) => entry.works).map(asModel), {
      isInUse: ({ vendor, id }) => isCurrent(vendor, id),
      used,
      standards: new Map(accounts.map((option) => [option.vendor, option.defaultModel])),
    });
    const ofOne = compareAt(familyOf(accounts[0]?.defaultModel ?? ""));
    const order = (one: Entry, other: Entry): number =>
      account === undefined
        ? overAll(asModel(one), asModel(other))
        : Number(inUse(other)) - Number(inUse(one)) || Number(isEnding(one)) - Number(isEnding(other)) || ofOne(one.words, other.words);
    return {
      working: [...all.filter((entry) => entry.works).sort(order), ...(account === undefined ? options.filter(({ waiting }) => waiting === true).map(companyRow) : [])],
      notListed: all.filter((entry) => !entry.works).sort(order),
    };
  }, [options, account, listed, used, refused, currentVendor, currentModel, env]);

  const others = options.filter((option) => !isAccount(option) && option.vendor !== "echo" && option.waiting !== true);
  /** By company; read once, with the first search. */
  const modelsOfOthers = useRef<readonly Entry[] | undefined>(undefined);

  const search = (typed: string): readonly Entry[] => {
    // The models of companies that are not connected stand below, so each line says whose it is.
    const whose = accounts.length === 1 && account === undefined ? accounts[0]!.label : undefined;
    const found = (searchRows([...working, ...notListed], typed) as readonly Entry[]).map((entry) =>
      whose === undefined ? entry : { ...entry, more: [whose, ...(entry.more === undefined ? [] : [entry.more])].join(" · ") },
    );
    const name = typed.trim();
    /** A model that the account has and its list does not name can still be used. */
    const isName = name.length > 1 && !/\s/u.test(name);
    const named: readonly Entry[] =
      isName && found.length === 0
        ? [...accounts]
            .filter((option) => option.ended === undefined)
            .sort((one, other) => Number(other.vendor === currentVendor) - Number(one.vendor === currentVendor))
            .slice(0, OTHER_NAMES_MAX)
            .map((option) => ({
              id: `name:${option.vendor}`,
              words: `Use the name ${name}`,
              byArrowOnly: true,
              more: option.label,
              does: "model",
              vendor: option.vendor,
              model: name,
            }))
        : [];
    if (account !== undefined) return [...found, ...named];
    modelsOfOthers.current ??= others
      .flatMap((option) =>
        modelsForVendor(option.vendor, option.defaultModel, option.authMode)
          .filter((model) => !isCustomModelEntry(model) && canChat(model))
          .map(
            (model): Entry => ({
              id: `${option.vendor}:${model}`,
              words: model,
              more: `${option.label}, ${missingAt(option)}`,
              does: "model",
              vendor: option.vendor,
              model,
            }),
          ),
      )
      .sort((one, other) => compareNewest(one.words, other.words));
    const companies = searchRows(
      others.map(companyRow),
      typed,
    ) as readonly Entry[];
    const elsewhere = searchRows(
      modelsOfOthers.current.map((entry) => ({ ...entry, found: entry.words })),
      typed,
    ) as readonly Entry[];
    return [...found, ...companies, ...elsewhere.slice(0, OTHER_MODELS_MAX), ...named];
  };

  const lastRows: readonly Entry[] =
    account !== undefined
      ? []
      : [
          ...(onSelectAuto !== undefined && accounts.length > 0
            ? [
                {
                  id: "auto",
                  words: autoModel === true ? "Choose the model myself again" : "Let Omega choose the model each time",
                  does: "auto" as const,
                },
              ]
            : []),
          ...(onRefresh !== undefined ? [{ id: "refresh", words: "Look for new models", does: "refresh" as const }] : []),
          ...(onLogin !== undefined
            ? [{ id: "login", words: connectProviderRowLabel(options), does: "login" as const }]
            : []),
        ];

  const refresh = (): void => {
    if (onRefresh === undefined || refreshing.current) return;
    refreshing.current = true;
    setNote("Looking for new models…");
    void onRefresh()
      .then((text) => setNote(text.split("\n")[0] ?? text))
      .catch(() => setNote("That did not work. The list is the one from before."))
      .finally(() => {
        refreshing.current = false;
      });
  };

  const pick = (id: string, typed: string): PickerKeyOutcome => {
    const entry = [...lastRows, ...(typed === "" ? working : search(typed))].find((row) => row.id === id);
    if (entry === undefined || entry.does === "blocked") return "drop";
    if (entry.does === "refresh") {
      refresh();
      return "drop";
    }
    if (entry.does === "auto") onSelectAuto?.();
    else if (entry.does === "login") onLogin?.();
    else if (entry.does === "company") onSelect(entry.vendor);
    else if (entry.does === "model") {
      if (!isCurrent(entry.vendor, entry.model)) onSelectModel(entry.vendor, entry.model);
      else if (onKeep !== undefined) onKeep(entry.vendor, entry.model);
      else onCancel?.();
    }
    return "closed";
  };

  // A model that its company ends soon is never the one to begin with. Who passes on the models of others lists all there are, not the ones
  // of this key: there it stays the one that Omega takes by itself.
  const standing = working.filter((entry) => entry.does === "model" && entry.more?.includes("deprecated") !== true).map((entry) => entry.words);
  const standard = accounts.length === 1 ? accounts[0]!.defaultModel : undefined;
  const best =
    (listed !== undefined && standard !== undefined && !standard.includes("/") ? newestFor(standing, standard) : undefined) ??
    bestModel(standing.length > 0 ? standing : working.map((entry) => entry.words), standard);
  const startAt =
    working.find((entry) => entry.does === "model" && isCurrent(entry.vendor, entry.model)) ??
    working.find((entry) => entry.words === best);
  return (
    <PickList
      theme={theme}
      title={account === undefined || accounts[0] === undefined ? "Choose a model" : refused[0] === undefined ? `${accounts[0].label} is connected. Choose a model:` : `${accounts[0].label} does not have ${refused[0]} for you. Choose another model:`}
      note={note ?? (accounts.length === 0 ? "None is connected yet." : undefined)}
      rows={working}
      lastRows={lastRows}
      search={search}
      nothingFound={accounts.length === 0 ? "" : "No model with this name."}
      startAt={startAt?.id ?? "login"}
      terminalRows={terminalRows}
      columns={columns}
      openedItself={openedItself}
      {...(typed !== undefined ? { typed } : {})}
      {...(onTyped !== undefined ? { onTyped } : {})}
      onPick={pick}
      onBack={() => onCancel?.()}
    />
  );
}

/** The last line, which opens the ways to connect. */
export function connectProviderRowLabel(options: readonly TuiModelOption[]): string {
  return hasAccount(options) ? "Connect another account or service" : "Connect a model";
}

/** What a person should know about a model before choosing it. */
export function modelRowNotes(row: {
  readonly isNew?: boolean;
  readonly isDeprecated?: boolean;
  readonly managedPolicyReason?: string;
  readonly unavailableReason?: string;
}): readonly string[] {
  return [
    ...(row.isNew === true ? ["new"] : []),
    ...(row.isDeprecated === true ? ["deprecated"] : []),
    ...(row.managedPolicyReason !== undefined ? [row.managedPolicyReason] : []),
    ...(row.unavailableReason !== undefined ? [row.unavailableReason] : []),
  ];
}
