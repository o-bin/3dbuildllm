/** Error kinds produced by the B3D pipeline. */
export type DslErrorKind = 'lex' | 'parse' | 'semantic';

/**
 * A safe, deterministic diagnostic. `line` is 1-based. No `eval`/`Function`
 * is ever used; all errors are constructed explicitly.
 */
export class DslError extends Error {
  override readonly name = 'DslError';
  readonly kind: DslErrorKind;
  readonly line: number;
  readonly col: number;

  constructor(message: string, line: number, col = 1, kind: DslErrorKind = 'semantic') {
    super(message);
    this.kind = kind;
    this.line = line;
    this.col = col;
  }

  /** `L<line>: message` for the status bar. */
  override toString(): string {
    return `L${this.line}: ${this.message}`;
  }
}
