import { StringLiteral } from '../types';

/** Find the end of a host expression, ignoring braces in quoted values/comments. */
export function interpolationEnd(text: string, start: number, width = 1, languageId = 'typescript'): number {
  const frames: Array<{ mode: string; depth: number; width: number; nest?: number; spec?: boolean }> = [{ mode: 'code', depth: 0, width }];
  for (let i = start; i < text.length; i++) {
    const frame = frames[frames.length - 1];
    const ch = text[i];
    if (frame.mode !== 'code') {
      if (ch === '\\') { i++; }
      else if (ch === frame.mode) { frames.pop(); }
      else if (frame.mode === '`' && text.startsWith('${', i)) {
        frames.push({ mode: 'code', depth: 0, width: 1 });
        i++;
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      frames.push({ mode: ch, depth: 0, width: 0 });
    } else if (languageId !== 'python' && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) { return -1; }
      i = end + 1;
    } else if (languageId === 'python' && (ch === '(' || ch === '[')) {
      frame.nest = (frame.nest ?? 0) + 1;
    } else if (languageId === 'python' && (ch === ')' || ch === ']')) {
      frame.nest = (frame.nest ?? 0) - 1;
    } else if (languageId === 'python' && ch === ':' && frame.depth === 0 && !frame.nest) {
      // Top-level colon starts the format spec, where '#' is a flag ({x:#x}), not a comment.
      frame.spec = true;
    } else if ((languageId !== 'python' && text.startsWith('//', i)) || (languageId === 'python' && ch === '#' && !frame.spec)) {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) { return -1; }
      i = end;
    } else if (ch === '/' && /^(?:java|type)script/.test(languageId) && regexAllowedAt(text, i, start)) {
      // Regex literal in a JS expression: ${s.replace(/'/g, "")}; its quotes are not strings.
      const end = regexLiteralEnd(text, i);
      if (end > 0) { i = end - 1; }
    } else if (ch === '{') {
      frame.depth++;
    } else if (ch === '}') {
      if (frame.depth === 0 && text.startsWith('}'.repeat(frame.width), i)) {
        i += frame.width - 1;
        frames.pop();
        if (frames.length === 0) { return i + 1; }
      } else { frame.depth--; }
    }
  }
  return -1;
}

/** True when a '/' at `pos` can start a regex literal (follows an operator or opening token). */
function regexAllowedAt(text: string, pos: number, start: number): boolean {
  let j = pos - 1;
  while (j >= start && (text[j] === ' ' || text[j] === '\t')) { j--; }
  return j < start || /[(,=:[!&|?{};+\-*%<>~^]/.test(text[j]);
}

/** End offset (after the closing '/') of a single-line regex literal, or -1. */
function regexLiteralEnd(text: string, pos: number): number {
  let inClass = false;
  for (let j = pos + 1; j < text.length && text[j] !== '\n'; j++) {
    if (text[j] === '\\') { j++; }
    else if (text[j] === '[') { inClass = true; }
    else if (text[j] === ']') { inClass = false; }
    else if (text[j] === '/' && !inClass) { return j + 1; }
  }
  return -1;
}

/** Replaces only actual interpolations, preserving ordinary SQL braces verbatim. */
export function transformInterpolations(
  literal: StringLiteral, languageId: string, replace: (expression: string, start: number, end: number) => string,
  /** Filled with the content offset of every result character, plus the content end. */
  offsets?: number[],
): string {
  const width = literal.interpolationWidth ?? 0;
  if (!width) {
    offsets?.push(...Array.from({ length: literal.content.length + 1 }, (_, i) => i));
    return literal.content;
  }
  const js = /^(?:javascript|typescript)/.test(languageId);
  const open = js ? '${' : '{'.repeat(width);
  const text = literal.content;
  let result = '';
  // Append a slice of the content verbatim, or a replacement that maps to its start.
  const copy = (from: number, to: number) => {
    const piece = text.slice(from, to);
    result += piece;
    for (let k = 0; k < piece.length; k++) { offsets?.push(from + k); }
  };
  const substitute = (value: string, at: number) => {
    result += value;
    for (let k = 0; k < value.length; k++) { offsets?.push(at); }
  };
  for (let i = 0; i < text.length;) {
    if (js && text[i] === '\\') {
      copy(i, i + 2);
      i += 2;
    } else if (!js && literal.type !== 'raw' && (text.startsWith('{{', i) || text.startsWith('}}', i))) {
      copy(i, i + 2);
      i += 2;
    } else if (text.startsWith(open, i)) {
      const end = interpolationEnd(text, i + open.length, width, languageId);
      if (end < 0) { copy(i, text.length); break; }
      substitute(replace(text.slice(i, end), i, end), i);
      i = end;
    } else {
      copy(i, i + 1);
      i++;
    }
  }
  offsets?.push(text.length);
  return result;
}

/** Content-relative spans of the host interpolations in a literal (nested braces included). */
export function interpolationSpans(literal: StringLiteral, languageId: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  transformInterpolations(literal, languageId, (expression, start, end) => {
    spans.push({ start, end });
    return expression;
  });
  return spans;
}
