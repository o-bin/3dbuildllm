import { DslError } from './errors';

export type TokenType = 'number' | 'ident' | 'color' | 'nl' | 'eof' | 'sym';

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  col: number;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;
const HEXCOLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;

// single-character symbols (multi-char operators are matched longest-first before this)
const SYMBOLS = new Set([
  '{', '}', ',', ':', '+', '-', '*', '/', '(', ')', '=', '%',
  '!', '<', '>', '.',
  // B3D v5: list literals `[...]` + indexing `expr[i]`
  '[', ']',
]);

// multi-character symbols, longest first. '&'/'|' single forms are rejected afterwards.
// `.` single form is a dot-access token, only when not `..`/`..=` and next char isn't a digit
// (`.5` stays a number; `0..8`/`1..=3` ranges stay intact).
const MULTI_SYMBOLS = ['..=', '==', '!=', '<=', '>=', '&&', '||', '..'];

/**
 * Deterministic lexer for B3D.
 *  - `#` starts a comment to end-of-line, UNLESS it forms a hex color immediately
 *    after `:` (e.g. `color:#fff`), in which case it is a `color` token.
 *  - emits `nl` newline tokens (statements are line-based); blank lines collapsed.
 *  - multi-char operators: `==` `!=` `<=` `>=` `&&` `||` `..` `..=` (longest-first).
 *  - range `..`/`..=` is not eaten by number lexing: a fractional `.` is only
 *    consumed when the next char is not another `.`. `0..8` -> `0`,`..`,`8`.
 *  - B3D v3 dot-access: emit single `.` (`sym '.'`) ONLY when not `..`, `..=`, or
 *    followed by a digit. `.5`, `1.5`, `1.`, `0..8`, `1..=3` unchanged.
 *  - No `eval` / `Function`.
 */
export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = source.length;
  let lastMeaningful: Token | undefined;

  const push = (type: TokenType, value: string, l: number, c: number): void => {
    const t: Token = { type, value, line: l, col: c };
    tokens.push(t);
    if (type !== 'nl') lastMeaningful = t;
  };

  const advance = (s: string): void => {
    for (const ch of s) {
      if (ch === '\n') { line++; col = 1; } else { col++; }
    }
    i += s.length;
  };

  while (i < n) {
    const ch = source[i]!;
    const startLine = line;
    const startCol = col;

    // newlines
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') { advance('\r\n'); } else { advance(ch); }
      // collapse consecutive newlines: emit a single nl
      if (tokens.length > 0 && tokens[tokens.length - 1]!.type !== 'nl') push('nl', '\n', startLine, startCol);
      continue;
    }

    // spaces / tabs (not newline)
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') { advance(ch); continue; }

    // `#`: comment OR hex color after ':'
    if (ch === '#') {
      const rest = source.slice(i);
      const afterColon = lastMeaningful?.value === ':';
      const m = HEXCOLOR.exec(rest);
      if (afterColon && m) { push('color', m[0], startLine, startCol); advance(m[0]); continue; }
      // comment to end of line
      let j = i;
      while (j < n && source[j] !== '\n' && source[j] !== '\r') j++;
      advance(source.slice(i, j));
      continue;
    }

    // numbers: 1, 1., 1.5, .5, 1e3, 1e-3, + handled as op
    // fractional `.` only consumed if next char is not `.` (so `0..8` ranges lex correctly)
    if (DIGIT.test(ch) || (ch === '.' && i + 1 < n && DIGIT.test(source[i + 1]!))) {
      let j = i;
      while (j < n && DIGIT.test(source[j]!)) j++;
      if (source[j] === '.' && source[j + 1] !== '.') {
        j++;
        while (j < n && DIGIT.test(source[j]!)) j++;
      }
      if (source[j] === 'e' || source[j] === 'E') {
        let k = j + 1;
        if (source[k] === '+' || source[k] === '-') k++;
        if (k < n && DIGIT.test(source[k]!)) { k++; while (k < n && DIGIT.test(source[k]!)) k++; j = k; }
      }
      const text = source.slice(i, j);
      push('number', text, startLine, startCol);
      advance(text);
      continue;
    }

    // identifiers / keywords
    if (IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < n && IDENT_PART.test(source[j]!)) j++;
      const text = source.slice(i, j);
      push('ident', text, startLine, startCol);
      advance(text);
      continue;
    }

    // multi-character symbols (longest first)
    let matched = false;
    for (const sym of MULTI_SYMBOLS) {
      if (source.startsWith(sym, i)) { push('sym', sym, startLine, startCol); advance(sym); matched = true; break; }
    }
    if (matched) continue;

    // reject stray single `&` `|`
    if (ch === '&' || ch === '|') throw new DslError(`unexpected character '${ch}'`, startLine, startCol, 'lex');

    // single-character symbols
    if (SYMBOLS.has(ch)) { push('sym', ch, startLine, startCol); advance(ch); continue; }

    throw new DslError(`unexpected character '${ch}'`, startLine, startCol, 'lex');
  }

  // trailing nl + eof
  if (tokens.length > 0 && tokens[tokens.length - 1]!.type !== 'nl') push('nl', '\n', line, col);
  push('eof', '', line, col);
  return tokens;
}
