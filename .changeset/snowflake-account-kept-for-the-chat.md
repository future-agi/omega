---
"@omega/cli": patch
---

Fixed: a chat with Snowflake Cortex uses the account you signed in with. After `omega login snowflake-cortex --oauth --account <name>` the chat still said that a Snowflake account is required, unless `SNOWFLAKE_ACCOUNT` was set as well. The sign-in no longer starts by asking for the account that you just gave.
