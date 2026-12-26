/**
 * For where a rule holds. The model says it; this is only a net under it: a rule whose own sentence names this project never goes into all the
 * others. It makes a place smaller and never larger, and the line under the answer names the place that was taken.
 */

const words = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
const pattern = (source: string): RegExp => new RegExp(source.normalize("NFKC"), "u");

const THIS_PROJECT = pattern(
  "(?:^| )(?:" +
    [
      "this (?:project|repo|repository|folder|directory|codebase|workspace)",
      "dies(?:em|es|er|en|e) (?:projekt|repo|repository|ordner|verzeichnis)",
      "ce (?:projet|dépôt|repo|dossier|répertoire)",
      "este (?:proyecto|repositorio|repo)|esta carpeta",
      "n?es[ts]e (?:projeto|repositório|repo)|n?es[ts]a pasta",
      "quest[oa] (?:progetto|repository|repo|cartella)",
      "(?:dit|deze) (?:project|repo|repository|map)",
      "(?:tym|tego|ten) (?:projekcie|projektu|projekt|repozytorium|folderze|katalogu)",
      "(?:этом|этого|этот|эта|этой) (?:проект|репозитори|папк)\\p{L}*",
      "bu (?:proje|depo|klasör)\\p{L}*",
      "इस (?:प्रोजेक्ट|परियोजना|फ़ोल्डर)",
    ].join("|") +
    ")(?: |$)|この(?:プロジェクト|リポジトリ|フォルダ)|(?:[这這][个個]?|本)(?:项目|項目|專案|仓库|倉庫|文件夹|資料夾|目录)|이 (?:프로젝트|저장소|폴더)",
);
/** "Not only in this project", "in every chat, also in this folder": there the model's word stands. */
const EVERYWHERE = pattern(
  "(?:^| )(?:(?:every|all|each|any|jede\\p{L}*|alle\\p{L}*|chaque|tous|toutes|cada|todos|todas|ogni|tutti|tutte|elke|każd\\p{L}*|кажд\\p{L}*|все\\p{L}*|her|हर|सभी) " +
    "(?:(?:my|our|other|mein\\p{L}*|unser\\p{L}*|ander\\p{L}*|mes|mis|meus|miei|мои\\p{L}*) )?(?:chat|project|projekt|projet|proyecto|projeto|progett|repo|folder|ordner|чат|проект|proje|sohbet|चैट|प्रोजेक्ट)|" +
    "(?:not only|not just|nicht nur|pas seulement|no sólo|no solo|não só|non solo|niet alleen|не только) )" +
    "|(?:すべて|全て|どの|所有|每[个個]?|모든).{0,6}(?:チャット|プロジェクト|聊天|对话|对話|项目|項目|채팅|프로젝트)",
);

/** The model's answer, or this project where one of the texts names it: the rule, its whole sentence, and what leads to it. */
export const placedRule = <Kind extends string>(
  kind: Kind,
  ...texts: readonly (string | undefined)[]
): Kind | "this-project" => {
  if (kind !== "every-chat") return kind;
  const said = texts.map((text) => words(text ?? ""));
  const isHere =
    said.some((text) => THIS_PROJECT.test(text)) && !said.some((text) => EVERYWHERE.test(text));
  return isHere ? "this-project" : kind;
};
