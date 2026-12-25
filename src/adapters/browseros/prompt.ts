/** Words compared at most; the start of a prompt identifies it, and providers may collapse the rest of a long one. */
const COMPARED_WORDS = 30;
/** How much longer than the sent prompt the shown one may be: labels such as "You said" and attachment names come with it. */
const EXTRA_CHARS = 200;

const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether `shown`, the user message a page displays, is the prompt `sent`; null while the page shows no text to judge by. Only letters and digits count,
 * because providers render Markdown, line breaks and symbols in their own way. A prompt without any (a photo alone, an emoji) cannot be told apart and passes.
 */
export function showsPrompt(sent: string, shown: string | null): boolean | null {
  const expected = wordsOf(sent);
  if (expected.length === 0) return true;
  const found = wordsOf(shown ?? '');
  if (found.length === 0) return null;
  if (found.join('').length > expected.join('').length + EXTRA_CHARS) return false;
  const present = new Set(found);
  const compared = expected.slice(0, COMPARED_WORDS);
  return compared.filter(word => present.has(word)).length >= compared.length * 0.6;
}
