// A Matcher finds every spelling of every secret value in one pass over the
// bytes of a text. It is an Aho-Corasick automaton, so the work grows with the
// length of the text and the number of matches, not with the number of
// values: 5,000 values cost the same per byte as one.
//
// Matches that overlap or touch are one stretch. The Redactor replaces each
// stretch with one placeholder and counts stretches.

/** Pattern is one spelling to find: its bytes, and who registered it. */
export interface Pattern {
  readonly bytes: Uint8Array;
  readonly sources: readonly string[];
}

/** Notes tells, for each stretch found, the sources of the patterns in it. */
export type NoteStretch = (sources: readonly string[]) => void;

const empty = -1;

/**
 * Matcher holds the automaton of a list of patterns. Patterns of no bytes are
 * ignored.
 */
export class Matcher {
  // The trie: node 0 is the root. A node has the number of the pattern that
  // ends in it plus one (0: none), the failure link (the longest proper
  // suffix of its text that is a node) and the dictionary link (the nearest
  // node on the failure chain where a pattern ends).
  #ends = new Int32Array(1024);
  #fail = new Int32Array(1024);
  #dict = new Int32Array(1024);
  #parent = new Int32Array(1024);
  #byte = new Uint8Array(1024);
  #nodes = 1;
  // The edges, in an open-addressing table keyed by node and byte. The edges
  // of the root are also in rootEdge, for the common case of a byte that
  // starts no pattern.
  #slotParent = new Int32Array(2048).fill(empty);
  #slotByte = new Uint8Array(2048);
  #slotChild = new Int32Array(2048);
  #edges = 0;
  readonly #rootEdge = new Int32Array(256);
  readonly #lengths: number[] = [];
  readonly #patterns: readonly Pattern[];

  constructor(patterns: readonly Pattern[]) {
    this.#patterns = patterns;
    for (const [i, p] of patterns.entries()) {
      this.#insert(i, p.bytes);
    }
    this.#link();
  }

  /** size is the number of patterns the Matcher holds. */
  get size(): number {
    return this.#patterns.length;
  }

  /** nodes is the number of states of the automaton. */
  get nodes(): number {
    return this.#nodes;
  }

