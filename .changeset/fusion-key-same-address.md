---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the fusion model uses the main model's key when both are at the same service: the same scheme, host and port. A trailing slash or another path does not matter. At another service, and without `OMEGA_FUSION_API_KEY`, no key is sent. When that service answers 401 or 403, the fusion error names `OMEGA_FUSION_API_KEY`.

Upgrade: set `OMEGA_FUSION_API_KEY` when the fusion model is at another service (`OMEGA_FUSION_BASE_URL` has another scheme, host or port). Set `OMEGA_FUSION_BASE_URL` or `OMEGA_MODEL_BASE_URL` when you use `OMEGA_FUSION_MODEL`: there is no default address any more, and `createClthFusionProvider` throws without one.
