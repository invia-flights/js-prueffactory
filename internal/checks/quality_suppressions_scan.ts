// The comment scanner of quality.suppressions (spec 19, ticket 29, finding L9).
//
// In a JavaScript or TypeScript file a Suppression is a directive that starts a
// comment. The scanner walks the text once and tells comments from string,
// template and regular expression literals, so that `"// eslint-disable-line"`
// in a string is no Suppression and a block comment may span lines.
//
// It follows the four rules of AGENTS.md for code that reads the project: it
// has no recursion (a template expression inside a template expression goes on
// an explicit stack of numbers), it is linear in the size of the file (every
// character is read a bounded number of times, and a comment's text is read by
// patterns that start at fixed places), and it gives the event loop a turn
// every few ten thousand characters through the Check's Turns. It does not cut
// anything, so no cap and no Limitation belong to it: a file that it cannot
// read to the end (a block comment or a template literal that is never closed)
// is answered with null and the caller counts it line by line.
import type { Turns } from "./turns.ts";

/**
 * directiveKinds lists the kinds that a directive pattern finds, in the order
 * of its capture groups. Group i + 1 of directiveRE is kind i.
 */
export const directiveKinds: readonly string[] = [
  "eslint-disable",
  "biome-ignore",
  "@ts-ignore",
  "@ts-expect-error",
  "@ts-nocheck",
  "c8 ignore",
  "istanbul ignore",
  "node:coverage ignore",
  "gitleaks:allow",
  "hadolint ignore",
  "shellcheck disable",
  "jscpd:ignore-start",
  "stryker disable",
  "njsscan-ignore",
  "nosemgrep",
  "type-coverage:ignore-line",
  "type-coverage:ignore-next-line",
  "v8 ignore",
];

/** The kind of a config comment that sets an ESLint rule to off or 0. */
export const eslintRuleOffKind = "eslint rule off";

/**
 * directiveRE reads one directive at lastIndex (sticky). The kinds are those of
 * the line match, with three differences: the white space between words is
 * the line's white space (a directive does not reach over a line break), the
 * closing form `biome-ignore-end` is not a directive, and `v8 ignore` is one.
 * `[\t\f ]` is RE2's \s without the line breaks; the stryker kind is RE2's
 * (?i:word) with the characters that Unicode simple case folding adds for s
 * (U+017F) and k (U+212A).
 */
const directiveRE =
  /(?:(eslint-disable(?:-next-line|-line)?\b)|(biome-ignore(?!-end)(?:-all|-start)?\b)|(@ts-ignore\b)|(@ts-expect-error\b)|(@ts-nocheck\b)|(c8[\t\f ]+ignore[\t\f ]+(?:next|start|file)\b)|(istanbul[\t\f ]+ignore[\t\f ]+(?:next|if|else|file)\b)|(node:coverage[\t\f ]+(?:ignore[\t\f ]+next|disable)\b)|(gitleaks:allow\b)|(hadolint[\t\f ]+ignore[\t\f ]*=)|(shellcheck[\t\f ]+disable[\t\f ]*=)|(jscpd:ignore-start\b)|([sSſ][tT][rR][yY][kKK][eE][rR][\t\f ]+[dD][iI][sSſ][aA][bB][lL][eE]\b)|(njsscan-ignore\b)|(nosemgrep\b)|(type-coverage:ignore-line\b)|(type-coverage:ignore-next-line\b)|(v8[\t\f ]+ignore[\t\f ]+(?:next|start|file|if|else)\b))/y;

/**
 * ruleOffRE finds a rule of an ESLint config comment that is set to off or 0:
 * a name (quoted or not), a colon, then `"off"`, `'off'`, off or 0, alone or
 * first in a list. It is run on the text after the word `eslint` of a comment
 * that starts with it. A name starts after white space, a comma or a brace, so
 * the pattern tries each word once.
 */