  #slot(node: number, b: number): number {
    const mask = this.#slotParent.length - 1;
    let h = (Math.imul(node, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca6b)) >>> 0;
    h = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const p = this.#slotParent[h] ?? empty;
      if (p === empty || (p === node && this.#slotByte[h] === b)) {
        return h;
      }
      h = (h + 1) & mask;
    }
  }

  #child(node: number, b: number): number {
    if (node === 0) {
      return this.#rootEdge[b] ?? 0;
    }
    const h = this.#slot(node, b);
    return this.#slotParent[h] === empty ? 0 : (this.#slotChild[h] ?? 0);
  }

  #grow(): void {
    const old = {
      parent: this.#slotParent,
      byte: this.#slotByte,
      child: this.#slotChild,
    };
    const size = old.parent.length * 2;
    this.#slotParent = new Int32Array(size).fill(empty);
    this.#slotByte = new Uint8Array(size);
    this.#slotChild = new Int32Array(size);
    for (let i = 0; i < old.parent.length; i++) {
      const p = old.parent[i] ?? empty;
      if (p !== empty) {
        const h = this.#slot(p, old.byte[i] ?? 0);
        this.#slotParent[h] = p;
        this.#slotByte[h] = old.byte[i] ?? 0;
        this.#slotChild[h] = old.child[i] ?? 0;
      }
    }
  }

  #newNode(parent: number, b: number): number {
    if (this.#nodes === this.#ends.length) {
      const n = this.#nodes * 2;
      const widen = (a: Int32Array): Int32Array<ArrayBuffer> => {
        const bigger = new Int32Array(n);
        bigger.set(a);
        return bigger;
      };
      this.#ends = widen(this.#ends);
      this.#fail = widen(this.#fail);
      this.#dict = widen(this.#dict);
      this.#parent = widen(this.#parent);
      const bytes = new Uint8Array(n);
      bytes.set(this.#byte);
      this.#byte = bytes;
    }
    const id = this.#nodes++;
    this.#parent[id] = parent;
    this.#byte[id] = b;
    return id;
  }

  #insert(index: number, bytes: Uint8Array): void {
    if (bytes.length === 0) {
      this.#lengths.push(0);
      return;
    }
    this.#lengths.push(bytes.length);
    let node = 0;
    for (const b of bytes) {
      let next = this.#child(node, b);
      if (next === 0) {
        if ((this.#edges + 1) * 2 > this.#slotParent.length) {
          this.#grow();
        }
        next = this.#newNode(node, b);
        const h = this.#slot(node, b);
        this.#slotParent[h] = node;
        this.#slotByte[h] = b;
        this.#slotChild[h] = next;
        this.#edges++;
        if (node === 0) {
          this.#rootEdge[b] = next;
        }
      }
      node = next;
    }
    // Two patterns with the same bytes keep the first.
    if ((this.#ends[node] ?? 0) === 0) {
      this.#ends[node] = index + 1;
    }
  }

  // link sets the failure and dictionary links, shallow nodes first.
  #link(): void {
    const depth = new Int32Array(this.#nodes);
    const byDepth: number[][] = [];
    for (let u = 1; u < this.#nodes; u++) {
      const d = (depth[this.#parent[u] ?? 0] ?? 0) + 1;
      depth[u] = d;
      (byDepth[d] ??= []).push(u);
    }
    // Nodes are created parent first, so depth[parent] is set before a child.
    for (const level of byDepth.slice(1)) {
      for (const u of level) {
        const p = this.#parent[u] ?? 0;
        const b = this.#byte[u] ?? 0;
        let f = 0;
        if (p !== 0) {
          f = this.#fail[p] ?? 0;
          while (f !== 0 && this.#child(f, b) === 0) {
            f = this.#fail[f] ?? 0;
          }
          f = this.#child(f, b);
        }
        this.#fail[u] = f;
        this.#dict[u] = (this.#ends[f] ?? 0) !== 0 ? f : (this.#dict[f] ?? 0);
      }
    }
  }

  /**
   * stretches finds the stretches of b that hold a match: a list of start and
   * end offsets (end exclusive), in order. Matches that overlap or touch are
   * one stretch. note, when given, is told the sources of the patterns of
   * each stretch.
   */
  stretches(b: Uint8Array, note?: NoteStretch): number[] {
    if (this.#patterns.length === 0) {
      return [];
    }
    // Every match, in the order of its end: where it starts and which
    // pattern it is. Only the longest match that ends at an offset matters,
    // a shorter one lies inside it.
    const starts: number[] = [];
    const ends: number[] = [];
    const ids: number[] = [];
    let state = 0;
    const root = this.#rootEdge;
    for (let i = 0; i < b.length; i++) {
      const c = b[i] ?? 0;
      if (state === 0) {
        state = root[c] ?? 0;
        if (state === 0) {
          continue;
        }
      } else {
        for (;;) {
          const h = this.#slot(state, c);
          if (this.#slotParent[h] !== empty) {
            state = this.#slotChild[h] ?? 0;
            break;
          }
          state = this.#fail[state] ?? 0;
          if (state === 0) {
            state = root[c] ?? 0;
            break;
          }
        }
      }
      const hit =
        (this.#ends[state] ?? 0) !== 0 ? state : (this.#dict[state] ?? 0);
      if (hit !== 0) {
        const id = (this.#ends[hit] ?? 0) - 1;
        starts.push(i + 1 - (this.#lengths[id] ?? 0));
        ends.push(i + 1);
        ids.push(id);
      }
    }
    return this.#merge(starts, ends, ids, note);
  }

  // merge turns the matches into stretches. Matches come in the order of
  // their end, so a new match can only join the stretches at the top of the
  // stack: those it overlaps or touches.
  #merge(
    starts: readonly number[],
    ends: readonly number[],
    ids: readonly number[],
    note?: NoteStretch,
  ): number[] {
    const sStart: number[] = [];
    const sEnd: number[] = [];
    const sFirst: number[] = [];
    for (let m = 0; m < starts.length; m++) {
      let start = starts[m] ?? 0;
      let first = m;
      while (sEnd.length > 0 && (sEnd[sEnd.length - 1] ?? 0) >= start) {
        start = Math.min(start, sStart.pop() ?? 0);
        sEnd.pop();
        first = sFirst.pop() ?? first;
      }
      sStart.push(start);
      sEnd.push(ends[m] ?? 0);
      sFirst.push(first);
    }
    const out: number[] = [];
    for (let k = 0; k < sStart.length; k++) {
      out.push(sStart[k] ?? 0, sEnd[k] ?? 0);
      if (note !== undefined) {
        const last = k + 1 < sFirst.length ? (sFirst[k + 1] ?? 0) : ids.length;
        const seen = new Set<string>();
        for (let m = sFirst[k] ?? 0; m < last; m++) {
          for (const s of this.#patterns[ids[m] ?? 0]?.sources ?? []) {
            seen.add(s);
          }
        }
        note([...seen]);
      }
    }
    return out;
  }
}
