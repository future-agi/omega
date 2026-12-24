---
"@omega/memory": patch
---

Fixed: A conversation gives its facts also when the id of the conversation, a participant, a session or a turn is a long run of digits. Before, an id that looks like a card or phone number was taken for personal data: the facts were dropped on ingestion, stored with a masked id by `put`, and a restore or import of a record with such a fact was refused. The words of a fact are checked as before, and so is a key or an email address used as an id. A fact stored with a masked id stays as it is, and a fact that was dropped comes when the conversation is ingested again.
