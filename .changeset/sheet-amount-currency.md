---
"@omega/core": patch
---

Changed: an amount in a sheet shows the currency and the decimals of its column, the same in the preview and in the XLSX file. The file wrote "$" for every currency, and Excel did not even use that format because the file did not say where its formats are. The unit can be the sign, the code or the name of a currency: "€", "EUR" or "Euro". A column without `unit`, or with one that begins with "per" or "/" such as "per seat", takes the currency that its cells are written with; without `unit` and without a currency in the cells it shows none. Every other unit, such as "million" or "cents", is shown as it was given, now with a space between its letters and the amount. An amount column shows cents when an amount has cents. A unit on a number column, such as "kg", is shown too; "%" is not, because "8%" is 0.08 there. A unit without a letter or a currency sign, such as "-", is not shown, because "-10" reads as minus ten. A unit is shown up to its 40th character.

Upgrade: set `unit: "$"` on a currency column that relied on the dollar sign it got without a unit. Set `decimals: 0` to keep whole amounts in a column that has cents.
