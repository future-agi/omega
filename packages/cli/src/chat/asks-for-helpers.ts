/**
 * Whether a sentence of the person asks for helpers. Then a team that Omega starts for it needs no card. It decides about
 * nothing else, and Omega has to want the team first.
 *
 * A wrong yes costs money that nobody agreed to, and people write about agents, teams and `helpers` all day: in their
 * programs, their mails, their meetings. So only one shape counts. The sentence begins with the request ("use five agents",
 * "please let the team build it"), and right behind the helpers it ends, or says what they are to do. Everything else, in
 * any language, is asked on the card; that costs one key.
 */

/** A longer message holds text from somewhere else, and that text may speak of agents too. */
const LONGEST_MESSAGE = 1_500;

/** The sentence begins here, and not inside a quote. */
const BEGIN = String.raw`^[^\p{L}\p{N}"'“”„«‘’\x60]*(?:\d+[.)]\s+)?`;
const FIRST = String.raw`${BEGIN}(?:(?:hi|hey|hello|ok(?:ay)?|please|so|now|also|and|then|just|again|instead|next|finally)\b[\s,]*)*(?:(?:can|could|would|will|should)\s+(?:you|we)\s+(?:please\s+)?|(?:you|we)\s+(?:can|could|should|may)\s+|i\s+(?:want|would\s+like)\s+you\s+to\s+|let['’]s\s+)?`;
const NUMBER = String.raw`(?:\d[\d,.]*s?(?:\s*(?:or|to|-|–)\s*\d+)?(?:\s+of)?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|an?\s+(?:dozen|hundred|thousand|few|couple\s+of)|(?:dozens|hundreds|thousands)\s+of|several|multiple|many)`;
/** Between a number and "agents". With any other word they are somebody else: "three travel agents". */
const KIND = String.raw`(?:(?:of\s+your|independent|parallel|separate|different|more|ai)\s+){0,2}`;
const AGENTS = String.raw`(?:(?:sub|multi)[- ]?)?agents?`;
const COUNTED = String.raw`(?:as\s+)?${NUMBER}\s+${KIND}(?:${AGENTS}|helpers)`;
const THIS = String.raw`(?:it|this|that|these|those|them|everything|the\s+rest)`;
/** What a helper is told to do. */
const DO = String.raw`(?:do|check|compare|look|read|review|research|test|build|write|find|fix|solve|go\s+through|work\s+on|plan|collect|summari[sz]e|analy[sz]e|investigate|explore|implement|improve|refactor|translate|design|create|make|verify|search|tell|help|split|try|see)\b`;
/**
 * Here the request ends. In `agents.yaml` it does not, and behind a comma it has to go on with what is to be done: "use 2
 * agents, 3 customers and 5 tickets as test data" makes a list.
 */
const STOP = String.raw`(?:[.;!?](?![\p{L}\p{N}])|$)`;
const END = String.raw`(?:${STOP}|,\s*(?:(?:and|then|please|so|now)\b[\s,]*)*(?:$|one\s+(?:per|for|on)\b|${DO}))`;
/** Right behind the helpers. "Three agents in the CRM", "agents table", "a team and a channel" go on in another way. */
const BEHIND = String.raw`(?=\s*${END}|\s+(?:to|and)\s+${DO}|\s+(?:for|on|with)\s+${THIS}(?=\s*(?:[.,:;!?]|$)|\s+(?:and|to|please)\b)|\s+(?:at\s+(?:once|the\s+same\s+time)|in\s+parallel|please|as\s+you\s+need)\b)`;
const ON_THIS = String.raw`(?=\s+(?:for|on)\s+${THIS}\s*(?:[.,:;!?]|$))`;

