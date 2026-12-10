export const CAMPAIGN_ID_ENV = "TUI_SIM_CAMPAIGN_ID";
export const CAMPAIGN_ID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export function requireCampaignId(value, label = "campaign id") {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!CAMPAIGN_ID_PATTERN.test(normalized)) {
    throw new Error(`${label} must be a cryptographically random UUIDv4`);
  }
  return normalized;
}
