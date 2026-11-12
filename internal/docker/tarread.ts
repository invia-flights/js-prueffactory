// TarFileStream reads the first regular file out of a tar stream that comes
// in pieces, such as what `docker cp CONTAINER:PATH -` writes: it announces
// the file's size from the header and hands the file's bytes on as they
// arrive, never holding more than one header block. Extended headers (pax,
// GNU long names) are skipped.

const block = 512;

/** TarFileStream is a push reader for the first regular file of an archive. */
export class TarFileStream {
  readonly #onData: (bytes: Buffer) => boolean;
  #header: Buffer[] = [];
  #headerLength = 0;
  /** #skip is how many bytes of the current entry are still to skip, padding included. */
  #skip = 0;
  /** #remaining is how many bytes of the file are still to come. */
  #remaining = 0;
  #inFile = false;
  #finished = false;
  #size: number | null = null;
  #bad = false;

  /**
   * onData gets the bytes of the file in order. It returns false to say that
   * nothing more is wanted.
   */
  constructor(onData: (bytes: Buffer) => boolean) {
    this.#onData = onData;
  }

  /** size is the file's size from its header, null until the header came. */
  get size(): number | null {
    return this.#size;
  }

  /** bad is true when the stream is no tar archive. */
  get bad(): boolean {
    return this.#bad;
  }

  /** received is how many bytes of the file have come so far. */
  get received(): number {
    return this.#size === null ? 0 : this.#size - this.#remaining;
  }

  /**
   * push takes the next bytes of the archive. It returns false when nothing
   * more is wanted: the file is complete, onData said so, or the stream is no
   * tar archive.
   */
  push(chunk: Buffer): boolean {
    let pos = 0;
    while (pos < chunk.length && !this.#finished && !this.#bad) {
      if (this.#inFile) {
        const n = Math.min(this.#remaining, chunk.length - pos);
        const wanted = this.#onData(chunk.subarray(pos, pos + n));
        this.#remaining -= n;
        pos += n;
        if (!wanted || this.#remaining === 0) {
          this.#finished = true;
        }
      } else if (this.#skip > 0) {
        const n = Math.min(this.#skip, chunk.length - pos);
        this.#skip -= n;
        pos += n;
      } else {
        const n = Math.min(block - this.#headerLength, chunk.length - pos);
        this.#header.push(chunk.subarray(pos, pos + n));
        this.#headerLength += n;
        pos += n;
        if (this.#headerLength === block) {
          this.#readHeader(Buffer.concat(this.#header, block));
          this.#header = [];
          this.#headerLength = 0;
        }
      }
    }
    return !this.#finished && !this.#bad;
  }

  #readHeader(h: Buffer): void {
    if (h.every((b) => b === 0)) {
      // The end of the archive, and no file came.
      this.#finished = true;
      return;
    }
    const size = parseSize(h.subarray(124, 136));
    const magic = h.subarray(257, 262).toString("latin1");
    if (size === null || (magic !== "ustar" && magic !== "")) {
      this.#bad = true;
      return;
    }
    const type = String.fromCharCode(h[156] ?? 0);
    if (type === "0" || type === "\0") {
      this.#size = size;
      this.#remaining = size;
      if (size === 0) {
        this.#finished = true;
      } else {
        this.#inFile = true;
      }
      return;
    }
    // Anything else, such as a pax header, a link or a folder, is skipped
    // with its padding.
    this.#skip = Math.ceil(size / block) * block;
  }
}

/** parseSize reads the size field of a header: octal, or base 256 for a huge file. */
function parseSize(field: Buffer): number | null {
  const first = field[0] ?? 0;
  if ((first & 0x80) !== 0) {
    let n = first & 0x7f;
    for (let i = 1; i < field.length; i++) {
      n = n * 256 + (field[i] ?? 0);
    }
    return Number.isSafeInteger(n) ? n : null;
  }
  let text = field.toString("latin1");
  const nul = text.indexOf("\0");
  if (nul >= 0) {
    text = text.slice(0, nul);
  }
  const trimmed = text.trim();
  if (!/^[0-7]*$/.test(trimmed)) {
    return null;
  }
  return trimmed === "" ? 0 : parseInt(trimmed, 8);
}
