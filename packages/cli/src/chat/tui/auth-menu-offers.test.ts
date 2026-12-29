import { describe, expect, it } from "vitest";
import {
  OAUTH_PROVIDER_MENU_ENTRIES,
  oauthMethodToVendor,
  providerSignInMethods,
  vendorToOAuthMethod,
} from "./auth-menu-offers.js";

describe("Azure CLI sign-in menu", () => {
  it("offers Azure OpenAI / AI Services through the official Azure CLI path", () => {
    expect(vendorToOAuthMethod("azure")).toBe("oauth-azure");
    expect(oauthMethodToVendor("oauth-azure")).toBe("azure");
    expect(OAUTH_PROVIDER_MENU_ENTRIES).toContainEqual(
      expect.objectContaining({
        vendor: "azure",
        method: "oauth-azure",
        label: "Azure OpenAI / AI Services (Azure CLI)",
      }),
    );
    expect(providerSignInMethods("azure")).toContainEqual(
      expect.objectContaining({
        kind: "oauth",
        command: "omega auth login --azure --reuse",
      }),
    );
  });
});

describe("what the list says of a sign-in", () => {
  it("names ChatGPT a best effort, and GitHub Copilot not", () => {
    const connection = (vendor: string) =>
      OAUTH_PROVIDER_MENU_ENTRIES.find((entry) => entry.vendor === vendor)?.coverage.connection;
    expect(connection("openai")).toBe("direct OAuth, best effort");
    expect(connection("github-copilot")).toBe("direct OAuth");
  });
});
