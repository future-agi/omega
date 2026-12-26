---
"@omega/cli": patch
---

Changed: two rows at the bottom of the full-screen chat always say what Omega may do, what runs and how much context is left, such as "asks first · npm run dev, 12m · 62% context left", and below it the folder, the branch, the model and what the chat has cost. They stay while Omega works and while a question or a list is open. In a narrow window a name becomes a number, a window below 22 rows has one row, and `/statusline off` hides them, except when Omega rarely asks (full access). Before, the level was shown only for full access, the context only from 70 percent on, and what ran in the background was hidden exactly while Omega worked. The row with the keys below the input is gone; the keys work as before. Notices about a chat that fills up say what is left too: "9% context left".
