import { useState, type ReactElement } from "react";
import { useLoad } from "../app/hooks.js";

export function PresetVersionPicker({ presetId, version, onChange }: {
  readonly presetId: string;
  readonly version: number | undefined;
  readonly onChange: (version: number | undefined) => void;
}): ReactElement {
  const [refresh, setRefresh] = useState(0);
  const loaded = useLoad(`experiment-preset:${presetId}:${refresh}`, (api) => api.preset(presetId));
  const preset = loaded.state === "ready" ? loaded.value : undefined;
  const entries = preset !== undefined && Object.hasOwn(preset, "versions") ? preset.versions : [];
  const versions = new Set<number>(version === undefined ? [] : [version]);
  for (const entry of entries) {
    if (Object.hasOwn(entry, "version")) versions.add(entry.version);
  }
  return (
    <div>
      <label className="preset-field">
        <span>Agent version</span>
        <select className="preset-select" data-testid="experiment-preset-version" value={version ?? ""}
          onChange={(event) => onChange(event.target.value === "" ? undefined : Number(event.target.value))}>
          <option value="">Active version (default)</option>
          {[...versions].sort((a, b) => a - b).map((number) => <option key={number} value={number}>{`v${number}`}</option>)}
        </select>
      </label>
      <p className="quiet">A chosen version stays pinned for these tests. The active agent is not changed.</p>
      {loaded.state === "loading" && <p role="status">Loading agent versions…</p>}
      {loaded.state === "failed" && <p role="status">Could not load agent versions. The active version is still usable; any pinned choice is kept.</p>}
      <button type="button" className="link-button" data-testid="experiment-preset-versions-refresh" onClick={() => setRefresh(refresh + 1)}>Refresh agent versions</button>
    </div>
  );
}