const ruleOffRE =
  /[\t\n\f\r ,{](?:"[^"\n]*"|'[^'\n]*'|[\w@/.-]+)[\t\n\f\r ]*:[\t\n\f\r ]*(?:\[[\t\n\f\r ]*)?(?:"off"|'off'|off|0)(?![\w.])/;

/** turnEvery is how many characters the scanner reads between two turns. */
const turnEvery = 1 << 16;

/** controlKeywords are the words whose parenthesis is followed by a statement. */
const controlKeywords = new Set(["if", "while", "for", "with"]);

const keywordsBeforeRegex = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

// Character codes.
const tab = 0x09;
const lf = 0x0a;
const ff = 0x0c;
const cr = 0x0d;
const space = 0x20;
const quoteDouble = 0x22;
const dollar = 0x24;
const quoteSingle = 0x27;
const parenOpen = 0x28;
const parenClose = 0x29;
const star = 0x2a;
const plus = 0x2b;
const minus = 0x2d;
const slash = 0x2f;
const lessThan = 0x3c;
const bracketOpen = 0x5b;
const backslash = 0x5c;
const bracketClose = 0x5d;
const backtick = 0x60;
const braceOpen = 0x7b;
const braceClose = 0x7d;
const lineSeparator = 0x2028;
const paragraphSeparator = 0x2029;

function isLineWhite(c: number): boolean {
  return c === space || c === tab || c === ff;
}

function isSpace(c: number): boolean {
  return isLineWhite(c) || c === lf || c === cr;
}

function isLineBreak(c: number): boolean {
  return (
    c === lf || c === cr || c === lineSeparator || c === paragraphSeparator
  );
}

/** isWordChar is a character of an identifier, a keyword or a number. */
function isWordChar(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f ||
    c === dollar ||
    c === backslash ||
    (c > 0x7f &&
      c !== 0xa0 &&
      c !== 0xfeff &&
      c !== lineSeparator &&
      c !== paragraphSeparator)
  );
}

/** directiveAt returns the kind of the directive that starts at pos, or "". */
function directiveAt(text: string, pos: number): string {
  directiveRE.lastIndex = pos;
  const m = directiveRE.exec(text);
  if (m === null) {
    return "";
  }
  for (let k = 0; k < directiveKinds.length; k++) {
    if (m[k + 1] !== undefined) {
      return directiveKinds[k] ?? "";
    }
  }
  return "";
}

type Add = (kind: string) => void;

/** lineComment looks for a directive in the text of a `//` comment, text[s..e). */
function lineComment(text: string, s: number, e: number, add: Add): void {
  let j = s;
  while (j < e && text.charCodeAt(j) === slash) {
    j++;
  }
  while (j < e && isLineWhite(text.charCodeAt(j))) {
    j++;
  }
  if (j < e) {
    const kind = directiveAt(text, j);
    if (kind !== "") {
      add(kind);
    }
  }
}

/**
 * blockComment looks for directives in the text of a block comment,
 * text[s..e). A directive counts where the comment starts (its first text, on
 * the first line or after blank lines) and at the start of a later line after
 * a leading star, as in a documentation comment. The same place holds the
 * word `eslint` of a config comment.
 */
function blockComment(text: string, s: number, e: number, add: Add): void {
  let atStart = true;
  let i = s;
  for (;;) {
    // Not indexOf: it would look past the end of this comment for a line
    // break, and a text of many short comments would cost its square.
    let lineEnd = i;
    while (lineEnd < e && text.charCodeAt(lineEnd) !== lf) {
      lineEnd++;
    }
    let j = i;
    while (j < lineEnd && isSpace(text.charCodeAt(j))) {
      j++;
    }
    let stars = 0;
    while (j < lineEnd && text.charCodeAt(j) === star) {
      j++;
      stars++;
    }
    while (j < lineEnd && isSpace(text.charCodeAt(j))) {
      j++;
    }
    if (j < lineEnd) {
      if (atStart || stars > 0) {
        const kind = directiveAt(text, j);
        if (kind !== "") {
          add(kind);
        } else if (
          atStart &&
          text.startsWith("eslint", j) &&
          j + 6 < e &&
          isSpace(text.charCodeAt(j + 6)) &&
          ruleOffRE.test(text.slice(j + 6, e))
        ) {
          add(eslintRuleOffKind);
        }
      }
      atStart = false;
    }
    if (lineEnd >= e) {
      return;
    }
    i = lineEnd + 1;
  }
}

