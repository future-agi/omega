def label(ticket: str) -> str:
    text = ticket.lower()
    if "charged" in text or "invoice" in text:
        return "billing"
    if "email" in text:
        return "account"
    return "bug"
