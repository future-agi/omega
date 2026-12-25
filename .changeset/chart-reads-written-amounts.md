---
"@omega/core": patch
---

Fixed: a generated chart reads more amounts as they were written. "Rs. 4,750" and "Fr.4,750" are 4750 (they became 0.475), "0,750" is 0.75 (it became 750), "(640)" and an amount with a real minus sign are negative (they became positive), and "3.456.789" is a number. "3.850 €" can mean 3.85 or 3850: when another amount of the chart shows the decimal mark, that decides. When none does, 3.85 is drawn as before, and the dashboard names the second meaning under its title. "3,850" stays 3850, and next to a decimal comma its second meaning is named too.

Upgrade: nothing to do. Dashboards you saved keep their numbers. If you make one again, look at amounts in brackets: a whole amount in brackets counts as a minus now, as in accounting. Give an amount as a plain number to leave no doubt.
