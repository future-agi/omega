import { AIMessage } from "@langchain/core/messages";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";

// Two nodes and no model: each node appends a constant assistant message to the conversation.
const draft = async (state: typeof MessagesAnnotation.State) => ({
  messages: [new AIMessage(`drafted a reply to ${state.messages.length} message(s)`)],
});
const finish = async () => ({ messages: [new AIMessage("finished")] });

export const graph = new StateGraph(MessagesAnnotation)
  .addNode("draft", draft)
  .addNode("finish", finish)
  .addEdge(START, "draft")
  .addEdge("draft", "finish")
  .addEdge("finish", END)
  .compile();
