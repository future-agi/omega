---
"@omega/cli": patch
---

Changed: when the full-screen chat refuses a model's answer, the anonymous usage event `tui_provider_error` has the error class `answer_rejected`. Before, it was `other`, or another class when the reason held a word such as timeout. No new field is sent, and the event never holds text of the answer or the reason.
