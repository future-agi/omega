---
"@omega/core": minor
"@omega/cli": minor
---

Added: Amazon Bedrock takes every kind of AWS profile: IAM Identity Center (`aws sso login`), an assumed role, a web identity token and a `credential_process`. Temporary credentials are renewed before they end. `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` or the profile's `endpoint_url` names a VPC endpoint, and `listBedrockModels` lists the models an account can call.
