/**
 * "I want to use another model": who writes that, and nothing else, looks for the list of `/model`. Beside other words it is a
 * message, because a project has models of its own ("use another model for the tests in shop.py").
 */
const POLITE = "(?:(?:please|ok|okay|hi|hey|hello|so|now)[, ]+)*";
const I_WANT =
  "(?:(?:i(?:'d| would)? (?:want|like|need|prefer)(?: you)? to|i (?:want|need)|can (?:i|we|you)|could (?:i|we|you)|may i|how (?:do|can|could) (?:i|we)|let(?:'s| us| me)|is it possible to)(?: please)? )?";
const CHANGE = "(?:switch(?: over)?(?: to)?|swap(?: to)?|change(?: to)?|pick|choose|select) ";
const WHICH = "(?:an?other|a different|some other|other|a new|a|the|my|your|this) ";
/** "Use the model" and "take this model" can answer a question of Omega about a model of the project. */
const USE_ANOTHER = "(?:use|try|take) (?:an?other|a different|some other|a new) ";
const MODELS = "(?:ai |language )?models?";
const HERE = "(?: (?:for this chat|in this chat|here|now|please|instead|then))*";
const END = "[ .!?…]*$";

const WISHES: readonly RegExp[] = [
  `${POLITE}${I_WANT}(?:please )?(?:${CHANGE}(?:${WHICH})?|${USE_ANOTHER})${MODELS}${HERE}${END}`,
  `${POLITE}(?:i (?:want|need) )?(?:an?other|a different|some other) ${MODELS}${HERE}${END}`,
  `${POLITE}(?:(?:show|list|see) (?:me )?|open )(?:the |all |your |my )?(?:list of )?(?:ai |language )?models${HERE}${END}`,
  `${POLITE}(?:which|what) (?:other )?models (?:can i (?:use|choose|pick)|are there|are available|do you have|does omega have)${HERE}${END}`,
].map((form) => new RegExp(`^${form}`, "iu"));

export function wantsAnotherModel(message: string): boolean {
  const words = message.trim().replace(/[’`]/gu, "'").replace(/\s+/gu, " ");
  return words.length <= 100 && WISHES.some((form) => form.test(words));
}
