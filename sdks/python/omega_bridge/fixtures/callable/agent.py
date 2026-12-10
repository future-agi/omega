def answer(request):
    users = [turn["content"] for turn in request["history"] if turn["role"] == "user"]
    return {"first": users[0] if users else request["input"], "current": request["input"]}
