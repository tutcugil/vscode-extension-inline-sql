/**
 * Text that remembers, for every character, its offset in the original string.
 * Lets parser error offsets on rewritten SQL be mapped back to the source.
 */
export class TrackedText {
  /** map[i] is the original offset of text[i]; map[text.length] is the original end. */
  private constructor(readonly text: string, private readonly map: number[]) {}

  static from(text: string, offsets?: number[]): TrackedText {
    const map = offsets ? offsets.slice(0, text.length + 1) : Array.from({ length: text.length + 1 }, (_, i) => i);
    return new TrackedText(text, map);
  }

  /** Original offset for an offset in the current text (clamped to the text). */
  originalOffset(offset: number): number {
    return this.map[Math.max(0, Math.min(offset, this.text.length))];
  }

  /** Like String.prototype.replace; replaced characters map to the start of their match. */
  replace(pattern: RegExp, replacement: string | ((match: string, ...groups: string[]) => string)): TrackedText {
    let text = '';
    const map: number[] = [];
    let last = 0;
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const regex = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(this.text)) !== null) {
      const start = match.index;
      const value = typeof replacement === 'function'
        ? replacement(match[0], ...match.slice(1))
        : expand(replacement, match);
      text += this.text.slice(last, start);
      for (let i = last; i < start; i++) { map.push(this.map[i]); }
      text += value;
      for (let i = 0; i < value.length; i++) { map.push(this.map[start]); }
      last = start + match[0].length;
      if (match[0].length === 0) { regex.lastIndex++; }
      if (!pattern.flags.includes('g')) { break; }
    }
    text += this.text.slice(last);
    for (let i = last; i <= this.text.length; i++) { map.push(this.map[i]); }
    return new TrackedText(text, map);
  }
}

/** Expand `$&` and `$1`..`$9` in a replacement string (the subset normalizeSql uses). */
function expand(replacement: string, match: RegExpExecArray): string {
  return replacement.replace(/\$(&|\d)/g, (_token, ref: string) => ref === '&' ? match[0] : match[Number(ref)] ?? '');
}
