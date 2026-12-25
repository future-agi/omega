---
"@omega/core": minor
"@omega/sdk": minor
"@omega/cli": minor
---

Added: 3-lead consensus, abstention/refusal consensus guard, and silent reasoning effort-drop detection in `DualFamilyTribunalOrchestrator`; `fallbackModel`, `tribunal`, `preMutationVerifier`, and `apex` options in `createOmega()` (`@omega/core/framework` and `@omega/sdk`); and `--tribunal`, `--fallback-model`, `/tribunal`, `/fallback`, `statusTribunalTag`, and `PolicyPreMutationVerifier` approval/confirmation wiring in `@omega/cli`.

<!-- api-compatible: @omega/core#DualFamilyTribunalOptions.fallbackTribunal - widened optional property to accept explicit undefined under exactOptionalPropertyTypes -->
<!-- api-compatible: @omega/core#DualFamilyTribunalResult.rescuedRefusalFrom - widened union with "lead_c" only when optional 3rd lead is configured -->
<!-- api-compatible: @omega/core#DualFamilyTribunalResult.tribunal - widened optional property to accept explicit undefined -->
<!-- api-compatible: @omega/core#DualFamilyTribunalResult.abstentionBlockedConsensus - always populated by DualFamilyTribunalOrchestrator.solve() -->
<!-- api-compatible: @omega/core#TribunalRoute - widened union with "lead_c_fallback" only when optional 3rd lead is configured -->
<!-- api-compatible: @omega/core#buildTribunalUserPrompt - added optional 5th parameter leadC; all existing 3- and 4-arg callers stay identical -->
<!-- api-compatible: @omega/sdk#PUBLIC_SDK_VALUE_EXPORTS - additive-only readonly tuple of public SDK value exports -->
