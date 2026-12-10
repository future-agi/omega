const SCOPES = ["personal", "team", "groupChat"] as const;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const APP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Semver core without leading zeros; the v1.17 schema caps version at 256 characters.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function requirePattern(value: string, pattern: RegExp, field: string): void {
  // Compare the whole match: JavaScript's $ also accepts a position before a final newline.
  if (typeof value !== "string" || pattern.exec(value)?.[0] !== value) throw new TypeError(`Invalid Teams ${field}`);
}

function httpsUrl(value: string, field: string): URL {
  try {
    // The v1.17 httpsUrl definition caps URLs at 2048 characters; never truncate a URL.
    if (typeof value !== "string" || value.length > 2048) throw new TypeError();
    const url = new URL(value), authority = /^https:\/\/([^/?#\\]+)/i.exec(value)?.[1];
    if (!authority || authority.includes("@") || /[\\\u0000- \u007f-\u009f]/.test(value) ||
      url.protocol !== "https:" || !url.host) throw new TypeError();
    return url;
  } catch { throw new TypeError(`Invalid Teams ${field}`); }
}

function teamsBaseUrl(value: string): { baseUrl: string; host: string } {
  const url = httpsUrl(value, "base URL");
  if (/[?#]/.test(value)) throw new TypeError("Invalid Teams base URL");
  return { baseUrl: value.replace(/\/$/, ""), host: url.host };
}

function displayText(value: string, limit: number): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")).slice(0, limit).join("");
}

/** Generate one agent's Teams app package manifest without credentials or network access. */
export function teamsAppManifest(input: {
  appId: string;
  baseUrl: string;
  entryId: string;
  name: string;
  description?: string;
  developer: { name: string; websiteUrl: string; privacyUrl: string; termsOfUseUrl: string };
  version?: string;
  scopes?: ReadonlyArray<"personal" | "team" | "groupChat">;
}): Record<string, unknown> {
  requirePattern(input.appId, APP_ID, "app ID");
  requirePattern(input.entryId, ENTRY_ID, "entry ID");
  const { host } = teamsBaseUrl(input.baseUrl), version = input.version ?? "1.0.0";
  requirePattern(version, VERSION, "version");
  if (version.length > 256) throw new TypeError("Invalid Teams version");
  for (const field of ["websiteUrl", "privacyUrl", "termsOfUseUrl"] as const) httpsUrl(input.developer[field], `developer ${field}`);
  const description = input.description ?? input.name, scopes = input.scopes ?? SCOPES;
  return {
    $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json",
    manifestVersion: "1.17",
    version,
    id: input.appId,
    developer: {
      name: displayText(input.developer.name, 32),
      websiteUrl: input.developer.websiteUrl,
      privacyUrl: input.developer.privacyUrl,
      termsOfUseUrl: input.developer.termsOfUseUrl
    },
    name: { short: displayText(input.name, 30), full: displayText(input.name, 100) },
    description: { short: displayText(description, 80), full: displayText(description, 4000) },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: "#FFFFFF",
    bots: [{ botId: input.appId, scopes: SCOPES.filter(scope => scopes.includes(scope)), supportsFiles: false, isNotificationOnly: false }],
    permissions: ["identity", "messageTeamMembers"],
    validDomains: [host]
  };
}

/** Configure this URL separately as the Azure Bot messaging endpoint, not in manifest.json. */
export function teamsMessagingEndpoint(baseUrl: string, entryId: string): string {
  requirePattern(entryId, ENTRY_ID, "entry ID");
  return `${teamsBaseUrl(baseUrl).baseUrl}/channels/teams/${entryId}`;
}
