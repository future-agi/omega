// The keys a hint names, by platform: one concern. A Mac sends with ⌘↵; other platforms with Ctrl+Enter.

/** Whether `platform` (navigator.platform) is a Mac, an iPhone or an iPad. */
export function isApplePlatform(platform: string | undefined): boolean {
  return platform !== undefined && /mac|iphone|ipad/i.test(platform);
}

/** The keys that send from a field: ["⌘", "↵"] on a Mac, ["Ctrl", "↵"] elsewhere. */
export function sendKeyLabels(platform: string | undefined = typeof navigator === "undefined" ? undefined : navigator.platform): readonly [string, string] {
  return isApplePlatform(platform) ? ["⌘", "↵"] : ["Ctrl", "↵"];
}

/** The command key a hint names with another key (⌘↑, Ctrl+↑): "⌘" on a Mac, "Ctrl" elsewhere, as the send hint names it. */
export function commandKeyLabel(platform: string | undefined = typeof navigator === "undefined" ? undefined : navigator.platform): string {
  return sendKeyLabels(platform)[0];
}
