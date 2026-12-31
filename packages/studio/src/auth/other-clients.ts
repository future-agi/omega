// What omega dev answers a caller it does not take: another host name, another web page, or a client of LangGraph's own API. One
// concern: the refusal says what works instead. The words hold nothing of the project and no key, because a stranger can read them.

const LANGGRAPH = /^\/(?:assistants|threads|runs|store)(?:\/|$)/;

/** For a path of LangGraph's API, which omega serve answers and omega dev does not, with the right key too. */
export function langGraphClientRefusal(pathname: string): string | undefined {
  if (!LANGGRAPH.test(pathname)) return undefined;
  return (
    "omega dev does not answer LangGraph clients, whatever key they send. Stop it, run " +
    "omega serve --token-file .omega/serve/token --create-token-file in this project, and give the client the address that it prints " +
    "and the token in that file as its API key."
  );
}

/** After "Host ... is not this local server": the two ways to use Studio from another computer. */
export function otherHostWays(port: number | undefined): string {
  const own = port ?? "<port>";
  return (
    `Studio answers only as 127.0.0.1 or localhost, on the computer it runs on. From another one, run ssh -L ${own}:127.0.0.1:${own} <this computer> ` +
    `there and open http://127.0.0.1:${own}, or start omega dev with --tunnel.`
  );
}

/** After "Origin ... is not this local server or an allowed origin": the flag, with the origin only when it is a plain web address. */
export function otherOriginWay(origin: string): string {
  const named = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(origin) ? origin : "<its address>";
  return `To let a page of yours there call Studio, start omega dev with --allow-origin ${named}; it still needs Studio's key.`;
}
