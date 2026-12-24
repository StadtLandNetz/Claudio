/** Test steps a person wrote into the description of a pull or merge request. */
export type Checklist = {
  /** One entry per step, wording untouched, the expected result on its own line. */
  criteria: string[];
  /** What the description says must be in place before the first step. */
  setup: string;
};

type Item = { ordered: boolean; box: boolean; indent: number; lines: string[] };
type Section = { title: string; level: number; path: Section[]; lists: Item[][]; text: { line: string; list: Item[] | null }[] };

const EXPECTED = /^(?:[-*+]\s+)?[*_]*(?:erwartet(?:es ergebnis)?|expected(?: results?)?)[*_]*\s*:/i;
/** A step of a bug report ends with what went wrong, a test step does not. */
const ACTUAL = /^(?:[-*+]\s+)?[*_]*(?:tatsächlich(?:es ergebnis)?|actual(?: results?| behaviou?r)?)[*_]*\s*:/i;
/** "**Erwartet:** …", "**Expected**: …" and the bullet in front of a nested one. */
const EXPECTED_LABEL = /^(?:[-*+]\s+)?[*_]*([^*_:]+)[*_]*\s*:[*_]*\s*/;
const TESTING = /zu testen|testschritte|testanleitung|checkliste für tester|how to test|steps to test|testing|test ?(?:steps|plan|checklist|cases)/i;
const SETUP = /wird gebraucht|voraussetzung|vorbereitung|^set-?up$|prerequisites/i;
const REPRODUCTION = /reproduktion|reproduzieren|reproduce|reproduction|^bugs?$|bug report|fehlerbericht/i;
const ITEM = /^( {0,3})(?:(\d+)[.)]|[-*+])\s+(\S.*)$/;
const BOX = /^\[[ xX]\]\s+(?=\S)/;

/**
 * Reads the test steps of a description without a model. A list counts as a whole
 * or not at all, so no step gets lost: at least half of its items name an expected
 * result, or all of them are numbered checkboxes under a heading about testing.
 * Without checkboxes it may also be a bug report ("Expected: saved, Actual: 500"),
 * so plain bullets need the heading and steps to reproduce never count.
 * Everything else ("## Test plan - [ ] pnpm test", plain how-tos) returns null.
 */
export function parseChecklist(body: string): Checklist | null {
  const sections = readSections(body);
  const counting = new Set<Item[]>();
  const used = new Set<Section>();
  for (const section of sections) {
    const headings = [section, ...section.path].map((s) => s.title);
    const testing = headings.some((title) => TESTING.test(title));
    const reproduction = headings.some((title) => REPRODUCTION.test(title));
    for (const list of section.lists) {
      const boxes = list.every((item) => item.box);
      if (!boxes && (reproduction || (!testing && !list[0]!.ordered) || list.some((item) => item.lines.some((l) => ACTUAL.test(l))))) continue;
      const expected = list.filter((item) => item.lines.slice(1).some((l) => EXPECTED.test(l))).length;
      if (expected * 2 < list.length && !(testing && boxes && list[0]!.ordered)) continue;
      counting.add(list);
      used.add(section);
    }
  }
  if (!used.size) return null;

  const parent = (s: Section) => s.path.at(-1);
  const parents = new Set([...used].map(parent));
  const setup = sections.filter((s) => used.has(s) || (parents.has(s) && TESTING.test(s.title)) || (SETUP.test(s.title) && parents.has(parent(s))));
  return {
    criteria: [...counting].flatMap((list) => list.map((item) => item.lines.map((l) => (EXPECTED.test(l) ? l.replace(EXPECTED_LABEL, "$1: ") : l)).join("\n"))),
    setup: setup
      .map((s) =>
        s.text
          .filter((t) => !(t.list && counting.has(t.list)) && !t.line.includes("Generated with ["))
          .map((t) => t.line)
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim(),
      )
      .filter(Boolean)
      .join("\n\n"),
  };
}

/** Drops HTML comments. An unclosed one stays, and is searched for only once. */
function withoutComments(text: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    const close = open < 0 ? -1 : text.indexOf("-->", open + 4);
    if (close < 0) return out + text.slice(at);
    out += text.slice(at, open);
    at = close + 3;
  }
}

/** Every pattern here runs in linear time: a description can be one line of 60,000 spaces. */
function readSections(body: string): Section[] {
  const lines = withoutComments(body.replace(/\r\n?|[\u2028\u2029]/g, "\n"))
    .replace(/<br\s*\/?>/gi, "\n    ")
    .split("\n")
    .map((line) => line.trimEnd());
  let section: Section = { title: "", level: 0, path: [], lists: [], text: [] };
  const sections = [section];
  let fence: string | null = null;
  let list: Item[] | null = null;
  let blankBefore = true;

  for (const line of lines) {
    const inCode = fence !== null;
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) fence = fence === null ? marker : fence === marker ? null : fence;
    const item: Item | undefined = list?.at(-1);
    const indent = /^ */.exec(line)![0].length;
    const text = line.trim();

    const heading = inCode ? null : /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const path = [...section.path, section].filter((s) => s.level > 0 && s.level < level);
      let end = heading[2]!.length;
      while (end && /[#\s]/.test(heading[2]![end - 1]!)) end--;
      const title = heading[2]!.slice(0, end);
      section = { title, level, path, lists: [], text: [] };
      sections.push(section);
      list = null;
      blankBefore = true;
      continue;
    }

    const m = inCode || marker || (item && indent >= item.indent) ? null : ITEM.exec(line);
    if (m) {
      const ordered = m[2] !== undefined;
      if (!list || list[0]!.ordered !== ordered) section.lists.push((list = []));
      const markerWidth = /^ *\S+\s/.exec(line)![0].length;
      list.push({ ordered, box: BOX.test(m[3]!), indent: markerWidth, lines: [m[3]!.replace(BOX, "")] });
    } else if (item && text && (indent >= 2 || (!blankBefore && !inCode && !/^[>|`~]/.test(text)))) {
      item.lines.push(text);
    } else if (text) {
      list = null;
    }
    section.text.push({ line, list });
    blankBefore = !text;
  }
  return sections;
}