const ENGLISH = [
  String.raw`(?:use|spin\s+up|launch|spawn|bring\s+in|send)\s+${COUNTED}\b${BEHIND}`,
  String.raw`(?:use|launch)\s+(?:parallel\s+|more\s+|your\s+)?${AGENTS}\b${BEHIND}`,
  String.raw`use\s+(?:your\s+helpers\b${BEHIND}|(?:some\s+|more\s+)?helpers\b${ON_THIS})`,
  String.raw`(?:let|have)\s+(?:${COUNTED}|your\s+(?:agents|helpers)|(?:a|the|your)\s+team\s+of\s+${NUMBER})\s+${DO}`,
  // Most teams that somebody lets do something are people: "let the team review it tomorrow"
  String.raw`(?:let|have)\s+(?:a|the|your)\s+team\s+${DO}(?:\s+and\s+${DO})?\s+${THIS}(?=\s*${STOP}|\s+and\s+${DO})`,
  String.raw`use\s+a\s+(?:multi[- ]?agent\s+)?team\b(?:\s+of\s+${NUMBER}(?:\s+${KIND}(?:${AGENTS}|helpers))?|\s+of\s+(?:${AGENTS}|helpers))?${BEHIND}`,
  String.raw`(?:make|form|set\s+up|put\s+together|get)\s+a\s+team\b(?:\s+of\s+${NUMBER})?(?:\s+(?:${AGENTS}|helpers))?${ON_THIS}`,
  String.raw`work\s+(?:with|as)\s+a\s+team\s+of\s+(?:${NUMBER}\s+)?${KIND}(?:${AGENTS}|helpers)\b`,
  String.raw`(?:do|try|work\s+on|handle|solve)\s+${THIS}\s+(?:in\s+parallel\s+)?with\s+(?:${COUNTED}|${AGENTS}|a\s+team(?:\s+of\s+(?:${AGENTS}|helpers))?)\b${BEHIND}`,
  String.raw`(?:split|divide|share)\s+${THIS}\s+(?:up\s+)?(?:between|among|across)\s+${COUNTED}\b${BEHIND}`,
  String.raw`${NUMBER}\s+${KIND}(?:agents|helpers)\b(?=,?\s+(?:please|one\s+(?:for|per|on))\b|\s+(?:for|on)\s+${THIS}\b)`,
  String.raw`(?:i['’]?d\s+like|i\s+(?:want|need))\s+${NUMBER}\s+${KIND}(?:agents|helpers)\b${ON_THIS}`,
  // "society" in the spellings of those who know it from Omega
  String.raw`(?:use|launch)\s+(?:a\s+|the\s+)?(?:swarm|soci\w*t\w*)\b(?=\s*${END}|\s+to\s+(?:fan\s+out|${DO})|\s+for\s+${THIS}\b)`,
].map((pattern) => new RegExp(FIRST + pattern, "iu"));

/**
 * The same shape in other languages: put to work, a number, agents, side by side at the beginning. Where a language says it
 * in many ways, the usual one stands here and the others get the card.
 */
