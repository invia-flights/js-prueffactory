// A reader for the Markdown tables of the README (spec 22, ticket 21). The
// contract test finds a table by the heading it stands under and by its header
// row, never by its position or by a sentence around it, so a reworded
// sentence does not break it and a missing row does.

/** Table is one Markdown table: the heading above it, its header cells and its rows. */
export interface Table {
  heading: string;
  header: string[];
  rows: string[][];
}

// splitRow cuts one table line into trimmed cells. A pipe that is escaped with
// a backslash belongs to the cell.
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) {
    s = s.slice(1);
  }
  if (s.endsWith("|") && !s.endsWith("\\|")) {
    s = s.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? "";
    if (c === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += c;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparator(line: string): boolean {
  if (!line.startsWith("|")) {
    return false;
  }
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

/** tablesOf returns every table of a Markdown text outside code fences, in order. */
export function tablesOf(md: string): Table[] {
  const lines = md.split("\n");
  const out: Table[] = [];
  let heading = "";
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      continue;
    }
    if (/^#{1,6} /.test(line)) {
      heading = line.replace(/^#+ /, "").trim();
      continue;
    }
    if (!line.startsWith("|") || !isSeparator(lines[i + 1] ?? "")) {
      continue;
    }
    const header = splitRow(line);
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length && (lines[j] ?? "").startsWith("|"); j++) {
      const cells = splitRow(lines[j] ?? "");
      if (cells.length !== header.length) {
        throw new Error(
          `README table "${header.join(" | ")}" under "${heading}": the row ${JSON.stringify(lines[j])} has ${String(cells.length)} cells, the header ${String(header.length)}`,
        );
      }
      rows.push(cells);
    }
    out.push({ heading, header, rows });
    i = j - 1;
  }
  return out;
}

/**
 * tableUnder finds the one table that starts with the given header cells and
 * stands under the heading (a heading of any level whose text is `heading`).
 * It throws when the README has none or several, which is how a removed or
 * duplicated table fails the contract test.
 */
export function tableUnder(
  md: string,
  heading: string,
  header: readonly string[],
): Table {
  const found = tablesOf(md).filter(
    (t) => t.heading === heading && header.every((h, i) => t.header[i] === h),
  );
  const [one] = found;
  if (found.length !== 1 || one === undefined) {
    throw new Error(
      `the README has ${String(found.length)} tables "${header.join(" | ")}" under the heading "${heading}", not one`,
    );
  }
  return one;
}

/** codeSpans returns the text of every `code span` of a cell. */
export function codeSpans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
}

/** plain is a cell without its code span marks. */
export function plain(cell: string): string {
  return cell.replaceAll("`", "").trim();
}

/**
 * listedValues are the values that a cell of a table of vocabularies lists: the
 * code spans before the first full stop, leaving out what stands in
 * parentheses. "`passed` (completed, no Findings), `failed`. More text with
 * `other` words." lists passed and failed.
 */
export function listedValues(cell: string): string[] {
  let out = "";
  let depth = 0;
  for (const ch of cell) {
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      out += ch;
    }
  }
  let inCode = false;
  let cut = out.length;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (c === "`") {
      inCode = !inCode;
    } else if (!inCode && c === "." && out[i + 1] === " ") {
      cut = i;
      break;
    }
  }
  return codeSpans(out.slice(0, cut));
}

/** sorted returns a sorted copy, so that two lists compare without their order. */
export function sorted<T extends string | number>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * differences says what two lists of words do not share: the words only the
 * README has, the words only the code has, and a word that one side lists
 * twice. An empty result means the same words once each.
 */
export function differences(
  what: string,
  readme: readonly (string | number)[],
  code: readonly (string | number)[],
  codeName: string,
): string[] {
  const problems: string[] = [];
  const read = new Set(readme.map(String));
  const have = new Set(code.map(String));
  for (const w of sorted([...read])) {
    if (!have.has(w)) {
      problems.push(`${what}: the README has ${w}, ${codeName} does not`);
    }
  }
  for (const w of sorted([...have])) {
    if (!read.has(w)) {
      problems.push(`${what}: ${codeName} has ${w}, the README does not`);
    }
  }
  if (read.size !== readme.length) {
    problems.push(`${what}: the README lists a value twice`);
  }
  return problems;
}
