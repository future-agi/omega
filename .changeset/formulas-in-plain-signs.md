---
"@omega/cli": patch
---

Fixed: a formula in an answer reads as a person would type it, `(2 + 4 + 6) / 3 = 4`, and no longer as its code, `\[ \frac{2+4+6}{3}=4 \]`, in the full screen and in the line chat. The stored answer and `/copy` keep the code.
