---
"@omega/core": minor
---

Fixed: the links of a made site lead to its sections. The `site` engine asks the model for links by name (`#features`, `#contact`), but it wrote the sections with numbers only, so a press on the menu or on a button did nothing. Each section now has the name that its links use. The model is asked for a name of every section, and a section spec has the new optional field `id` for it. A name is made safe for an address (small letters and digits, joined by `-`), and a name that two sections have gets a number on the second one. A link whose name no section has opens the page of that name, or goes to the section that its words fit best, or else to the call to action or the footer. A button never points at the section it stands in. A link to a section of another page of the site opens that page first. Addresses outside the site stay as they are.

Upgrade: nothing to change in your code. A page that you saved as HTML keeps its dead links; draw it again from its saved spec with `renderSiteHtml` to repair them. The ids of the drawn sections change with this: where your own CSS or script reads `#sec-0-1` of a drawn page, give the section an `id` and read that one.
