import { useMemo, useState } from "react";
import type { TuiModelOption } from "../types.js";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker.js";

/**
 * The providers in the order `/model` lists them: the one in use, then every connected one, then the rest, each group
 * in the order it came. `echo` is always configured and answers with no model, so it stays where it was, at the end.
 */
export function providersInUseFirst(
  options: readonly TuiModelOption[],
  inUse: string | undefined,
): readonly TuiModelOption[] {
  const rank = (option: TuiModelOption): number => {
    if (option.vendor === inUse) return 0;
    return option.configured && option.waiting !== true && option.vendor !== "echo" ? 1 : 2;
  };
  return [...options].sort((a, b) => rank(a) - rank(b));
}

/**
 * {@link ModelPicker} with the providers in the order above. The order is the one of the moment it opened: a local
 * server that answers while the list is open changes its row, never the place of a row under the highlight.
 */
export function OrderedModelPicker(props: ModelPickerProps) {
  const [opened] = useState(
    () =>
      new Map(
        providersInUseFirst(props.options, props.currentVendor).map((option, at) => [
          option.vendor,
          at,
        ]),
      ),
  );
  const options = useMemo(() => {
    const place = (option: TuiModelOption): number => opened.get(option.vendor) ?? opened.size;
    return [...props.options].sort((a, b) => place(a) - place(b));
  }, [opened, props.options]);
  return <ModelPicker {...props} options={options} />;
}
