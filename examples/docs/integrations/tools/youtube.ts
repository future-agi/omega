// The YouTube page's example: an agent looks up a video with the YouTube tools and replies to a comment.
// The write runs only after the approval handler allows it.
import { createYouTubeTools, runAgent, type ToolApprovalHandler, type YouTubeFetch } from "@omega/core";

// Stands in for your review step: it allows comment replies and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "youtube_reply_to_comment"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only comment replies are allowed." };
};

export async function main(question: string, fetch?: YouTubeFetch) {
  const token = process.env.YOUTUBE_ACCESS_TOKEN;
  if (token === undefined) throw new Error("Set YOUTUBE_ACCESS_TOKEN to a Google OAuth 2.0 access token.");
  const tools = createYouTubeTools({
    token, // (1)
    ...(fetch === undefined ? {} : { fetch })
  });

  const result = await runAgent(
    {
      name: "Channel helper",
      instructions: "Look videos up with youtube_get_videos, then make the change the user asks for.",
      model: "openai:gpt-4o-mini",
      tools
    },
    question,
    { approveTool } // (1)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "done" : call.error}`); // (2)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  await main("Reply to comment Ugfixture01 on video abcdefghijk with a thank-you.");
}
