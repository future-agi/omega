export function chooseAssistantContent(runtimeContent: string, completedContent: string): string {
  if (completedContent.length === 0) {
    return runtimeContent;
  }
  if (runtimeContent.length === 0 || completedContent.length > runtimeContent.length) {
    return completedContent;
  }
  return runtimeContent;
}