/** CommentCounts is what the scanner found in one text. */
export interface CommentCounts {
  counts: Map<string, number>;
  /**
   * unsure is true when the scanner had to guess: a string or a regular
   * expression that ended at a line break instead of its closing character
   * (the text between the quotes of a JSX text, or a slash read wrongly), or
   * a slash after a closing brace, which may be a division or the start of a
   * regular expression. A wrong guess can hide a comment, so the caller does
   * not let an unsure file count less than the line match does.
   */
  unsure: boolean;
}

/**
 * countCommentSuppressions counts the Suppressions in the comments of one
 * JavaScript or TypeScript text, by kind. It returns null for a text that it
 * cannot read to the end: a block comment, a template literal or a template
 * expression that is never closed.
 */
export async function countCommentSuppressions(
  text: string,
  turns: Turns,
): Promise<CommentCounts | null> {
  const counts = new Map<string, number>();
  const add: Add = (kind) => {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  };
  const n = text.length;
  let i = 0;
  let turnAt = turnEvery;
  let unsure = false;
  // What a slash means after the last token that is not a comment:
  // slashRegex says that it starts a regular expression (at the start of the
  // text, after an operator, an opening bracket or a keyword such as return,
  // after the parenthesis of if, while, for and with), and slashUnsure says
  // that the last token was a closing brace, after which both readings occur.
  let slashRegex = true;
  let slashUnsure = false;
  // prevControl says that the last token was if, while, for or with.
  // parens holds, for each open parenthesis, whether it followed one of them.
  let prevControl = false;
  const parens: boolean[] = [];
  // braces counts the open `{` of the current template expression level;
  // templates holds its value for each `${` that is open.
  let braces = 0;
  const templates: number[] = [];
  let inTemplate = false;

  if (text.startsWith("#!")) {
    i = 2;
    while (i < n && !isLineBreak(text.charCodeAt(i))) {
      i++;
    }
  }

  while (i < n) {
    if (i >= turnAt) {
      await turns.next();
      turnAt = i + turnEvery;
    }

    if (inTemplate) {
      // The text of a template literal, up to its end or to the next `${`.
      for (;;) {
        if (i >= n) {
          return null;
        }
        if (i >= turnAt) {
          await turns.next();
          turnAt = i + turnEvery;
        }
        const c = text.charCodeAt(i);
        if (c === backslash) {
          i += 2;
        } else if (c === backtick) {
          i++;
          inTemplate = false;
          slashRegex = false;
          slashUnsure = false;
          prevControl = false;
          break;
        } else if (c === dollar && text.charCodeAt(i + 1) === braceOpen) {
          templates.push(braces);
          i += 2;
          inTemplate = false;
          slashRegex = true;
          slashUnsure = false;
          prevControl = false;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    const c = text.charCodeAt(i);
    if (c === slash) {
      const d = text.charCodeAt(i + 1);
      if (d === slash) {
        let j = i + 2;
        while (j < n && !isLineBreak(text.charCodeAt(j))) {
          j++;
          if (j >= turnAt) {
            await turns.next();
            turnAt = j + turnEvery;
          }
        }
        lineComment(text, i + 2, j, add);
        i = j;
        continue;
      }
      if (d === star) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) {
          return null;
        }
        blockComment(text, i + 2, end, add);
        i = end + 2;
        continue;
      }
      if (slashUnsure) {
        unsure = true;
      }
      // `</div>` of JSX is a closing tag: its slash follows the `<` at once.
      const startsRegex =
        slashRegex && !(i > 0 && text.charCodeAt(i - 1) === lessThan);
      i++;
      if (startsRegex) {
        // A regular expression ends at its closing slash outside a class. At
        // the end of the line the guess was wrong.
        let inClass = false;
        let closed = false;
        while (i < n) {
          const r = text.charCodeAt(i);
          if (isLineBreak(r)) {
            break;
          }
          i++;
          if (r === backslash) {
            i++;
          } else if (r === bracketOpen) {
            inClass = true;
          } else if (r === bracketClose) {
            inClass = false;
          } else if (r === slash && !inClass) {
            closed = true;
            break;
          }
          if (i >= turnAt) {
            await turns.next();
            turnAt = i + turnEvery;
          }
        }
        if (!closed) {
          unsure = true;
        }
        slashRegex = false;
      } else {
        slashRegex = true;
      }
      slashUnsure = false;
      prevControl = false;
      continue;
    }

    if (c === quoteSingle || c === quoteDouble) {
      // A string ends at its quote. At the end of the line it is not closed:
      // a quote in the text of a JSX element, or a guess that went wrong.
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const s = text.charCodeAt(j);
        if (s === c) {
          j++;
          closed = true;
          break;
        }
        if (s === lf || s === cr) {
          break;
        }
        if (s === backslash) {
          j++;
          if (text.charCodeAt(j) === cr && text.charCodeAt(j + 1) === lf) {
            j++;
          }
        }
        j++;
        if (j >= turnAt) {
          await turns.next();
          turnAt = j + turnEvery;
        }
      }
      if (!closed) {
        unsure = true;
      }
      i = Math.min(j, n);
      slashRegex = false;
      slashUnsure = false;
      prevControl = false;
      continue;
    }

    if (c === backtick) {
      i++;
      inTemplate = true;
      continue;
    }

    if (c === braceOpen) {
      braces++;
      i++;
      slashRegex = true;
      slashUnsure = false;
      prevControl = false;
      continue;
    }

    if (c === braceClose) {
      const top = templates[templates.length - 1];
      if (top !== undefined && braces === top) {
        templates.pop();
        inTemplate = true;
      } else if (braces > 0) {
        braces--;
      }
      i++;
      slashRegex = false;
      slashUnsure = true;
      prevControl = false;
      continue;
    }

    if (c === lessThan && text.startsWith("<!--", i)) {
      let j = i + 4;
      while (j < n && !isLineBreak(text.charCodeAt(j))) {
        j++;
      }
      lineComment(text, i + 4, j, add);
      i = j;
      continue;
    }

    if (isWordChar(c)) {
      const start = i;
      i++;
      while (i < n && isWordChar(text.charCodeAt(i))) {
        i++;
      }
      const word = i - start <= 10 ? text.slice(start, i) : "";
      slashRegex = keywordsBeforeRegex.has(word);
      slashUnsure = false;
      prevControl = controlKeywords.has(word);
      continue;
    }

    if (c === parenOpen) {
      parens.push(prevControl);
      slashRegex = true;
      slashUnsure = false;
      prevControl = false;
      i++;
      continue;
    }

    if (c === parenClose) {
      // After the parenthesis of `if (x)` a statement starts, so a slash
      // starts a regular expression; after any other it divides.
      slashRegex = parens.pop() ?? false;
      slashUnsure = false;
      prevControl = false;
      i++;
      continue;
    }

    if (
      !isSpace(c) &&
      !isLineBreak(c) &&
      c !== 0xa0 &&
      c !== 0xfeff &&
      c !== 0x0b
    ) {
      // Any other character is an operator or a bracket. `++` and `--` end
      // an operand, so a slash after them divides; `]` ends one too.
      slashRegex =
        c !== bracketClose &&
        !((c === plus || c === minus) && i > 0 && text.charCodeAt(i - 1) === c);
      slashUnsure = false;
      prevControl = false;
    }
    i++;
  }
  if (inTemplate || templates.length > 0) {
    return null;
  }
  return { counts, unsure };
}
