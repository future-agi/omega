// The CLI release bundle's stand-in for ./bundle.ts. It imports no bundler library: packages/cli/scripts/bundle.mjs swaps it in for
// @omega/studio's dist/ui/bundle.js, so the bundle ships no code that starts or resolves other code at a name the project
// can influence. Every ui entry answers one plain error; `omega dev` from a clone builds the components.
import type { JsonObject, StudioEntryUi, StudioUiBuildError } from "@omega/studio-protocol";

export interface BundleProjectUiOptions {
  readonly projectRoot: string;
  readonly ui: Readonly<Record<string, string>>;
  readonly uiConfig: JsonObject;
}

const FILE_CAP = 120;
const printable = (text: string): string => {
  const plain = text.replace(/[^\x20-\x7e]/gu, "?");
  return plain.length > FILE_CAP ? `${plain.slice(0, FILE_CAP)}…` : plain;
};

/** Same signature as ./bundle.ts: no bundle, and one error per ui entry saying what to do. */
export async function bundleProjectUi(options: BundleProjectUiOptions): Promise<StudioEntryUi> {
  const errors: StudioUiBuildError[] = Object.entries(options.ui).map(([name, file]) => ({
    name, file, message: `${printable(file)}: Generative UI components build in omega dev from a clone; this CLI install does not include the UI bundler.`
  }));
  return { bundles: [], errors };
}
