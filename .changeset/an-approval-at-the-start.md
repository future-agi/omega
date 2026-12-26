---
"@omega/core": patch
---

Fixed: an approval with no step before it can be given when another step of the graph has finished meanwhile: a tool or an agent beside it, another approval, or a `wait` that was answered first. It was refused with "Approval decision does not match the current gate arguments", and the run stayed waiting for good. A `wait` in the same place went on with the output of the other step as its input; now both keep the input they were asked with. An approval with an `input` of its own, or behind another step, was not affected. Runs that wait now can go on.
