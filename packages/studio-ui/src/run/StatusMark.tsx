// A status as icon, word and colour together (never colour alone).

import type { ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import type { StatusLook } from "./status.js";

export function StatusMark({ look, compact = false }: { readonly look: StatusLook; readonly compact?: boolean }): ReactElement {
  return (
    <span className={`status-mark tone-${look.tone}${compact ? " compact" : ""}`}>
      {look.icon !== "none" && <Icon name={look.icon} size={compact ? 12 : 14} />}
      <span className="status-word">{look.word}</span>
    </span>
  );
}
