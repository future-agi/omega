// A model's price, set from where Studio says a call is not priced (TraceDetails.tsx): one concern. When omega dev
// serves `prices` and the view may change things, a model with no price on this machine offers "Set a price" (an
// input and an output rate, in US dollars per million tokens: PUT /studio/v1/prices/{model}), and a price you set
// offers "Remove this price" (DELETE; a built-in price for the model, if any, applies again). Either one reads the
// trace again (`refresh`), so its totals follow. A price applies to calls recorded from then on; a call already
// recorded keeps the cost it was recorded with, and the line says so. Built-in prices are never offered for removal.

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import {
  getPrices, removePrice, setPrice, STUDIO_MAX_PRICE_PER_MILLION_USD, STUDIO_PRICES_CAPABILITY, type StudioModelPrice, type StudioPriceTable
} from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { noPriceSet, rateWords } from "./call-words.js";
import { forbiddenReason, isForbidden } from "../connection/refusal.js";
import { recordRefusal } from "../connection/refusals-seen.js";

/** Your price for a model in a table read from the server (own fields only), or undefined when you set none. */
export function yourPrice(table: StudioPriceTable, model: string): StudioModelPrice | undefined {
  const prices = Object.hasOwn(table, "prices") && Array.isArray(table.prices) ? table.prices : [];
  return prices.find((row) => Object.hasOwn(row, "model") && row.model === model && Object.hasOwn(row, "source") && row.source === "you");
}

/** A comma before exactly three digits: one thousand to one reader, one to another. "0,075" can only be a decimal. */
const TWO_READINGS = /^[1-9]\d{0,2},\d{3}$/;

/**
 * A rate typed into a price field: a plain number of US dollars from 0 to the server's bound, its decimals after a point or
 * a comma ("2.5", "2,5"), else undefined. A text that can be read two ways ("1,000") is no number here, never a guess.
 */
export function parseRate(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^(\d+([.,]\d*)?|[.,]\d+)$/.test(trimmed) || TWO_READINGS.test(trimmed)) return undefined;
  const value = Number(trimmed.replace(",", "."));
  return Number.isFinite(value) && value <= STUDIO_MAX_PRICE_PER_MILLION_USD ? value : undefined;
}

/** Why the two typed rates are not taken: the one that can be read two ways, with both ways to write it, else what a rate is. */
function rateProblem(typed: readonly string[]): string {
  const unclear = typed.map((text) => text.trim()).find((text) => TWO_READINGS.test(text));
  return unclear === undefined ? `Enter a number from 0 to ${STUDIO_MAX_PRICE_PER_MILLION_USD} for both rates, like 2.5 or 2,5.`
    : `${unclear} can be read two ways. Write ${unclear.replace(",", "")} or ${unclear.replace(",", ".")}.`;
}

const RECORDED_WORDS = "Calls recorded from now on use it; calls already recorded keep the cost they were recorded with.";

