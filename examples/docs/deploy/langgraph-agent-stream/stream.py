import asyncio
import os

from langgraph_sdk import get_client


async def main() -> None:
    client = get_client(url=os.environ["OMEGA_URL"], api_key=os.environ["OMEGA_TOKEN"])
    assistant = os.environ.get("OMEGA_ASSISTANT", "support")
    thread = await client.threads.create()
    async for part in client.runs.stream(
        thread["thread_id"],
        assistant,
        input={"messages": [{"role": "user", "content": "hello"}]},
        stream_mode="messages-tuple",
    ):
        if part.event == "messages":
            chunk, _metadata = part.data
            print(chunk["content"], end="", flush=True)
    print()
    state = await client.threads.get_state(thread["thread_id"])
    for message in state["values"]["messages"]:
        print(message["type"], message["content"])


asyncio.run(main())
