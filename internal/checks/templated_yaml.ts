// Templated YAML (spec 19, ticket 27, finding P16). A Jinja or Ansible file
// with a `.yaml` name is not valid YAML until the template engine has run, so
// the parser stops at a marker: `{% if production %}` is a character that
// cannot start a token, and `msg: {{ a }}-{{ b }}` is a flow mapping that is
// followed by more text. artifacts.structured asks, for a file that does not
// parse, whether the line of the error holds a template marker. It looks at
// that one line only: a marker elsewhere in the file, in a block scalar for
// example, says nothing about the error.
//
// The work is linear in the file. The text is walked once to find the start
// of the line of the error, and that line is walked once for its markers; no
// other line is read, however many hold a marker.

const lf = 0x0a;
const cr = 0x0d;

/**
 * lineBounds returns the start and the end (exclusive, without the line
 * break) of the 1-based line of text, or null when the text has fewer lines.
 * The line breaks are the ones of YAML: LF, CR, CR LF, NEL, LS and PS.
 */
export function lineBounds(
  data: Uint8Array,
  line: number,
): [start: number, end: number] | null {
  if (line < 1) {
    return null;
  }
  let current = 1;
  let start = 0;
  let i = 0;
  while (i < data.length) {
    const b = data[i] ?? 0;
    let size = 0;
    if (b === lf) {
      size = 1;
    } else if (b === cr) {
      size = data[i + 1] === lf ? 2 : 1;
    } else if (b === 0xc2 && data[i + 1] === 0x85) {
      size = 2;
    } else if (
      b === 0xe2 &&
      data[i + 1] === 0x80 &&
      (data[i + 2] === 0xa8 || data[i + 2] === 0xa9)
    ) {
      size = 3;
    }
    if (size === 0) {
      i++;
      continue;
    }
    if (current === line) {
      return [start, i];
    }
    current++;
    i += size;
    start = i;
  }
  return current === line ? [start, data.length] : null;
}

/**
 * holdsTemplateMarker says whether a line holds `{%`, or `{{` outside a
 * quoted scalar and outside a comment. A quote opens a scalar only where a
 * value can start (at the beginning of the line or after `-`, `:`, `,`, `[`,
 * `{` or `?`), so an apostrophe in a plain scalar is no quote.
 */
export function holdsTemplateMarker(line: Uint8Array): boolean {
  let quote = 0;
  // valueStart is true where the next character may open a quoted scalar.
  let valueStart = true;
  let comment = false;
  for (let i = 0; i < line.length; i++) {
    const b = line[i] ?? 0;
    const next = line[i + 1];
    if (b === 0x7b && next === 0x25) {
      return true;
    }
    if (quote !== 0) {
      if (quote === 0x22 && b === 0x5c) {
        i++;
      } else if (b === quote) {
        if (quote === 0x27 && next === 0x27) {
          i++;
        } else {
          quote = 0;
        }
      }
      continue;
    }
    if (comment) {
      continue;
    }
    if (b === 0x20 || b === 0x09) {
      continue;
    }
    if (
      b === 0x23 &&
      (i === 0 || line[i - 1] === 0x20 || line[i - 1] === 0x09)
    ) {
      comment = true;
      continue;
    }
    if (b === 0x7b && next === 0x7b) {
      return true;
    }
    if ((b === 0x22 || b === 0x27) && valueStart) {
      quote = b;
      valueStart = false;
      continue;
    }
    valueStart =
      b === 0x2d ||
      b === 0x3a ||
      b === 0x2c ||
      b === 0x5b ||
      b === 0x7b ||
      b === 0x3f;
  }
  return false;
}

/**
 * errorLineHoldsMarker says whether the 1-based line of data holds a
 * template marker.
 */
export function errorLineHoldsMarker(data: Uint8Array, line: number): boolean {
  const bounds = lineBounds(data, line);
  return (
    bounds !== null && holdsTemplateMarker(data.subarray(bounds[0], bounds[1]))
  );
}
