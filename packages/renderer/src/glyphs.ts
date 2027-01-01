import type { CDPSession, Page } from "playwright";

/**
 * Text that a font of the machine drew, because the brand's fonts lack its characters.
 * Such text looks different on every machine, so a picture holding it is not delivered.
 */
export interface GlyphIssue {
  /** The field the text belongs to. Absent for text written in the template itself. */
  field?: string;
  /** The characters the brand's fonts lack, as typed, in the order they appear. */
  characters: string[];
  /** The machine's fonts that drew them instead. */
  drawnWith: string[];
}

/** A node of the page, as the browser's inspector describes it. */
interface TreeNode {
  nodeId: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  attributes?: string[];
  children?: TreeNode[];
}

interface TextHolder {
  nodeId: number;
  field: string | undefined;
  /** The text the element holds itself, without that of its child elements. */
  text: string;
}

const ELEMENT = 1;
const TEXT = 3;
const PROBE = "data-rs-glyph-probe";
/** What decides which font draws a character. The probe copies it from the element. */
const FONT_PROPERTIES = ["fontFamily", "fontWeight", "fontStyle", "fontStretch", "fontSize", "textTransform"];

function attribute(node: TreeNode, name: string): string | undefined {
  const list = node.attributes ?? [];
  for (let i = 0; i < list.length; i += 2) if (list[i] === name) return list[i + 1];
  return undefined;
}

function findBody(node: TreeNode): TreeNode | undefined {
  if (node.nodeName === "BODY") return node;
  for (const child of node.children ?? []) {
    const found = findBody(child);
    if (found) return found;
  }
  return undefined;
}

/** Every element that holds text of its own, with the field that text belongs to. */
function textHolders(node: TreeNode, field: string | undefined, found: TextHolder[] = []): TextHolder[] {
  if (node.nodeType !== ELEMENT || node.nodeName === "SCRIPT" || node.nodeName === "STYLE") return found;
  // The copies the runtime draws a moving text's lines with: the text itself is still there.
  // And the subtitles, whose characters stand once more in elements that say so.
  if (["rs-lines", "rs-cues"].includes(attribute(node, "class") ?? "")) return found;
  const own = attribute(node, "data-field") ?? attribute(node, "data-glyphs-of") ?? field;
  const text = (node.children ?? [])
    .filter((child) => child.nodeType === TEXT)
    .map((child) => child.nodeValue)
    .join("");
  if (text.trim() !== "") found.push({ nodeId: node.nodeId, field: own, text });
  for (const child of node.children ?? []) textHolders(child, own, found);
  return found;
}

/** The fonts of the machine among those that drew the element's own text. */
async function machineFonts(cdp: CDPSession, nodeId: number): Promise<string[]> {
  const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
  return [...new Set(fonts.filter((f) => !f.isCustomFont && f.glyphCount > 0).map((f) => f.familyName))];
}

/** Spaces, and marks that steer the text and have no shape of their own: direction marks, joiners. */
const SHAPELESS = /^[\p{Default_Ignorable_Code_Point}\p{White_Space}]+$/u;

/**
 * The parts of a text a reader sees as single characters, each once. Spaces and shapeless
 * marks are left out: whichever font is asked for them, nothing is drawn.
 */
function characters(text: string): string[] {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  return [...new Set([...segments].map((s) => s.segment))].filter((c) => !SHAPELESS.test(c));
}

/**
 * Tells which characters of an element's text its fonts lack, by drawing each one alone,
 * out of sight, in the element's font, and asking which font drew it.
 */
async function lackedCharacters(
  cdp: CDPSession,
  rootId: number,
  holder: TextHolder,
  candidates: string[],
): Promise<string[]> {
  const { object } = await cdp.send("DOM.resolveNode", { nodeId: holder.nodeId });
  if (!object.objectId) return [];
  try {
    await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function (attribute, properties, characters) {
        const style = getComputedStyle(this);
        const box = document.createElement("div");
        box.setAttribute(attribute, "");
        box.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;white-space:pre;pointer-events:none";
        for (const property of properties) box.style[property] = style[property];
        for (const character of characters) {
          const span = document.createElement("span");
          span.textContent = character;
          box.append(span);
        }
        document.body.append(box);
        // The fonts of a text are known once it is laid out.
        void box.offsetHeight;
      }`,
      arguments: [{ value: PROBE }, { value: FONT_PROPERTIES }, { value: candidates }],
    });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
      nodeId: rootId,
      selector: `[${PROBE}] > span`,
    });
    const lacked: string[] = [];
    for (const [index, nodeId] of nodeIds.entries()) {
      const character = candidates[index];
      if (character !== undefined && (await machineFonts(cdp, nodeId)).length > 0) lacked.push(character);
    }
    return lacked;
  } finally {
    await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function (attribute) {
        for (const box of document.querySelectorAll("[" + attribute + "]")) box.remove();
      }`,
      arguments: [{ value: PROBE }],
    });
  }
}

/**
 * Lists the text on a ready page that a font of the machine drew. An empty list means
 * every character came from the fonts the page was given: the same picture on any machine.
 */
export async function findMissingGlyphs(page: Page): Promise<GlyphIssue[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    // The fonts of a text are known once it is laid out.
    await cdp.send("Runtime.evaluate", { expression: "void document.body.offsetHeight" });
    const { root } = (await cdp.send("DOM.getDocument", { depth: -1 })) as unknown as { root: TreeNode };
    const body = findBody(root);
    if (!body) return [];

    const issues: GlyphIssue[] = [];
    for (const holder of textHolders(body, undefined)) {
      const drawnWith = await machineFonts(cdp, holder.nodeId);
      if (drawnWith.length === 0) continue;
      const lacked = await lackedCharacters(cdp, root.nodeId, holder, characters(holder.text));
      // A font of the machine that was asked only for a space or a shapeless mark drew nothing.
      if (lacked.length === 0) continue;
      // One entry for each field, and one for all the template's own text.
      const known = issues.find((issue) => issue.field === holder.field);
      if (known) {
        known.characters = [...new Set([...known.characters, ...lacked])];
        known.drawnWith = [...new Set([...known.drawnWith, ...drawnWith])];
      } else {
        issues.push({
          ...(holder.field === undefined ? {} : { field: holder.field }),
          characters: lacked,
          drawnWith,
        });
      }
    }
    return issues;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Says what is missing in words a person can act on. */
export function describeGlyphIssues(issues: GlyphIssue[]): string {
  return issues
    .map((issue) => {
      const where = issue.field ?? "the template's own text";
      const what = issue.characters.map((c) => `"${c}"`).join(", ");
      return `${where}: ${what} (drawn with ${issue.drawnWith.join(", ")})`;
    })
    .join("; ");
}
