import { ClaudeError } from "../claude/client.ts";
import type { Logger } from "../log.ts";
import type { OutletRow } from "../store/store.ts";
import { oneSpelling, outletsNamedIn } from "./names.ts";
import type { OutletsInput } from "./prompts.ts";

/** Words for a page or for several, in the spelling of `oneSpelling`. They may ask for «both pages». */
const SPEAKS_OF_PAGES = /منص(?:ه|ت|ات)|صفح(?:ه|ت|ات)|\b(?:pages?|outlets?|platforms?)\b/;

interface Asking {
  /** The outlets there are. */
  outlets: readonly OutletRow[];
  /** The one the place belongs to, where it belongs to one. */
  home?: number | undefined;
  /** Asks the model. A ClaudeError says that it could not be asked. */
  ask(input: OutletsInput): Promise<{ outlets: number[] }>;
  log: Logger;
}

const listed = (outlets: readonly OutletRow[]): OutletsInput["outlets"] =>
  outlets.map(({ id, profile: { name, aliases } }) => ({ id, name, aliases }));

/**
 * The outlets a request is for, by its words first and then by where it was asked for. None:
 * nobody can tell, and the editor is asked. A name in the text is found by the program; whether
 * the work is asked for that outlet, or the news speaks of it, the model says.
 */
export async function whichOutlets(text: string, { outlets, home, ask, log }: Asking): Promise<number[]> {
  const all = listed(outlets);
  const fallback = home === undefined ? [] : [home];
  const named = outletsNamedIn(text, all);
  const elsewhere = named.some((id) => id !== home);
  if (!elsewhere && !SPEAKS_OF_PAGES.test(oneSpelling(text))) return fallback;
  try {
    const { outlets: meant } = await ask({ text, outlets: all });
    const known = all.map(({ id }) => id).filter((id) => meant.includes(id));
    return known.length > 0 ? known : fallback;
  } catch (error) {
    if (!(error instanceof ClaudeError)) throw error;
    log.warn("the model could not say which outlet a request is for", { error });
    return elsewhere ? [] : fallback;
  }
}

/** The one outlet an answer is the bare name of. Undefined where it says anything beside it. */
export function outletCalled(text: string, outlets: readonly OutletRow[]): number | undefined {
  const words = oneSpelling(text).split(" ").length;
  return listed(outlets).find(({ id, name, aliases }) =>
    [name, ...aliases].some(
      (one) =>
        oneSpelling(one).split(" ").length === words &&
        outletsNamedIn(text, [{ id, name: one, aliases: [] }]).length === 1,
    ),
  )?.id;
}

/** The outlets an answer to «which one?» names, in whatever words. None: it names none. */
export async function outletsAnswered(text: string, { outlets, ask, log }: Asking): Promise<number[]> {
  const all = listed(outlets);
  try {
    const { outlets: meant } = await ask({ text, outlets: all, asked: true });
    return all.map(({ id }) => id).filter((id) => meant.includes(id));
  } catch (error) {
    if (!(error instanceof ClaudeError)) throw error;
    log.warn("the model could not say which outlet an answer names", { error });
    // One name is taken at its word; of several some may have been excluded.
    const named = outletsNamedIn(text, all);
    return named.length === 1 ? named : [];
  }
}
