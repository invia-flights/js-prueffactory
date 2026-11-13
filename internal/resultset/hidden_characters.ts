// The characters a reader cannot see and a program can, defined once (spec 21).
//
// The renderer and the writer drop them from the text they show. A secret with
// one inside it ("sk_prod_4f9a" + U+200B + "77bb") is no match for the
// Redactor, and after the character is dropped it reads as the secret again.
// So the Redactor, the trusted-field repair and the renderer all use the same
// definition of what is dropped.

/**
 * hiddenCharacter is a character that report.md drops: the control characters
 * (Cc) except tab, line feed and carriage return, which the renderer keeps or
 * turns into a line break; the format characters (Cf: bidi controls,
 * zero-width characters, the byte order mark, the soft hyphen); and the line
 * and paragraph separators U+2028 and U+2029.
 */
export const hiddenCharacter = /[^\P{Cc}\t\n\r]|[\p{Cf}\u{2028}\u{2029}]/u;

/** hiddenCharacters finds every hiddenCharacter of a text. */
export const hiddenCharacters = /[^\P{Cc}\t\n\r]|[\p{Cf}\u{2028}\u{2029}]/gu;

/** withoutHiddenCharacters is the text without its hidden characters. */
export function withoutHiddenCharacters(s: string): string {
  return s.replace(hiddenCharacters, "");
}

/**
 * controlAndFormat finds every control character (Cc, tab and line breaks
 * included) and every format character (Cf). A trusted field loses all of
 * them once its line breaks are spaces.
 */
export const controlAndFormat = /[\p{Cc}\p{Cf}]/gu;
