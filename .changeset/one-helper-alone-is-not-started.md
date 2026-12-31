---
"@omega/core": patch
---

Fixed: when a lead hands work to one helper only, `delegate_to_society` now says that the helper was not started, and the call counts as failed. Before, it looked like a success, and the lead could write that part itself and credit it to the helper.