const OTHERS = [
  // German, Dutch
  String.raw`(?:bitte\s+)?(?:nutze?|nimm|verwende|benutze|starte|lass)\s+(?:bitte\s+)?(?:\d+|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|mehrere)\s+(?:agenten|helfer)(?=\s*(?:[.!]|$)|,?\s+(?:und|um|dafür|dazu|daran)(?!\p{L}))`,
  String.raw`(?:gebruik|laat)\s+(?:\d+|twee|drie|vier|vijf|zes|zeven|acht|negen|tien)\s+agent(?:s|en)(?=\s*(?:[.!]|$)|,?\s+(?:en|om)\s)`,
  // French, Spanish, Portuguese, Italian
  String.raw`(?:utilise[rz]?|lance[rz]?)\s+(?:\d+|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|plusieurs)\s+agents(?=\s*(?:[.!]|$)|,?\s+(?:et|pour)\s)`,
  String.raw`(?:por\s+favor,?\s+)?(?:usa|use|utiliza|lanza)\s+(?:\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|varios)\s+agentes(?=\s*(?:[.!]|$)|,?\s+(?:y|para)\s)`,
  String.raw`(?:use|usa|utilize)\s+(?:\d+|dois|três|quatro|cinco|seis|sete|oito|nove|dez|vários)\s+agentes(?=\s*(?:[.!]|$)|,?\s+(?:e|para)\s)`,
  String.raw`(?:usa|utilizza|lancia)\s+(?:\d+|due|tre|quattro|cinque|sei|sette|otto|nove|dieci|più)\s+agenti(?=\s*(?:[.!]|$)|,?\s+(?:e|per)\s)`,
  // Polish, Russian, Turkish, Indonesian, Vietnamese
  String.raw`(?:użyj|uruchom)\s+(?:\d+|dwóch|trzech|czterech|pięciu|sześciu|siedmiu|ośmiu|dziewięciu|dziesięciu|kilku)\s+agentów(?=\s*(?:[.!]|$)|,?\s+(?:i|do|aby|żeby)\s)`,
  String.raw`(?:используй(?:те)?|запусти(?:те)?)\s+(?:\d+|дв[ау]х?|три|тр[её]х|четыре|пять|шесть|семь|восемь|девять|десять|несколько)\s+агент(?:а|ов)(?=\s*(?:[.!]|$)|,?\s+(?:и|чтобы)\s)`,
  String.raw`(?:\d+|iki|üç|dört|beş|altı|yedi|sekiz|dokuz|on)\s+ajan\s+(?:kullan|çalıştır)(?!m)`,
  String.raw`(?:gunakan|pakai|jalankan)\s+(?:\d+|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh)\s+agen(?=\s*(?:[.!]|$)|,?\s+(?:dan|untuk)\s)`,
  String.raw`(?:hãy\s+)?(?:dùng|sử dụng|chạy)\s+(?:\d+|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)\s+(?:tác nhân|agents?)(?=\s*(?:[.!]|$)|,?\s+(?:và|để)\s)`,
  // Hindi in its own letters and in Latin ones, Bengali, Urdu, Arabic
  String.raw`(?:[\d०-९]+|दो|तीन|चार|पाँच|पांच|छह|सात|आठ|नौ|दस)\s+एजेंट\s+(?:लगा|इस्तेमाल\s+कर|चला)`,
  String.raw`(?:\d+|do|teen|chaar|char|paanch|panch|dus)\s+agents?\s+(?:lagao|laga\s+(?:do|ke|kar)|use\s+kar|chalao)`,
  String.raw`(?:[\d০-৯]+|দুটি|তিনটি|চারটি|পাঁচটি|দশটি)\s+এজেন্ট\s+(?:ব্যবহার|লাগাও|চালাও)`,
  String.raw`(?:[\d۰-۹]+|دو|تین|چار|پانچ|دس)\s+ایجنٹ\s+(?:لگا|استعمال|چلا)`,
  String.raw`(?:استخدم|شغّ?ل)\s+(?:[\d٠-٩]+|ثلاثة|أربعة|خمسة|ستة|سبعة|ثمانية|تسعة|عشرة)\s+وكلاء(?=\s*(?:[.!]|$)|[,،]?\s+[لو])`,
  // Chinese, Japanese, Korean, Thai
  String.raw`(?:请|請)?(?:用|启动|啟動|派)\s*(?:\d+|[两兩二三四五六七八九十几幾]+)\s*[个個]\s*(?:智能体|智能體|代理|agent)(?!\s*(?:的|商|人))`,
  String.raw`エージェントを\s*(?:\d+|[二三四五六七八九十]+)\s*(?:つ|人|個|体)?\s*(?:使って|使い|起動)`,
  String.raw`에이전트(?:를)?\s*(?:\d+|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*(?:개|명)(?:를)?\s*(?:써서|써\s|사용해|투입해)`,
  String.raw`(?:ช่วย)?ใช้เอเจนต์\s*(?:\d+|สอง|สาม|สี่|ห้า|หก|เจ็ด|แปด|เก้า|สิบ)\s*ตัว`,
].map((pattern) => new RegExp(BEGIN + pattern, "iu"));

/** `asked` is the part of `sentence` before a word that rules something out in English. */
export function sentenceAsksForHelpers(asked: string, sentence: string): boolean {
  const found = ENGLISH.map((pattern) => pattern.exec(asked)).find((match) => match !== null);
  if (found !== undefined && found !== null) {
    // "Use two helpers instead of the long function" speaks of a program.
    if (/^\s*instead\b/iu.test(sentence.slice(asked.length))) return false;
    // "Can you use five agents to compare these?" asks; "Can you use agents?" wants to know.
    const behind = asked.slice(found.index + found[0].length).match(/\p{L}{2,}/gu) ?? [];
    return !/[?？]/u.test(sentence) || behind.length >= 2;
  }
  return sentence
    .split(/(?<=[。！？؟।])/u)
    .some((part) => !/[?？؟]/u.test(part) && OTHERS.some((pattern) => pattern.test(part)));
}

export function mayAskForHelpers(message: string): boolean {
  return message.length <= LONGEST_MESSAGE;
}
