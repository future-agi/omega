---
"@omega/studio-ui": patch
---

Fixed: when a step runs a graph of its own once for each item of a list, the address of Studio's page says which item is shown. After a reload, or in a link you sent, the last item stood there instead, with nothing that said so. The line above the map names the item at every depth below that step, for example "Each parcel, item 2 of 3".
