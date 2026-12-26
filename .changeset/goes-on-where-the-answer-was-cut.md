---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a long answer reached the length limit of the model, Omega goes on where it stopped. Before, the model was asked for the next step or a short summary, so it often began its list again below the part that you had read already. The second look at the work reads all parts as one answer. This holds where the first part stands on your screen: in the full-screen chat, in the line chat and on the page of `omega web`. Scripts get what they got.
