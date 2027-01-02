import { useRef } from "react";
import type { OmegaBillingBundleStatus, OmegaModelTierBadge } from "@omega/managed-client";
import type { AuthProviderId, PublicProviderSummary } from "../../../auth/keyring.js";
import { resolveModelSubscriptionBacking } from "../../../auth/provider-backing.js";
import {
  filterModelsByTierBadge,
  formatBundleStatusChip,
  formatModelTierBadge,
  resolveModelTierBadge,
  resolveModelTierBadgeLabel
} from "../../../bundle-status.js";
import type { GatewayCatalogModel } from "../../../gateway-client.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";
import { namesOfModels, notesThatFit } from "./ModelPicker.js";
import { PickList, type PickRow } from "./PickList.js";

export interface GatewayModelPickerProps extends WithTheme {
  readonly models: readonly GatewayCatalogModel[];
  /** The model in use, when it is one of this gateway. */
  readonly currentModel?: string;
  /** Somebody has just signed in there: the list says so, and begins with this model. */
  readonly isNew?: boolean;
  readonly startWith?: string | undefined;
  readonly initialQuery?: string;
  readonly loading?: boolean;
  readonly columns?: number;
  readonly terminalRows?: number;
  /** The sign-ins of this person, to say which of them pays for a model where it is not the gateway. */
  readonly connectedProviders?: readonly PublicProviderSummary[];
  readonly activeProvider?: AuthProviderId;
  /** Optional server-provided model tier badge filter. */
  readonly tierFilter?: OmegaModelTierBadge;
  /** Optional non-blocking bundle status summary displayed in the picker header. */
  readonly bundleStatus?: OmegaBillingBundleStatus;
  readonly onSelect: (model: GatewayCatalogModel) => void;
  readonly onCancel?: () => void;
}

/** What every model of the gateway is paid with, so no line says it. */
const PAID_BY_THE_GATEWAY = "Future AGI Credits";

/** `$2 in, $10 out`, for a million tokens. */
function priceOf({ pricing }: GatewayCatalogModel): string | undefined {
  if (pricing === undefined) return undefined;
  const dollars = (amount: number): string => `$${Number(amount.toFixed(3))}`;
  return `${dollars(pricing.inputPerM)} in, ${dollars(pricing.outputPerM)} out`;
}

/** The list of `/model` at a gateway: the models that it names itself, with its prices. The mark stands on the one in use. */
export function GatewayModelPicker({
  theme,
  models,
  currentModel,
  isNew = false,
  startWith,
  initialQuery = "",
  loading = false,
  columns,
  terminalRows,
  connectedProviders,
  activeProvider,
  tierFilter,
  bundleStatus,
  onSelect,
  onCancel,
}: GatewayModelPickerProps) {
  const typed = useRef(initialQuery); // what was typed before the list came goes on
  const badgeOf = (model: GatewayCatalogModel): OmegaModelTierBadge | undefined =>
    resolveModelTierBadge(model.id, model.tierBadge, bundleStatus);
  const visibleModels = filterModelsByTierBadge(models, tierFilter, badgeOf);
  const nameOf = namesOfModels(visibleModels.map(({ id }) => id));
  const isNow = ({ id }: GatewayCatalogModel): boolean =>
    currentModel !== undefined && (id === currentModel || id.endsWith(`/${currentModel}`));
  const rows = visibleModels.map((model): PickRow => {
    const paidBy =
      connectedProviders === undefined
        ? undefined
        : resolveModelSubscriptionBacking(
            model.id,
            model.provider,
            connectedProviders,
            activeProvider,
          )?.badge;
    const badge = badgeOf(model);
    const badgeLabel =
      badge !== undefined
        ? formatModelTierBadge(badge, {
            badgeLabel: resolveModelTierBadgeLabel(model.id, model.tierBadgeLabel, badge, bundleStatus),
            zdrVerified: model.zdrVerified
          })
        : undefined;
    const more = [
      badgeLabel,
      paidBy === PAID_BY_THE_GATEWAY ? undefined : paidBy,
      priceOf(model)
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id: model.id,
      words: nameOf(model.id),
      ...(more === "" ? {} : { more }),
      isNow: isNow(model),
      found: [
        nameOf(model.id),
        model.id,
        model.provider,
        model.displayName,
        model.description,
        badge,
        badgeLabel,
        ...(model.capabilities ?? []),
      ]
        .filter(Boolean)
        .join(" "),
    };
  });
  const bundleNote = [
    bundleStatus !== undefined ? formatBundleStatusChip(bundleStatus) : undefined,
    tierFilter !== undefined
      ? `Filter: ${formatModelTierBadge(tierFilter, {
          badgeLabel: resolveModelTierBadgeLabel("", undefined, tierFilter, bundleStatus),
          zdrVerified: bundleStatus?.zdrVerified
        })}`
      : undefined
  ]
    .filter(Boolean)
    .join(" · ");
  const note =
    bundleNote.length > 0
      ? [isNew ? "Future AGI is connected." : undefined, bundleNote].filter(Boolean).join(" · ")
      : notesThatFit(
          isNew ? "Future AGI is connected." : undefined,
          visibleModels.some(({ pricing }) => pricing !== undefined),
          columns,
        );
  return (
    <PickList
      key={loading ? "asking" : `models:${tierFilter ?? "all"}`}
      theme={theme}
      title="Choose a model"
      note={note}
      rows={rows}
      startAt={visibleModels.find(isNow)?.id ?? startWith}
      nothingFound={
        loading ? "One moment, Future AGI is asked for its models." : "No model with this name."
      }
      typed={typed.current}
      onTyped={(text) => {
        typed.current = text;
      }}
      columns={columns}
      terminalRows={terminalRows}
      onPick={(id) => {
        const chosen = visibleModels.find((model) => model.id === id);
        if (chosen === undefined) return "drop";
        onSelect(chosen);
        return "closed";
      }}
      onBack={() => onCancel?.()}
    />
  );
}
