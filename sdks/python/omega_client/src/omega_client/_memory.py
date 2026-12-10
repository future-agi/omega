"""Omega Memory Dreaming resource for the Python SDK (`omega_client`).

Talks to the governed `/os/memory/dream/*` endpoints:
  POST /os/memory/dream/run
  GET  /os/memory/dream/schedule
  POST /os/memory/dream/schedule
  GET  /os/memory/dream/history
  POST /os/memory/dream/:id/rollback
"""
from __future__ import annotations

import math
from typing import Any, Dict, Optional
from urllib.parse import quote, urlencode

from .types import DreamHistory, DreamReceipt, DreamRollbackResult, DreamScheduleState


def _check_non_neg_number(value: Optional[float], field: str, err_cls: type) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise err_cls(400, "invalid_request", f"{field} must be a non-negative finite number.")
    return value


class _Memory:
    """Governed Omega Memory Dreaming surface (`client.memory`).

    Exposes both Pythonic snake_case methods (`dream`, `schedule_dream`, `dream_history`, `rollback_dream`)
    and camelCase aliases (`scheduleDream`, `dreamHistory`, `rollbackDream`) for TS SDK parity.
    """

    def __init__(self, client: Any):
        self._c = client

    def _err_cls(self) -> type:
        from . import RemoteAgentError
        return RemoteAgentError

    def dream(
        self,
        *,
        dry_run: Optional[bool] = None,
        dryRun: Optional[bool] = None,
        max_cost_usd: Optional[float] = None,
        maxCostUsd: Optional[float] = None,
        max_tokens: Optional[int] = None,
        maxTokens: Optional[int] = None,
        scope: Optional[str] = None,
        conflict_policy: Optional[str] = None,
        conflictPolicy: Optional[str] = None,
        actor: Optional[str] = None,
    ) -> DreamReceipt:
        """Execute (or preview with `dry_run=True`) a 4-phase sleep consolidation dream cycle."""
        err_cls = self._err_cls()
        body: Dict[str, Any] = {}
        eff_dry = dry_run if dry_run is not None else dryRun
        if eff_dry is not None:
            if not isinstance(eff_dry, bool):
                raise err_cls(400, "invalid_request", "dry_run must be a bool.")
            body["dryRun"] = eff_dry
        eff_cost = _check_non_neg_number(max_cost_usd if max_cost_usd is not None else maxCostUsd, "max_cost_usd", err_cls)
        if eff_cost is not None:
            body["maxCostUsd"] = eff_cost
        eff_tokens = _check_non_neg_number(max_tokens if max_tokens is not None else maxTokens, "max_tokens", err_cls)
        if eff_tokens is not None:
            body["maxTokens"] = int(eff_tokens)
        if scope is not None:
            body["scope"] = scope
        eff_policy = conflict_policy if conflict_policy is not None else conflictPolicy
        if eff_policy is not None:
            body["conflictPolicy"] = eff_policy
        if actor is not None:
            body["actor"] = actor

        raw = self._c.request("POST", "/os/memory/dream/run", body)
        if isinstance(raw, dict) and isinstance(raw.get("receipt"), dict):
            return raw["receipt"]
        return raw

    def schedule_dream(
        self,
        *,
        enabled: Optional[bool] = None,
        cron: Optional[str] = None,
        idle_after_ms: Optional[int] = None,
        idleAfterMs: Optional[int] = None,
        max_cost_usd: Optional[float] = None,
        maxCostUsd: Optional[float] = None,
        max_tokens: Optional[int] = None,
        maxTokens: Optional[int] = None,
        dry_run: Optional[bool] = None,
        dryRun: Optional[bool] = None,
    ) -> DreamScheduleState:
        """Configure or query the cron and idle-time dreaming schedule."""
        err_cls = self._err_cls()
        body: Dict[str, Any] = {}
        if enabled is not None:
            if not isinstance(enabled, bool):
                raise err_cls(400, "invalid_request", "enabled must be a bool.")
            body["enabled"] = enabled
        if cron is not None:
            if not isinstance(cron, str) or cron.strip() == "":
                raise err_cls(400, "invalid_request", "cron must be a non-empty string.")
            body["cron"] = cron.strip()
        eff_idle = _check_non_neg_number(idle_after_ms if idle_after_ms is not None else idleAfterMs, "idle_after_ms", err_cls)
        if eff_idle is not None:
            body["idleAfterMs"] = int(eff_idle)
        eff_cost = _check_non_neg_number(max_cost_usd if max_cost_usd is not None else maxCostUsd, "max_cost_usd", err_cls)
        if eff_cost is not None:
            body["maxCostUsd"] = eff_cost
        eff_tokens = _check_non_neg_number(max_tokens if max_tokens is not None else maxTokens, "max_tokens", err_cls)
        if eff_tokens is not None:
            body["maxTokens"] = int(eff_tokens)
        eff_dry = dry_run if dry_run is not None else dryRun
        if eff_dry is not None:
            body["dryRun"] = eff_dry

        if not body:
            return self._c.request("GET", "/os/memory/dream/schedule")
        return self._c.request("POST", "/os/memory/dream/schedule", body)

    def scheduleDream(self, **kwargs: Any) -> DreamScheduleState:
        """Alias for `schedule_dream` matching the TypeScript SDK name."""
        return self.schedule_dream(**kwargs)

    def dream_history(
        self,
        *,
        limit: Optional[int] = None,
        scope: Optional[str] = None,
    ) -> DreamHistory:
        """Return persisted DreamReceipts (newest first)."""
        err_cls = self._err_cls()
        params: Dict[str, Any] = {}
        eff_limit = _check_non_neg_number(limit, "limit", err_cls)
        if eff_limit is not None:
            params["limit"] = int(eff_limit)
        if scope is not None and scope.strip():
            params["scope"] = scope.strip()
        qs = f"?{urlencode(params)}" if params else ""
        return self._c.request("GET", f"/os/memory/dream/history{qs}")

    def dreamHistory(self, **kwargs: Any) -> DreamHistory:
        """Alias for `dream_history` matching the TypeScript SDK name."""
        return self.dream_history(**kwargs)

    def rollback_dream(self, dream_id: str) -> DreamRollbackResult:
        """1-click rollback of an applied dream cycle by id."""
        err_cls = self._err_cls()
        if not isinstance(dream_id, str) or dream_id.strip() == "":
            raise err_cls(400, "invalid_request", "dream_id must be a non-empty string.")
        segment = quote(dream_id.strip(), safe="")
        raw = self._c.request("POST", f"/os/memory/dream/{segment}/rollback", {})
        if isinstance(raw, dict) and isinstance(raw.get("rollback"), dict):
            return raw["rollback"]
        return raw

    def rollbackDream(self, dream_id: str) -> DreamRollbackResult:
        """Alias for `rollback_dream` matching the TypeScript SDK name."""
        return self.rollback_dream(dream_id)
