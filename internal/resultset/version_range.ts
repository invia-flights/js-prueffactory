// The grammar of an npm version range (node-semver), checked as a whole, so
// that text of the project is shown only when it is a version range and not
// when it is a sentence made of the same characters (spec 21, review fix 4).
//
//   range-set  ::= range ( ' '* '||' ' '* range )*
//   range      ::= partial ' - ' partial | comparator ( ' '+ comparator )*
//   comparator ::= ( '^' | '~' | '~>' | '<' | '<=' | '>' | '>=' | '=' )? ' '? partial
//   partial    ::= 'v'? xr ( '.' xr ( '.' xr qualifier? )? )?
//   xr         ::= 'x' | 'X' | '*' | '0' | [1-9][0-9]*
//   qualifier  ::= ( '-' ident ( '.' ident )* )? ( '+' ident ( '.' ident )* )?

// One version, with the parts that may be wildcards: 1, 1.x, 1.2.3-beta.1+5.
const partialPattern =
  /^v?(?:[xX*]|0|[1-9][0-9]*)(?:\.(?:[xX*]|0|[1-9][0-9]*)(?:\.(?:[xX*]|0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?)?$/;

const operatorPattern = /^(?:\^|~>?|<=?|>=?|=)/;

/** isPartial says whether s is a version with parts that may be missing or wildcards. */
function isPartial(s: string): boolean {
  return partialPattern.test(s);
}

/** isComparator says whether s is a version with an optional operator in front. */
function isComparator(s: string): boolean {
  const op = operatorPattern.exec(s);
  return isPartial(op === null ? s : s.slice(op[0].length));
}

const operators = new Set(["^", "~", "~>", "<", "<=", ">", ">=", "="]);

/** isRange says whether s, one alternative of a range set, is a hyphen range or comparators. */
function isRange(s: string): boolean {
  const tokens = s.split(" ").filter((t) => t !== "");
  if (tokens.length === 3 && tokens[1] === "-") {
    return isPartial(tokens[0] ?? "") && isPartial(tokens[2] ?? "");
  }
  if (tokens.length === 0) {
    return false;
  }
  // ">= 1.2.3" is one comparator written with a space.
  for (let i = 0; i < tokens.length; i++) {
    let t = tokens[i] ?? "";
    if (operators.has(t)) {
      i++;
      t += tokens[i] ?? "";
    }
    if (!isComparator(t)) {
      return false;
    }
  }
  return true;
}

/** maxRangeLength is the longest range that is shown. */
const maxRangeLength = 100;

/**
 * isVersionRange says whether s is a semantic version range as package.json
 * and engines.node write it: comparators, versions with x, X or * parts, a
 * prerelease and a build, `||`, hyphen ranges and comparators separated by
 * spaces. A word, a sentence and any text with another character is not one.
 * The empty range is not shown as one, nor is text with a space at its ends or
 * with more than 100 characters.
 */
export function isVersionRange(s: string): boolean {
  if (s.length === 0 || s.length > maxRangeLength) {
    return false;
  }
  if (s !== s.trim() || /[^\x20-\x7e]/.test(s)) {
    return false;
  }
  return s.split("||").every(isRange);
}

// A dist-tag: one word, as in `latest` or `next`.
const tagPattern = /^[A-Za-z][A-Za-z0-9_-]{0,49}$/;

/** isDistTag says whether s is one word that npm takes as a dist-tag. */
export function isDistTag(s: string): boolean {
  return tagPattern.test(s);
}
