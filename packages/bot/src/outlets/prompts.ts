import type { OutletProfile } from "./profile.ts";

/** What a model writes for an outlet: what stands on a design, or the posts that go with it. */
export type OutletTask = "design" | "posts";

const quoted = (words: readonly string[]): string => words.map((word) => `"${word}"`).join(", ");
const languageName = (tag: string): string =>
  new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;

/**
 * What an outlet holds to, as a model is told it. Empty for an outlet that sets nothing of
 * this. What the program sees to itself (the logo, the sizes, the signature) is not asked for.
 */
export function outletInWords(profile: OutletProfile, task: OutletTask): string {
  const { name, language, headlineMax, sourceRequired, banned, templates, notes, style } = profile;
  const design = task === "design";
  const rules: string[] = [];
  if (language !== null) {
    rules.push(
      `Language: every text is written in ${languageName(language)} (${language}), whatever language the editor writes in. A text in another language is translated faithfully: nothing is added and no fact is left out.${
        design
          ? " `language` in your answer still names the language of the editor's own text. What you say to the editor stays in the editor's language."
          : ""
      }`,
    );
  }
  if (design && headlineMax !== null) {
    rules.push(
      `Headline: at most ${headlineMax} characters, counted together with the field that continues it.`,
    );
  }
  if (design && sourceRequired) {
    rules.push(
      "Source: its posts say where the story comes from. When the editor's text names the source, write it in the template's source field. When it names none, leave that field out and the editor is told: never make one up.",
    );
  }
  if (banned.length > 0) {
    rules.push(
      `Words it never uses, in any form: ${quoted(banned)}. Say the same with other words, as plainly and without changing the meaning.`,
    );
  }
  if (design && templates.length > 0) {
    rules.push(
      `Templates it works in: ${quoted(templates)}. Leave them only when the editor asks for another one.`,
    );
  }
  if (style !== "") rules.push(`How it writes:\n${style}`);
  if (notes !== "") rules.push(`What else it holds to:\n${notes}`);
  const end = [profile.signature, profile.hashtags.join(" ")].filter((part) => part !== "");
  if (!design && end.length > 0) {
    rules.push(
      `The program ends every post with this itself. Do not write it, and leave its words out of your text:\n${end.join("\n")}`,
    );
  }
  return rules.length === 0 ? "" : [`Its name: ${name}`, ...rules].join("\n\n");
}
