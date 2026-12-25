import { useEffect, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { studioTelemetry, type StudioUiTelemetryClient, type StudioUiTelemetryStatus } from "./client.js";

function envOverrideNote(source: string): string | undefined {
  if (source === "env:OMEGA_TELEMETRY") return "Disabled by OMEGA_TELEMETRY environment variable.";
  if (source === "env:DO_NOT_TRACK") return "Disabled by DO_NOT_TRACK environment variable.";
  if (source === "env:OMEGA_OFFLINE") return "Disabled by OMEGA_OFFLINE environment variable.";
  if (source === "managed") return "Disabled by your organization's managed settings.";
  if (source === "host") return "Off because the telemetry host set in OMEGA_POSTHOG_HOST or in managed settings cannot be used.";
  if (source === "env:CI") return "Disabled automatically in CI environments.";
  if (source === "env:test") return "Disabled automatically in test environments.";
  if (source === "browser:DNT") return "Disabled by your browser Do Not Track setting.";
  return undefined;
}

export interface TelemetryToggleProps {
  readonly client?: StudioUiTelemetryClient;
}

/**
 * Privacy-first telemetry opt-out control rendered inside Studio's Help sheet.
 * Reads and persists the shared `~/.omega/telemetry.json` preference via `/api/telemetry/status` & `/api/telemetry/toggle`.
 */
export function TelemetryToggle({ client = studioTelemetry }: TelemetryToggleProps): ReactElement {
  const ctx = useOptionalConnection();
  const [status, setStatus] = useState<StudioUiTelemetryStatus>(() => client.getStatus());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  useEffect(() => {
    const conn = ctx?.connection as { requestJson?: (path: string, init?: RequestInit) => Promise<Response> } | undefined;
    if (conn !== undefined && typeof conn.requestJson === "function") {
      client.setTransport({ requestJson: (path, init) => conn.requestJson!(path, init) });
    }
    const unsub = client.subscribe(() => setStatus(client.getStatus()));
    void client.syncStatus().then((next) => setStatus(next));
    return unsub;
  }, [client, ctx?.connection]);

  const overrideNote = envOverrideNote(status.source);
  const checked = overrideNote === undefined ? status.userEnabled : false;

  const onToggle = async (): Promise<void> => {
    if (busy || overrideNote !== undefined) return;
    const nextWanted = !status.userEnabled;
    setBusy(true);
    setProblem(undefined);
    try {
      const updated = await client.setEnabled(nextWanted);
      setStatus(updated);
      if (nextWanted && !updated.userEnabled) setProblem("Still off: a settings file of yours or of this project turns it off, or cannot be read.");
      if (updated.enabled && updated.configured) {
        client.capture("studio_feature_used", { feature: "telemetry_toggle", action: nextWanted ? "enable" : "disable" });
      }
    } catch {
      setProblem("Couldn't save telemetry preference.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="help-telemetry" data-testid="telemetry-section">
      <h3 className="help-section-title">Privacy &amp; telemetry</h3>
      <label className="telemetry-toggle-row" htmlFor="studio-telemetry-switch">
        <input
          id="studio-telemetry-switch"
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={busy || overrideNote !== undefined}
          onChange={() => { void onToggle(); }}
          data-testid="telemetry-toggle"
        />
        <span>Share anonymous usage &amp; scrubbed crash reports</span>
      </label>
      <p className="muted" data-testid="telemetry-privacy-note">
        Saved to <code>~/.omega/telemetry.json</code>. Never sends prompts, traces, file contents, paths, secrets, or personal data.
      </p>
      {overrideNote !== undefined && (
        <p className="quiet" data-testid="telemetry-override-note">{overrideNote}</p>
      )}
      {problem !== undefined && (
        <p className="problem" role="alert" data-testid="telemetry-error-note">{problem}</p>
      )}
    </section>
  );
}