export function ModelPrice({ model, unpriced, refresh, say = false, offer = false }: {
  readonly model: string;
  /** The call has no cost because its model had no price: "Set a price" is offered. */
  readonly unpriced: boolean;
  /** Reads the trace again after a change. */
  readonly refresh: (() => void) | undefined;
  /** Say "No price set for <model>" above "Set a price" (a place that has no such line of its own, like the model sheet). */
  readonly say?: boolean;
  /** Offer "Set a price" on a model Studio already prices too (the model sheet, a call's details): the person's own price wins over the built-in one. */
  readonly offer?: boolean;
}): ReactElement | null {
  // Optional: a trace drawn with no connection (a static render) offers nothing.
  const connection = useOptionalConnection()?.connection;
  const able = connection?.info?.capabilities.includes(STUDIO_PRICES_CAPABILITY) === true;
  const [table, setTable] = useState<StudioPriceTable | undefined>();
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<{ readonly text: string; readonly problem: boolean } | undefined>();
  const id = useId();
  // The control pressed is replaced by the next one: focus goes where the person is now (the form's first field, the
  // line that says what happened, or Set a price after Cancel), never back to the page's top.
  const [focusNext, setFocusNext] = useState<"input" | "line" | "set" | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  const setRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusNext === undefined) return;
    (focusNext === "input" ? inputRef : focusNext === "line" ? lineRef : setRef).current?.focus();
    setFocusNext(undefined);
  }, [focusNext]);
  useEffect(() => {
    if (!able || connection === undefined) return;
    let alive = true;
    connection.call((api) => getPrices(api)).then((next) => { if (alive) setTable(next); }, () => undefined);
    return () => { alive = false; };
  }, [connection, able, model]);
  if (!able || connection === undefined || table === undefined) return null;
  const mine = yourPrice(table, model);
  const failed = (doing: string, error: unknown, kept: string) => {
    // 403: a caller without permission to edit prices (omega serve). Nothing was written, so say that, and not "Try again".
    if (isForbidden(error)) {
      recordRefusal("prices", forbiddenReason(error));
      setLine({ text: `${forbiddenReason(error)} Changing prices needs permission to edit prices. A project admin can give it to you; ${kept}.`.trimStart(), problem: true });
      setFocusNext("line");
      return;
    }
    const said = error instanceof Error ? error.message.trim().replace(/\.$/, "") : "";
    setLine({ text: `Couldn't ${doing}${said === "" ? "" : ` (${said})`}. Try again.`, problem: true });
    setFocusNext("line");
  };
  const save = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (busy) return;
    const inputRate = parseRate(input);
    const outputRate = parseRate(output);
    if (inputRate === undefined || outputRate === undefined) {
      setLine({ text: rateProblem([input, output]), problem: true });
      setFocusNext("input");
      return;
    }
    setBusy(true);
    try {
      setTable(await connection.call((api) => setPrice(api, model, { inputPerMillionUsd: inputRate, outputPerMillionUsd: outputRate })));
      setEditing(false); setInput(""); setOutput("");
      setLine({ text: `Saved your price for ${model}. ${RECORDED_WORDS}`, problem: false });
      setFocusNext("line");
      refresh?.();
    } catch (error) { failed(`save the price for ${model}`, error, "nothing was saved"); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      setTable(await connection.call((api) => removePrice(api, model)));
      setLine({ text: `Removed your price for ${model}. Studio's built-in price for it, if it has one, applies to calls recorded from now on.`, problem: false });
      setFocusNext("line");
      refresh?.();
    } catch (error) { failed(`remove the price for ${model}`, error, "your price is unchanged"); }
    finally { setBusy(false); }
  };
  const said = line === undefined ? null
    : <p ref={lineRef} tabIndex={-1} className={line.problem ? "form-problem" : "muted"} role={line.problem ? "alert" : "status"} data-testid="model-price-line">{line.text}</p>;
  if (mine !== undefined) {
    return (
      <div className="model-price" data-testid="model-price">
        <p className="muted">Your price: {rateWords(mine.inputPerMillionUsd)} in · {rateWords(mine.outputPerMillionUsd)} out, per million tokens.</p>
        <button type="button" className="link-button" onClick={() => void remove()} data-testid="model-price-remove">Remove this price</button>
        {said}
      </div>
    );
  }
  // On the model sheet (`say`) the model's own price decides: one built into Studio means it is priced.
  const builtInRow = Array.isArray(table.prices) ? table.prices.find((row) => Object.hasOwn(row, "model") && row.model === model) : undefined;
  const builtIn = (say || offer) && builtInRow !== undefined;
  if ((!unpriced && !offer) || (builtIn && !offer)) return said === null ? null : <div className="model-price" data-testid="model-price">{said}</div>;
  if (!editing) {
    return (
      <div className="model-price" data-testid="model-price">
        {say && !builtIn && <p className="muted" data-testid="model-price-none">{noPriceSet(model)}</p>}
        {builtIn && builtInRow !== undefined && (
          <p className="muted" data-testid="model-price-built-in">Studio's price for {model}: {rateWords(builtInRow.inputPerMillionUsd)} in · {rateWords(builtInRow.outputPerMillionUsd)} out, per million tokens.</p>
        )}
        <button ref={setRef} type="button" className="link-button" onClick={() => { setEditing(true); setLine(undefined); setFocusNext("input"); }} data-testid="model-price-set">Set a price</button>
        {said}
      </div>
    );
  }
  // Inside the model sheet's own form (`say`) this is a group, not a nested form: Enter in a field and Save price save the price.
  const onEnter = (event: KeyboardEvent) => { if (say && event.key === "Enter") void save(event); };
  const Box = say ? "div" : "form";
  return (
    <Box className="model-price model-price-form" {...(say ? { role: "group", onKeyDown: onEnter } : { onSubmit: (event: FormEvent) => void save(event) })}
      aria-labelledby={`${id}-title`} data-testid="model-price">
      <p id={`${id}-title`} className="muted">Your price for {model}, in US dollars per million tokens. Thinking is billed as output.</p>
      <label className="model-price-field">Input, per 1M tokens
        <input ref={inputRef} type="text" inputMode="decimal" autoComplete="off" value={input}
          onChange={(event) => setInput(event.target.value)} data-testid="model-price-input" />
      </label>
      <label className="model-price-field">Output, per 1M tokens
        <input type="text" inputMode="decimal" autoComplete="off" value={output}
          onChange={(event) => setOutput(event.target.value)} data-testid="model-price-output" />
      </label>
      <div className="model-price-actions">
        <button type={say ? "button" : "submit"} {...(say ? { onClick: (event: { preventDefault: () => void }) => void save(event) } : {})} className="button" data-variant="primary" data-testid="model-price-save">Save price</button>
        <button type="button" className="button" data-variant="secondary" onClick={() => { setEditing(false); setLine(undefined); setFocusNext("set"); }}>Cancel</button>
      </div>
      {said}
    </Box>
  );
}
