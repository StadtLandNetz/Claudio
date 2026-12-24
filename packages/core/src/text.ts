/** Longest single text (description, ticket, notes) handed to a model. Generous: it only stops runaway texts. */
export const PROMPT_TEXT_LIMIT = 60_000;

/** The text up to a limit. When something is cut off, the last line says so. */
export function clipText(text: string, limit = PROMPT_TEXT_LIMIT): { text: string; cut: boolean } {
  if (text.length <= limit) return { text, cut: false };
  // Half a surrogate pair at the end would make the prompt invalid Unicode.
  const shown = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  return { text: `${shown}\n[… cut here: ${shown.length} of ${text.length} characters shown]`, cut: true };
}
