import type {
  ArchSpanStmt, Axis, BinOp, CallArg, CreateForm, CreateShape, CreateStmt, CreateStmtInner, DslType,
  Expr, FnDef, FnStmt, LinkAlign, Param, ParamValue, PointBlock, PointStmt, PrimKind,
  Statement, StructParam, VerifyRef,
} from './ast';
import { NODE_PROPS } from './ast';
import { DslError } from './errors';
import { BUILTIN_NAMES } from './expr';
import { lex, type Token } from './lexer';

const PRIMITIVES = new Set<PrimKind>(['box', 'sphere', 'cylinder', 'cone', 'torus', 'plane']);
const DSL_TYPES = new Set<DslType>(['int', 'float', 'vec3', 'list']);
const MEMBER = new Set(['x', 'y', 'z']);
const VECTOR_KEYS = new Set(['at', 'offset', 'rot', 'point']);
const ENUM_KEYS = new Set(['mode', 'falloff', 'type', 'axis', 'dir', 'material', 'name']);
const AXES = new Set<Axis>(['x', 'y', 'z']);

/** Recursive-descent parser. Produces an AST; no evaluation here. */
export function parse(source: string): Statement[] {
  const tokens = lex(source);
  const p = new Parser(tokens);
  return p.parseProgram(false);
}

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  // ---- token helpers ----
  private peek(off = 0): Token { return this.tokens[this.pos + off] ?? this.tokens[this.tokens.length - 1]!; }
  private next(): Token { return this.tokens[this.pos++] ?? this.peek(); }
  private atEnd(): boolean { return this.peek().type === 'eof'; }
  private skipNl(): void { while (this.peek().type === 'nl') this.pos++; }
  private error(msg: string, t: Token = this.peek()): never { throw new DslError(msg, t.line, t.col, 'parse'); }
  private isSym(v: string, off = 0): boolean { return this.peek(off).type === 'sym' && this.peek(off).value === v; }
  private isKw(w: string, off = 0): boolean { return this.peek(off).type === 'ident' && this.peek(off).value === w; }

  private expectSym(sym: string): Token {
    const t = this.peek();
    if (t.type !== 'sym' || t.value !== sym) this.error(`expected '${sym}' but found '${t.value || t.type}'`, t);
    return this.next();
  }

  // ---- program ----
  parseProgram(stopAtBrace: boolean): Statement[] {
    const stmts: Statement[] = [];
    this.skipNl();
    while (!this.atEnd()) {
      if (this.isSym('}')) {
        if (stopAtBrace) break;
        this.error(`unexpected '}'`, this.peek());
      }
      stmts.push(this.parseStatement());
      // statement must end at newline, '}', or eof
      if (this.peek().type === 'nl') { this.skipNl(); }
      else if (this.isSym('}') || this.isSym('{')) { /* ok */ }
      else if (!this.atEnd()) this.error(`expected end of line but found '${this.peek().value}'`, this.peek());
    }
    return stmts;
  }

  // ---- statements ----
  private parseStatement(): Statement {
    const kw = this.peek();
    if (kw.type !== 'ident') this.error(`expected a statement keyword but found '${kw.value || kw.type}'`, kw);
    const word = kw.value;
    const line = kw.line;
    const col = kw.col;

    // let x = expr   |   let x:int|float|vec3|list = expr   (B3D v5 optional type)
    if (word === 'let') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected variable name after 'let'`, name);
      this.next();
      const type = this.readTypeAnnot();
      this.expectSym('=');
      const expr = this.parseExpr();
      const base: Statement = { kind: 'let', name: name.value, expr, line, col };
      return type === undefined ? base : { ...base, type };
    }

    // B3D v5 `push listIdent expr`
    if (word === 'push') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected list variable name after 'push'`, name);
      this.next();
      const expr = this.parseExpr();
      return { kind: 'push', name: name.value, expr, line, col };
    }

    // struct Name(params) { ... }
    if (word === 'struct') return this.parseStructDef(line, col);

    // B3D v3: fn name(params) = expr  |  fn name(params) { ... return expr }
    if (word === 'fn') return this.parseFnDef(line, col);

    // if cond { ... } else if ... else { ... }
    if (word === 'if') return this.parseIf(line, col);

    // for ident in start..end [step expr] { ... }
    if (word === 'for') return this.parseFor(line, col);

    // mat name key:value ...
    if (word === 'mat') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected material name after 'mat'`, name);
      this.next();
      const params = this.readParams();
      return { kind: 'mat', name: name.value, params, line, col };
    }

    // material name | material default
    if (word === 'material') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected material name after 'material'`, name);
      this.next();
      return { kind: 'material', name: name.value, line, col };
    }

    // group [name] { ... }
    if (word === 'group') {
      this.next();
      let name: string | undefined;
      if (this.peek().type === 'ident' && !this.isSym('{')) { name = this.peek().value; this.next(); }
      this.skipNl();
      this.expectSym('{');
      this.skipNl();
      const body = this.parseProgram(true);
      this.expectSym('}');
      const g: Statement = name === undefined
        ? { kind: 'group', body, line, col }
        : { kind: 'group', name, body, line, col };
      return g;
    }

    // plain primitives
    if (PRIMITIVES.has(word as PrimKind)) {
      this.next();
      const params = this.readParams();
      return { kind: 'primitive', prim: word as PrimKind, params, line, col };
    }

    // lathe params { point r y ... + let/if/for }
    if (word === 'lathe') {
      this.next();
      const params = this.readParams();
      const block = this.readPointBlock(2);
      return { kind: 'lathe', params, block, line, col };
    }

    // extrude params { point x y ... }  / profile alias (flat depth:0)
    if (word === 'extrude' || word === 'profile') {
      const flatKeyword = word === 'profile';
      this.next();
      const params = this.readParams();
      const block = this.readPointBlock(2);
      return { kind: 'extrude', params, block, flat: flatKeyword, line, col };
    }

    // B3D v3: tube params { point x,y,z ... + let/if/for }
    if (word === 'tube') {
      this.next();
      const params = this.readParams();
      const block = this.readPointBlock(3);
      return { kind: 'tube', params, block, line, col };
    }

    // B3D v3 + v4: anchor <name> at:x,y,z [dir:nx,ny,nz] [up:ux,uy,uz]  (invisible local-space reference; 0 triangles)
    if (word === 'anchor') {
      this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'ident') this.error(`expected anchor name after 'anchor'`, nameTok);
      this.next();
      // `at` keyword + ':' then 3-component vector
      if (this.isKw('at')) this.next(); else this.error(`expected 'at:x,y,z' after anchor name`, this.peek());
      if (this.isSym(':')) this.next();
      const at = this.readVec3();
      // optional oriented-anchor vectors (B3D v4)
      let dir: [Expr, Expr, Expr] | undefined;
      let up: [Expr, Expr, Expr] | undefined;
      for (;;) {
        if (this.isKw('dir')) { this.next(); if (this.isSym(':')) this.next(); dir = this.readVec3(); continue; }
        if (this.isKw('up')) { this.next(); if (this.isSym(':')) this.next(); up = this.readVec3(); continue; }
        break;
      }
      const base = { kind: 'anchor' as const, name: nameTok.value, at, line, col };
      return { ...base, ...(dir ? { dir } : {}), ...(up ? { up } : {}) };
    }

    // B3D v3 verifiers (non-destructive contracts; 0 triangles)
    if (word === 'assert') {
      this.next();
      const expr = this.parseExpr();
      return { kind: 'assert', expr, line, col };
    }
    if (word === 'verify_touch') {
      this.next();
      const a = this.readVerifyRef();
      const b = this.readVerifyRef();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.02 });
      return { kind: 'verify_touch', a, b, tol, line, col };
    }
    if (word === 'verify_seated') {
      this.next();
      const top = this.readVerifyRef();
      const base = this.readVerifyRef();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.03 });
      return { kind: 'verify_seated', top, base, tol, line, col };
    }
    if (word === 'verify_grounded') {
      this.next();
      const node = this.readVerifyRef();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.03 });
      return { kind: 'verify_grounded', node, tol, line, col };
    }
    if (word === 'verify_apart') {
      this.next();
      const a = this.readVerifyRef();
      const b = this.readVerifyRef();
      const min = this.readNamedExprOpt('min', { kind: 'num', value: 0 });
      return { kind: 'verify_apart', a, b, min, line, col };
    }

    // ---------------- B3D v4: coherence verifiers (non-destructive contracts; 0 triangles) ----------------
    if (word === 'verify_manifold') {
      this.next();
      const node = this.readVerifyRef();
      return { kind: 'verify_manifold', node, line, col };
    }
    if (word === 'verify_connected') {
      this.next();
      const node = this.readVerifyRef();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.03 });
      return { kind: 'verify_connected', node, tol, line, col };
    }
    if (word === 'verify_mesh_apart') {
      this.next();
      const a = this.readVerifyRef();
      const b = this.readVerifyRef();
      const min = this.readNamedExprOpt('min', { kind: 'num', value: 0 });
      return { kind: 'verify_mesh_apart', a, b, min, line, col };
    }
    if (word === 'verify_inside') {
      this.next();
      const inner = this.readVerifyRef();
      const outer = this.readVerifyRef();
      const margin = this.readNamedExprOpt('margin', { kind: 'num', value: 0.01 });
      return { kind: 'verify_inside', inner, outer, margin, line, col };
    }
    if (word === 'verify_symmetric') {
      this.next();
      const node = this.readVerifyRef();
      // axis:x|y|z (named `axis`, canonical colon) — required
      let axis: Axis = 'x';
      if (this.isKw('axis')) { this.next(); if (this.isSym(':')) this.next(); }
      const axisTok = this.peek();
      if (axisTok.type !== 'ident' || !AXES.has(axisTok.value as Axis)) this.error(`verify_symmetric axis must be x|y|z`, axisTok);
      axis = axisTok.value as Axis; this.next();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.01 });
      return { kind: 'verify_symmetric', node, axis, tol, line, col };
    }
    if (word === 'verify_upright') {
      this.next();
      const node = this.readVerifyRef();
      const maxTilt = this.readNamedExprOpt('maxTilt', { kind: 'num', value: 1.0 });
      return { kind: 'verify_upright', node, maxTilt, line, col };
    }
    if (word === 'verify_no_duplicates') {
      this.next();
      const node = this.readVerifyRef();
      const tol = this.readNamedExprOpt('tol', { kind: 'num', value: 0.01 });
      return { kind: 'verify_no_duplicates', node, tol, line, col };
    }
    if (word === 'verify_single_component') {
      this.next();
      const node = this.readVerifyRef();
      return { kind: 'verify_single_component', node, line, col };
    }
    if (word === 'verify_no_self_intersect') {
      this.next();
      const node = this.readVerifyRef();
      return { kind: 'verify_no_self_intersect', node, line, col };
    }

    // ---------------- B3D v4: active kinematic assembly ----------------
    // link <sourceRef> to <targetRef> [align:none|opposite|parallel]
    if (word === 'link') {
      this.next();
      const source = this.readVerifyRef();
      if (this.isKw('to')) this.next(); else this.error(`expected 'to' in 'link <sourceRef> to <targetRef>'`, this.peek());
      const target = this.readVerifyRef();
      let align: LinkAlign = 'none';
      if (this.isKw('align')) {
        this.next(); if (this.isSym(':')) this.next();
        const aTok = this.peek();
        if (aTok.type !== 'ident' || (aTok.value !== 'none' && aTok.value !== 'opposite' && aTok.value !== 'parallel')) {
          this.error(`align must be none|opposite|parallel`, aTok);
        }
        align = aTok.value as LinkAlign; this.next();
      }
      return { kind: 'link', source, target, align, line, col };
    }
    // link_span <barNode> from <refA> to <refB> [axis:x|y|z]
    if (word === 'link_span') {
      this.next();
      const bar = this.readVerifyRef();
      if (this.isKw('from')) this.next(); else this.error(`expected 'from' in 'link_span <bar> from <a> to <b>'`, this.peek());
      const a = this.readVerifyRef();
      if (this.isKw('to')) this.next(); else this.error(`expected 'to' in 'link_span <bar> from <a> to <b>'`, this.peek());
      const b = this.readVerifyRef();
      let axis: Axis = 'y';
      if (this.isKw('axis')) {
        this.next(); if (this.isSym(':')) this.next();
        const axisTok = this.peek();
        if (axisTok.type !== 'ident' || !AXES.has(axisTok.value as Axis)) this.error(`link_span axis must be x|y|z`, axisTok);
        axis = axisTok.value as Axis; this.next();
      }
      return { kind: 'link_span', bar, a, b, axis, line, col };
    }

    if (word === 'at') { this.next(); if (this.isSym(':')) this.next(); return { kind: 'at', v: this.readVec3(), line, col }; }

    // ---------------- B3D v5: create mesh|surface|loft ----------------
    if (word === 'create') return this.parseCreate(line, col);

    // ---------------- B3D v5: arch_span ----------------
    if (word === 'arch_span') return this.parseArchSpan(line, col);

    // transforms & organization
    if (word === 'rot') { this.next(); if (this.isSym(':')) this.next(); return { kind: 'rot', v: this.readVec3(), line, col }; }
    if (word === 'scale') { this.next(); if (this.isSym(':')) this.next(); return { kind: 'scale', v: this.readScale(), line, col }; }
    if (word === 'mirror') {
      this.next();
      const axis = this.peek();
      if (axis.type !== 'ident' || !AXES.has(axis.value as Axis)) this.error(`mirror expects axis x|y|z`, axis);
      this.next();
      return { kind: 'mirror', axis: axis.value as Axis, line, col };
    }
    if (word === 'array') {
      this.next();
      const params = this.readParams();
      return this.buildArray(params, line, col);
    }
    if (word === 'radial') {
      this.next();
      const params = this.readParams();
      return this.buildRadial(params, line, col);
    }

    // mesh modifiers
    if (word === 'subdivide') { this.next(); return { kind: 'subdivide', level: this.readLevelParam(), line, col }; }
    if (word === 'sculpt') { this.next(); return { kind: 'sculpt', params: this.readSculptParams(), line, col }; }
    if (word === 'displace') { this.next(); return { kind: 'displace', params: this.readParams(), line, col }; }
    if (word === 'deform') { this.next(); return { kind: 'deform', params: this.readParams(), line, col }; }
    if (word === 'smooth') return this.parseSmooth(line, col);
    // B3D v5.5 sculpt_curve / sculpt_stroke (surface-conforming sculpt along a curve)
    if (word === 'sculpt_curve' || word === 'sculpt_stroke') { this.next(); return { kind: 'sculpt_curve', params: this.readParams(), line, col }; }
    // B3D v5.5 remesh (mesh OR group)
    if (word === 'remesh') { this.next(); return { kind: 'remesh', params: this.readParams(), line, col }; }
    // B3D v5.5 dyntopo
    if (word === 'dyntopo') return this.parseDyntopo(line, col);

    // NEW: user-defined struct call `Name(arg, k:expr, k=expr, name:ident, ...)`
    if (!KEYWORDS.has(word) && this.isSym('(', 1)) return this.parseStructCall(line, col);

    this.error(`unknown statement keyword '${word}'`, kw);
  }

  // ---- B3D v5.5 dyntopo ----
  private parseDyntopo(line: number, col: number): Statement {
    this.next(); // 'dyntopo'
    // `dyntopo flood`
    if (this.isKw('flood')) { this.next(); return { kind: 'dyntopo', params: [], flood: true, line, col }; }
    const params = this.readParams();
    return { kind: 'dyntopo', params, line, col };
  }

  // ---- B3D v5.5 smooth (Laplacian default + Taubin) ----
  private parseSmooth(line: number, col: number): Statement {
    this.next(); // 'smooth'
    let bareIterations: Expr | undefined;
    // existing `smooth n` / `smooth iterations:n`
    if (this.peek().type === 'number' || this.isSym('(') || this.isSym('-') || this.isSym('+')) {
      bareIterations = this.parseExpr();
    }
    const keyed: Param[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); this.next(); // key ':'
      keyed.push({ key: keyTok.value, value: this.readParamValue(keyTok.value), line: keyTok.line });
    }
    const findK = (name: string): Param | undefined => keyed.find((p) => p.key === name);
    let iterations: Expr = { kind: 'num', value: 1 };
    const iterP = findK('iterations');
    if (iterP && iterP.value.kind === 'expr') iterations = iterP.value.expr;
    else if (bareIterations) iterations = bareIterations;
    const out: Statement = { kind: 'smooth', iterations, line, col };
    const mode = findK('mode');
    if (mode && mode.value.kind === 'ident') {
      if (mode.value.value !== 'laplacian' && mode.value.value !== 'taubin') this.error(`smooth mode must be laplacian|taubin`, { type: 'ident', value: mode.value.value, line, col });
      (out as { mode?: string }).mode = mode.value.value;
    } else if (mode && mode.value.kind === 'expr' && mode.value.expr.kind === 'var') {
      const v = mode.value.expr.name; if (v !== 'laplacian' && v !== 'taubin') this.error(`smooth mode must be laplacian|taubin`, { type: 'ident', value: v, line, col });
      (out as { mode?: string }).mode = v;
    }
    const lambdaP = findK('lambda'); const muP = findK('mu');
    if (lambdaP && lambdaP.value.kind === 'expr') (out as { lambda?: Expr }).lambda = lambdaP.value.expr;
    if (muP && muP.value.kind === 'expr') (out as { mu?: Expr }).mu = muP.value.expr;
    return out;
  }

  // ---- B3D v5: optional `:type` annotation ----
  private readTypeAnnot(): DslType | undefined {
    if (!this.isSym(':')) return undefined;
    this.next();
    const t = this.peek();
    if (t.type !== 'ident' || !DSL_TYPES.has(t.value as DslType)) this.error(`expected type int|float|vec3|list`, t);
    this.next();
    return t.value as DslType;
  }

  // ---- B3D v5: create mesh|surface|loft { ... } ----
  private parseCreate(line: number, col: number): CreateStmt {
    this.next(); // 'create'
    const formTok = this.peek();
    if (formTok.type !== 'ident' || (formTok.value !== 'mesh' && formTok.value !== 'surface' && formTok.value !== 'loft' && formTok.value !== 'sdf')) {
      this.error(`expected 'mesh' | 'surface' | 'loft' | 'sdf' after 'create'`, formTok);
    }
    const form = formTok.value as CreateForm;
    this.next();

    let uSegs: Expr | undefined;
    let vSegs: Expr | undefined;
    let uClosed: boolean | undefined;
    let vClosed: boolean | undefined;
    let capStart: boolean | undefined;
    let capEnd: boolean | undefined;

    // read params (uSegs/vSegs/caps + material + name) until '{'
    const params: Param[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); // key
      this.next(); // ':'
      const key = keyTok.value;
      if (key === 'uSegs') { uSegs = this.parseExpr(); continue; }
      if (key === 'vSegs') { vSegs = this.parseExpr(); continue; }
      if (key === 'uClosed') { uClosed = this.readBoolValue(); continue; }
      if (key === 'vClosed') { vClosed = this.readBoolValue(); continue; }
      if (key === 'capStart') { capStart = this.readBoolValue(); continue; }
      if (key === 'capEnd') { capEnd = this.readBoolValue(); continue; }
      // B3D v5.5 create sdf `bounds:auto | minX,minY,minZ,maxX,maxY,maxZ`
      if (form === 'sdf' && key === 'bounds') {
        const t = this.peek();
        if (t.type === 'ident' && t.value === 'auto') { this.next(); params.push({ key, value: { kind: 'ident', value: 'auto' }, line: keyTok.line }); continue; }
        params.push({ key, value: { kind: 'vec', value: this.readVecN(6) }, line: keyTok.line }); continue;
      }
      // B3D v5.6e create sdf `resolution:auto`
      if (form === 'sdf' && key === 'resolution') {
        const t = this.peek();
        if (t.type === 'ident' && t.value === 'auto') { this.next(); params.push({ key, value: { kind: 'ident', value: 'auto' }, line: keyTok.line }); continue; }
      }
      // material / inline / name -> reuse readParamValue
      params.push({ key, value: this.readParamValue(key), line: keyTok.line });
    }

    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    if (form === 'sdf') {
      const sdfBlock = this.parseSdfBlock();
      this.expectSym('}');
      const base: CreateStmt = { kind: 'create', form, params, block: [], sdfBlock, line, col };
      return base;
    }
    const block = this.parseCreateBlock();
    this.expectSym('}');

    const base: CreateStmt = { kind: 'create', form, params, block, line, col };
    const out: CreateStmt = { ...base };
    if (uClosed !== undefined) out.uClosed = uClosed;
    if (vClosed !== undefined) out.vClosed = vClosed;
    if (capStart !== undefined) out.capStart = capStart;
    if (capEnd !== undefined) out.capEnd = capEnd;
    if (uSegs !== undefined) out.uSegs = uSegs;
    if (vSegs !== undefined) out.vSegs = vSegs;
    return out;
  }

  private readBoolValue(): boolean {
    const t = this.peek();
    if (t.type === 'ident' && t.value === 'true') { this.next(); return true; }
    if (t.type === 'ident' && t.value === 'false') { this.next(); return false; }
    this.error(`expected bool true|false`, t);
  }

  private parseCreateBlock(): CreateStmtInner[] {
    const out: CreateStmtInner[] = [];
    this.skipNl();
    while (!this.atEnd()) {
      if (this.isSym('}')) break;
      out.push(this.parseCreateStmt());
      if (this.peek().type === 'nl') this.skipNl();
    }
    if (this.atEnd()) this.error(`unclosed '{' block`);
    return out;
  }

  private parseCreateStmt(): CreateStmtInner {
    const kw = this.peek();
    if (kw.type !== 'ident') this.error(`expected let/if/for/push/vert/tri/quad/point/ring/return`, kw);
    const line = kw.line; const col = kw.col;

    if (kw.value === 'let') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected variable name after 'let'`, name);
      this.next();
      const type = this.readTypeAnnot();
      this.expectSym('=');
      const expr = this.parseExpr();
      const base: CreateStmtInner = { kind: 'let', name: name.value, expr, line, col };
      return type === undefined ? base : { ...base, type };
    }
    if (kw.value === 'push') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected list variable name after 'push'`, name);
      this.next();
      const expr = this.parseExpr();
      return { kind: 'push', name: name.value, expr, line, col };
    }
    if (kw.value === 'if') return this.parseCreateIf(line, col);
    if (kw.value === 'for') {
      this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'ident') this.error(`expected loop variable after 'for'`, nameTok);
      if (KEYWORDS.has(nameTok.value)) this.error(`loop variable '${nameTok.value}' collides with a keyword`, nameTok);
      const name = nameTok.value;
      this.next();
      if (!this.isKw('in')) this.error(`expected 'in' after loop variable`, this.peek());
      this.next();
      const start = this.parseExpr();
      let inclusive = false;
      if (this.isSym('..=')) { inclusive = true; this.next(); } else if (this.isSym('..')) { this.next(); } else this.error(`expected '..' or '..=' range`, this.peek());
      const end = this.parseExpr();
      let step: Expr | undefined;
      if (this.isKw('step')) { this.next(); step = this.parseExpr(); }
      this.skipNl();
      this.expectSym('{');
      this.skipNl();
      const body = this.parseCreateBlock();
      this.expectSym('}');
      const out: CreateStmtInner = step === undefined
        ? { kind: 'for', name, start, end, inclusive, body, line, col }
        : { kind: 'for', name, start, end, step, inclusive, body, line, col };
      return out;
    }
    if (kw.value === 'vert') {
      this.next();
      // `vert(x,y,z)` / `vert(vec3)` (parens canonical) OR bare `vert x,y,z`
      const paren = this.isSym('(');
      if (paren) this.next();
      const coords = this.readVec3OrSingleCoords();
      if (paren) this.expectSym(')');
      return { kind: 'vert', coords, line, col };
    }
    if (kw.value === 'tri') {
      this.next();
      const i0 = this.parseExpr();
      if (this.isSym(',')) this.next();
      const i1 = this.parseExpr();
      if (this.isSym(',')) this.next();
      const i2 = this.parseExpr();
      return { kind: 'tri', i0, i1, i2, line, col };
    }
    if (kw.value === 'quad') {
      this.next();
      const i0 = this.parseExpr();
      if (this.isSym(',')) this.next(); const i1 = this.parseExpr();
      if (this.isSym(',')) this.next(); const i2 = this.parseExpr();
      if (this.isSym(',')) this.next(); const i3 = this.parseExpr();
      return { kind: 'quad', i0, i1, i2, i3, line, col };
    }
    if (kw.value === 'point') {
      this.next();
      const coords = this.readVec3OrSingleCoords();
      return { kind: 'point', coords, line, col };
    }
    if (kw.value === 'ring') {
      this.next();
      if (this.isSym(':')) this.next();
      const ring = this.parseExpr();
      return { kind: 'ring', ring, line, col };
    }
    if (kw.value === 'return') {
      this.next();
      const expr = this.parseExpr();
      return { kind: 'return', expr, line, col };
    }
    this.error(`unknown create statement '${kw.value}'`, kw);
  }

  private parseCreateIf(line: number, col: number): CreateStmtInner {
    this.next(); // 'if'
    const cond = this.parseExpr();
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const then = this.parseCreateBlock();
    this.expectSym('}');
    let elseBranch: CreateStmtInner[] | undefined;
    const savedPos = this.pos;
    this.skipNl();
    if (this.isKw('else')) {
      this.next();
      if (this.isKw('if')) { elseBranch = [this.parseCreateIf(this.peek().line, this.peek().col)]; }
      else {
        this.skipNl(); this.expectSym('{'); this.skipNl();
        elseBranch = this.parseCreateBlock(); this.expectSym('}');
      }
    } else { this.pos = savedPos; }
    const out: CreateStmtInner = elseBranch === undefined
      ? { kind: 'if', cond, then, line, col }
      : { kind: 'if', cond, then, else: elseBranch, line, col };
    return out;
  }

  // ---- B3D v5 arch_span ----
  private parseArchSpan(line: number, col: number): ArchSpanStmt {
    this.next(); // 'arch_span'
    let shape: CreateShape = 'semicircle';
    let rise: Expr | undefined;
    let radius: Expr = { kind: 'num', value: 0.05 };
    let segments = 32;
    let radialSegments = 10;
    let up: [Expr, Expr, Expr] | undefined;
    let pin: 'ground' | 'structure' = 'structure';
    const params: Param[] = [];

    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); const key = keyTok.value; this.next(); // ':'
      if (key === 'shape') {
        const s = this.peek();
        if (s.type !== 'ident' || (s.value !== 'semicircle' && s.value !== 'catenary' && s.value !== 'parabola')) this.error(`shape must be semicircle|catenary|parabola`, s);
        shape = s.value as CreateShape; this.next(); continue;
      }
      if (key === 'rise') { rise = this.parseExpr(); continue; }
      if (key === 'radius') { radius = this.parseExpr(); continue; }
      if (key === 'segments') { segments = Math.max(1, Math.floor(this.evalIntToken())); continue; }
      if (key === 'radialSegments') { radialSegments = Math.max(3, Math.floor(this.evalIntToken())); continue; }
      if (key === 'up') { up = this.readVec3(); continue; }
      if (key === 'pin') {
        const p = this.peek();
        if (p.type !== 'ident' || (p.value !== 'ground' && p.value !== 'structure')) this.error(`pin must be ground|structure`, p);
        pin = p.value as 'ground' | 'structure'; this.next(); continue;
      }
      params.push({ key, value: this.readParamValue(key), line: keyTok.line });
    }

    // from / to required
    this.skipNl();
    if (!this.isKw('from')) this.error(`arch_span requires 'from <refA>'`, this.peek());
    this.next();
    const from = this.readVerifyRef();
    this.skipNl();
    if (!this.isKw('to')) this.error(`arch_span requires 'to <refB>'`, this.peek());
    this.next();
    const to = this.readVerifyRef();

    // trailing material/name params after to
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); this.next();
      params.push({ key: keyTok.value, value: this.readParamValue(keyTok.value), line: keyTok.line });
    }

    const base: ArchSpanStmt = { kind: 'arch_span', shape, radius, segments, radialSegments, pin, from, to, params, line, col };
    const out: ArchSpanStmt = { ...base };
    if (rise !== undefined) out.rise = rise;
    if (up !== undefined) out.up = up;
    return out;
  }

  /** read a numeric expression token for integer segment counts. */
  private evalIntToken(): number {
    // only literal integers supported in these positions for simplicity + safety; full exprs handled by caller otherwise
    const t = this.peek();
    if (t.type === 'number') { this.next(); const n = Number(t.value); if (!Number.isFinite(n)) this.error(`bad number`, t); return n; }
    this.error(`expected integer segment count`, t);
  }

  // ---- struct ----
  private parseStructDef(line: number, col: number): Statement {
    this.next(); // 'struct'
    const nameTok = this.peek();
    if (nameTok.type !== 'ident') this.error(`expected struct name after 'struct'`, nameTok);
    if (KEYWORDS.has(nameTok.value)) this.error(`struct name '${nameTok.value}' collides with a keyword`, nameTok);
    if (nameTok.value === 'name') this.error(`struct name 'name' is reserved`, nameTok);
    const name = nameTok.value;
    this.next();
    this.expectSym('(');
    this.skipNl();
    const params: StructParam[] = [];
    if (!this.isSym(')')) {
      for (;;) {
        const pTok = this.peek();
        if (pTok.type !== 'ident') this.error(`expected parameter name in struct '${name}'`, pTok);
        if (pTok.value === 'name') this.error(`parameter name 'name' is reserved for instance naming`, pTok);
        if (KEYWORDS.has(pTok.value)) this.error(`parameter name '${pTok.value}' collides with a keyword`, pTok);
        const pname = pTok.value;
        this.next();
        const ptype = this.readTypeAnnot(); // B3D v5 `:type`
        let dflt: Expr | undefined;
        if (this.isSym('=')) { this.next(); dflt = this.parseExpr(); }
        let sp: StructParam = dflt === undefined
          ? { name: pname, line: pTok.line, col: pTok.col }
          : { name: pTok.value, default: dflt, line: pTok.line, col: pTok.col };
        if (ptype !== undefined) sp = { ...sp, type: ptype };
        params.push(sp);
        if (this.isSym(',')) { this.next(); this.skipNl(); continue; }
        break;
      }
    }
    this.skipNl();
    this.expectSym(')');
    // reject duplicate param names
    const seen = new Set<string>();
    for (const p of params) { if (seen.has(p.name)) this.error(`duplicate parameter '${p.name}' in struct '${name}'`, { type: 'ident', value: p.name, line: p.line, col: p.col }); seen.add(p.name); }
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const body = this.parseProgram(true);
    this.expectSym('}');
    return { kind: 'struct', name, params, body, line, col };
  }

  private parseStructCall(line: number, col: number): Statement {
    const name = this.next().value; // ident
    this.expectSym('(');
    this.skipNl();
    const args: CallArg[] = [];
    let instanceName: string | undefined;
    let sawNamed = false;
    if (!this.isSym(')')) {
      for (;;) {
        // named argument? `ident ':' expr` or `ident '=' expr`
        if (this.peek().type === 'ident' && (this.isSym(':', 1) || this.isSym('=', 1))) {
          const keyTok = this.next(); // key
          this.next(); // ':' or '='
          // optional instance name: `name:ident` / `name=ident`
          if (keyTok.value === 'name' && this.peek().type === 'ident' && (this.isSym(',', 1) || this.isSym(')', 1))) {
            instanceName = this.next().value;
            sawNamed = true;
          } else {
            const expr = this.parseExpr();
            args.push({ kind: 'named', name: keyTok.value, expr, line: keyTok.line, col: keyTok.col });
            sawNamed = true;
          }
        } else {
          if (sawNamed) this.error(`positional argument after named argument in call to '${name}'`, this.peek());
          const expr = this.parseExpr();
          args.push({ kind: 'pos', expr });
        }
        if (this.isSym(',')) { this.next(); this.skipNl(); continue; }
        break;
      }
    }
    this.skipNl();
    this.expectSym(')');
    const base: Statement = { kind: 'structCall', name, args, line, col };
    if (instanceName !== undefined) return { ...base, instanceName };
    return base;
  }

  // ---- if ----
  private parseIf(line: number, col: number): Statement {
    this.next(); // 'if'
    const cond = this.parseExpr();
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const then = this.parseProgram(true);
    this.expectSym('}');
    let elseBranch: Statement[] | undefined;
    const savedPos = this.pos;
    this.skipNl();
    if (this.isKw('else')) {
      this.next(); // 'else'
      if (this.isKw('if')) {
        const inner = this.parseIf(this.peek().line, this.peek().col);
        elseBranch = [inner];
      } else {
        this.skipNl();
        this.expectSym('{');
        this.skipNl();
        elseBranch = this.parseProgram(true);
        this.expectSym('}');
      }
    } else {
      this.pos = savedPos;
    }
    const out: Statement = elseBranch === undefined
      ? { kind: 'if', cond, then, line, col }
      : { kind: 'if', cond, then, else: elseBranch, line, col };
    return out;
  }

  // ---- for ----
  private parseFor(line: number, col: number): Statement {
    this.next(); // 'for'
    const nameTok = this.peek();
    if (nameTok.type !== 'ident') this.error(`expected loop variable after 'for'`, nameTok);
    if (KEYWORDS.has(nameTok.value)) this.error(`loop variable '${nameTok.value}' collides with a keyword`, nameTok);
    const name = nameTok.value;
    this.next();
    if (!this.isKw('in')) this.error(`expected 'in' after loop variable`, this.peek());
    this.next(); // 'in'
    const start = this.parseExpr();
    let inclusive = false;
    if (this.isSym('..=')) { inclusive = true; this.next(); }
    else if (this.isSym('..')) { this.next(); }
    else this.error(`expected '..' or '..=' range in 'for'`, this.peek());
    const end = this.parseExpr();
    let step: Expr | undefined;
    if (this.isKw('step')) { this.next(); step = this.parseExpr(); }
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const body = this.parseProgram(true);
    this.expectSym('}');
    const out: Statement = step === undefined
      ? { kind: 'for', name, start, end, inclusive, body, line, col }
      : { kind: 'for', name, start, end, step, inclusive, body, line, col };
    return out;
  }

  // ---- params ----
  readParams(): Param[] {
    const params: Param[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); // key
      this.next(); // ':'
      const value = this.readParamValue(keyTok.value);
      params.push({ key: keyTok.value, value, line: keyTok.line });
    }
    return params;
  }

  private readParamValue(key: string): ParamValue {
    const t = this.peek();
    if (t.type === 'color') { this.next(); return { kind: 'color', value: t.value }; }
    if (t.type === 'ident' && (t.value === 'true' || t.value === 'false')) {
      this.next(); return { kind: 'bool', value: t.value === 'true' };
    }
    if (VECTOR_KEYS.has(key)) return { kind: 'vec', value: this.readVecN(3) };
    if (ENUM_KEYS.has(key)) {
      if (t.type !== 'ident') this.error(`expected identifier value for '${key}'`, t);
      this.next();
      return { kind: 'ident', value: t.value };
    }
    // numeric expression (supports vars, ops, parens, builtin calls); also allow bare ident var
    const expr = this.parseExpr();
    return { kind: 'expr', expr };
  }

  /** B3D v5.5 sdf params: vector keys read as vec3. */
  readSdfParams(): Param[] {
    const params: Param[] = [];
    const VEC_KEYS = new Set(['center','radii','size','a','b','point','normal','at','rot','scale']);
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); this.next(); // key ':'
      const key = keyTok.value;
      let value;
      if (VEC_KEYS.has(key)) {
        if (key === 'scale' && !this.commaMode()) {
          // `scale:s | vec3`
          const comps: Expr[] = [];
          while (comps.length < 3 && this.isTightAtom(this.peek())) comps.push(this.parseAtom());
          if (comps.length === 0) { const one = this.parseExpr(); value = { kind: 'vec' as const, value: [one, one, one] }; }
          else if (comps.length === 1) value = { kind: 'vec' as const, value: [comps[0]!, comps[0]!, comps[0]!] };
          else value = { kind: 'vec' as const, value: [...this.readVecN(3)] };
        } else value = { kind: 'vec' as const, value: this.readVecN(3) };
      } else value = this.readParamValue(key);
      params.push({ key, value, line: keyTok.line });
    }
    return params;
  }

  /** B3D v5.5 sculpt params: `dir` accepts vec3|dx,dy,dz; `symmetry` ident; `mode`/`falloff` ident. */
  readSculptParams(): Param[] {
    const params: Param[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type !== 'ident') break;
      if (!this.isSym(':', 1)) break;
      const keyTok = this.next(); // key
      this.next(); // ':'
      const key = keyTok.value;
      let value;
      if (key === 'at' || key === 'dir') value = { kind: 'vec' as const, value: this.readVecN(3) };
      else value = this.readParamValue(key);
      params.push({ key, value, line: keyTok.line });
    }
    return params;
  }

  // ---- vectors ----
  readVec3(): [Expr, Expr, Expr] { return this.readVec3OrSingle(); }

  /** B3D v5 `vert(x,y,z)` / `vert(vec3)` / `point ...`. */
  readVec3OrSingleCoords(): Expr[] { return [...this.readVec3OrSingle()]; }

  /**
   * B3D v5 readVec3OrSingle: existing canonical comma `x,y,z` + tight space `x y z`
   * + a SINGLE vec3-typed expression `e` (rewind + parseExpr), desugared to
   * `[e.x, e.y, e.z]` member triple. Pure expr ⇒ triple-eval safe. Strict vec3 type at eval.
   */
  readVec3OrSingle(): [Expr, Expr, Expr] {
    // (A) existing comma form
    if (this.commaMode()) {
      const comps: Expr[] = [this.parseExpr()];
      while (this.isSym(',')) { this.next(); comps.push(this.parseExpr()); }
      if (comps.length !== 3) this.error(`expected 3 components in vector, got ${comps.length}`);
      return [comps[0]!, comps[1]!, comps[2]!];
    }
    // (B) existing tight-atom space form (exactly 3); rewind otherwise
    const mark = this.pos;
    const comps: Expr[] = [];
    while (comps.length < 3 && this.isTightAtom(this.peek())) comps.push(this.parseAtom());
    if (comps.length === 3) return [comps[0]!, comps[1]!, comps[2]!];
    // (C) NEW single vec3 expression
    this.pos = mark;
    const e = this.parseExpr();
    return tripleMember(e);
  }

  readVecN(n: number): Expr[] {
    // B3D v5: 3D contexts accept a single vec3-typed expression.
    if (n === 3) return [...this.readVec3OrSingle()];
    // Canonical COMMA form -> full expressions per component: key:x,y,z  key:x+a,0,-0.5
    // Space form -> only TIGHT atoms (number | ident | paren | +/-number): key:x y z
    if (this.commaMode()) {
      const comps: Expr[] = [this.parseExpr()];
      // only split on TOP-LEVEL commas; commas inside (...) belong to nested builtin calls
      while (this.isSym(',')) { this.next(); comps.push(this.parseExpr()); }
      if (comps.length !== n) this.error(`expected ${n} components in vector, got ${comps.length}`);
      return comps;
    }
    const comps: Expr[] = [];
    while (comps.length < n && this.isTightAtom(this.peek())) comps.push(this.parseAtom());
    if (comps.length !== n) this.error(`expected ${n} components in vector, got ${comps.length}`);
    return comps;
  }

  /**
   * Decide comma-form vs space-form for a vector. Scans forward; tracks parenthesis
   * depth and ONLY counts a top-level `,` (depth === 0). Commas nested inside `(...)`
   * (e.g. multi-arg builtins `at:clamp(x,-1,1),0.5,lerp(0,2,t)`, `atan2(y,x)`) are ignored.
   */
  private commaMode(): boolean {
    let depth = 0;
    for (let k = this.pos; k < this.tokens.length; k++) {
      const t = this.tokens[k]!;
      if (t.type === 'nl' || t.type === 'eof') return false;
      if (t.type !== 'sym') continue;
      const v = t.value;
      if (v === '(') { depth++; continue; }
      if (v === ')') { if (depth === 0) return false; depth--; continue; }
      if (v === '}') { if (depth <= 0) return false; continue; }
      // B3D v5 list brackets: commas inside [...] are not top-level vector commas
      if (v === '[') { depth++; continue; }
      if (v === ']') { if (depth <= 0) return false; depth--; continue; }
      if (v === ',' && depth === 0) return true;
      // a following `key:` at depth 0 means next param, not a vector component
      if (depth === 0 && k > this.pos && (v === ':')) return false;
    }
    return false;
  }

  private readScale(): [Expr, Expr, Expr] {
    if (this.commaMode()) {
      const x = this.parseExpr();
      this.expectSym(',');
      const y = this.parseExpr();
      this.expectSym(',');
      const z = this.parseExpr();
      return [x, y, z];
    }
    const comps: Expr[] = [];
    while (comps.length < 3 && this.isTightAtom(this.peek())) comps.push(this.parseAtom());
    if (comps.length === 1) return [comps[0]!, comps[0]!, comps[0]!]; // uniform
    if (comps.length === 3) return [comps[0]!, comps[1]!, comps[2]!];
    if (comps.length === 0) { const one = this.parseAtom(); return [one, one, one]; }
    this.error(`scale expects 1 or 3 components, got ${comps.length}`);
  }

  private isTightAtom(t: Token): boolean {
    if (t.type === 'number') return true;
    if (this.isSym('(')) return true;
    // optional sign on a number atom: +1 / -0.45
    if ((this.isSym('-') || this.isSym('+')) && this.peek(1).type === 'number') return true;
    if (t.type === 'ident') {
      if (this.isSym(':', 1)) return false;
      return !this.isKeyword(t.value);
    }
    return false;
  }

  private isKeyword(w: string): boolean {
    return KEYWORDS.has(w);
  }

  private parseAtom(): Expr {
    if (this.isSym('(')) {
      this.next();
      const e = this.parseExpr();
      this.expectSym(')');
      return e;
    }
    return this.parseFactor();
  }

  // ---- blocks ----
  /**
   * B3D v3 shared point-collector block. `point x,y[,z]` lines (dims=2 lathe/extrude, dims=3 tube)
   * PLUS embedded `let`, `if / else if / else`, bounded `for`. Recursive. v1 `point x y` unchanged.
   */
  readPointBlock(dims = 2): PointBlock {
    this.skipNl();
    if (!this.isSym('{')) this.error(`expected '{' point block`, this.peek());
    this.next(); // '{'
    this.skipNl();
    const stmts = this.parsePointBlock(true, dims);
    this.expectSym('}');
    return stmts;
  }

  private parsePointBlock(stopAtBrace: boolean, dims: number): PointBlock {
    const out: PointBlock = [];
    this.skipNl();
    while (!this.atEnd()) {
      if (this.isSym('}')) { if (stopAtBrace) break; this.error(`unexpected '}'`, this.peek()); }
      out.push(this.parsePointStmt(dims));
      if (this.peek().type === 'nl') this.skipNl();
    }
    if (this.atEnd() && stopAtBrace) this.error(`unclosed '{' block`);
    return out;
  }

  private parsePointStmt(dims: number): PointStmt {
    const kw = this.peek();
    if (kw.type !== 'ident') this.error(`expected 'point', 'let', 'if', 'for' or '}' inside block`, kw);
    const line = kw.line; const col = kw.col;

    if (kw.value === 'point') {
      this.next();
      // B3D v5 `point vec3Expr` (3D blocks); existing `point x,y[,z]` unchanged
      const coords = (dims === 3) ? [...this.readVec3OrSingle()] : this.readVecN(dims);
      return { kind: 'point', coords, line, col };
    }

    if (kw.value === 'let') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected variable name after 'let'`, name);
      this.next();
      const type = this.readTypeAnnot();
      this.expectSym('=');
      const expr = this.parseExpr();
      const base: PointStmt = { kind: 'let', name: name.value, expr, line, col };
      return type === undefined ? base : { ...base, type };
    }

    if (kw.value === 'push') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected list variable name after 'push'`, name);
      this.next();
      const expr = this.parseExpr();
      return { kind: 'push', name: name.value, expr, line, col };
    }

    if (kw.value === 'if') return this.parsePointIf(line, col, dims);

    if (kw.value === 'for') {
      this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'ident') this.error(`expected loop variable after 'for'`, nameTok);
      if (KEYWORDS.has(nameTok.value)) this.error(`loop variable '${nameTok.value}' collides with a keyword`, nameTok);
      const name = nameTok.value;
      this.next();
      if (!this.isKw('in')) this.error(`expected 'in' after loop variable`, this.peek());
      this.next();
      const start = this.parseExpr();
      let inclusive = false;
      if (this.isSym('..=')) { inclusive = true; this.next(); }
      else if (this.isSym('..')) { this.next(); }
      else this.error(`expected '..' or '..=' range in 'for'`, this.peek());
      const end = this.parseExpr();
      let step: Expr | undefined;
      if (this.isKw('step')) { this.next(); step = this.parseExpr(); }
      this.skipNl();
      this.expectSym('{');
      this.skipNl();
      const body = this.parsePointBlock(true, dims);
      this.expectSym('}');
      const out: PointStmt = step === undefined
        ? { kind: 'for', name, start, end, inclusive, body, line, col }
        : { kind: 'for', name, start, end, step, inclusive, body, line, col };
      return out;
    }

    this.error(`expected 'point', 'let', 'if', 'for' inside block but found '${kw.value}'`, kw);
  }

  private parsePointIf(line: number, col: number, dims: number): PointStmt {
    this.next(); // 'if'
    const cond = this.parseExpr();
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const then = this.parsePointBlock(true, dims);
    this.expectSym('}');
    let elseBranch: PointBlock | undefined;
    const savedPos = this.pos;
    this.skipNl();
    if (this.isKw('else')) {
      this.next(); // 'else'
      if (this.isKw('if')) {
        const inner = this.parsePointIf(this.peek().line, this.peek().col, dims);
        elseBranch = [inner];
      } else {
        this.skipNl();
        this.expectSym('{');
        this.skipNl();
        elseBranch = this.parsePointBlock(true, dims);
        this.expectSym('}');
      }
    } else {
      this.pos = savedPos;
    }
    const out: PointStmt = elseBranch === undefined
      ? { kind: 'if', cond, then, line, col }
      : { kind: 'if', cond, then, else: elseBranch, line, col };
    return out;
  }

  // ---- modifier param helpers ----
  private readLevelParam(): Expr {
    // subdivide level:N  (or bare number)
    if (this.isKw('level') && this.isSym(':', 1)) { this.next(); this.next(); return this.parseExpr(); }
    return this.parseExpr();
  }

  private buildArray(params: Param[], line: number, col: number): Statement {
    const count = findParam(params, 'count');
    if (!count) this.error(`array requires count:N`, this.peek());
    const offset = findParam(params, 'offset');
    let off: [Expr, Expr, Expr] = [{ kind: 'num', value: 0 }, { kind: 'num', value: 0 }, { kind: 'num', value: 0 }];
    if (offset && offset.value.kind === 'vec') {
      const v = offset.value.value;
      off = [v[0]!, v[1]!, v[2]!];
    }
    return { kind: 'array', count: paramToExpr(count), offset: off, line, col };
  }

  private buildRadial(params: Param[], line: number, col: number): Statement {
    const count = findParam(params, 'count');
    if (!count) this.error(`radial requires count:N`, this.peek());
    const axisP = findParam(params, 'axis');
    let axis: Axis = 'y';
    if (axisP && axisP.value.kind === 'ident') {
      if (!AXES.has(axisP.value.value as Axis)) this.error(`radial axis must be x|y|z`, this.peek());
      axis = axisP.value.value as Axis;
    }
    return { kind: 'radial', count: paramToExpr(count), axis, line, col };
  }

  // ---- B3D v3: verifier refs ----
  readVerifyRef(): VerifyRef {
    const line = this.peek().line; const col = this.peek().col;
    // `at:x,y,z` literal point
    if (this.isKw('at') && this.isSym(':', 1)) {
      this.next(); this.next(); // 'at' ':'
      const v = this.readVecN(3);
      return { kind: 'at', x: v[0]!, y: v[1]!, z: v[2]!, line, col };
    }
    // B3D v5 `ground(x, z)` world point (x, 0, z)
    if (this.peek().type === 'ident' && this.peek().value === 'ground' && this.isSym('(', 1)) {
      this.next(); this.next(); // 'ground' '('
      const x = this.parseExpr();
      this.expectSym(',');
      const z = this.parseExpr();
      this.expectSym(')');
      return { kind: 'ground', x, z, line, col };
    }
    // B3D v4 `scene` keyword: whole-scene reference
    const first = this.peek();
    if (first.type !== 'ident') this.error(`expected node name or 'at:x,y,z' in verifier`, first);
    this.next();
    if (first.value === 'scene') return { kind: 'scene', line, col };
    const path: string[] = [first.value];
    while (this.isSym('.')) {
      this.next();
      const seg = this.peek();
      if (seg.type !== 'ident') this.error(`expected identifier after '.'`, seg);
      this.next();
      path.push(seg.value);
    }
    return { kind: 'node', path, line, col };
  }

  private readNamedExprOpt(name: string, dflt: Expr): Expr {
    if (this.isKw(name) && this.isSym(':', 1)) { this.next(); this.next(); return this.parseExpr(); }
    return dflt;
  }

  // ---- B3D v3: pure fn ----
  private parseFnDef(line: number, col: number): Statement {
    this.next(); // 'fn'
    const nameTok = this.peek();
    if (nameTok.type !== 'ident') this.error(`expected function name after 'fn'`, nameTok);
    const name = nameTok.value;
    if (KEYWORDS.has(name)) this.error(`fn name '${name}' collides with a keyword`, nameTok);
    if (BUILTIN_NAMES.has(name)) this.error(`fn name '${name}' collides with builtin math function`, nameTok);
    if (name === 'name') this.error(`fn name 'name' is reserved`, nameTok);
    this.next();
    this.expectSym('(');
    this.skipNl();
    const params: StructParam[] = [];
    if (!this.isSym(')')) {
      for (;;) {
        const pTok = this.peek();
        if (pTok.type !== 'ident') this.error(`expected parameter name in fn '${name}'`, pTok);
        if (KEYWORDS.has(pTok.value)) this.error(`parameter name '${pTok.value}' collides with a keyword`, pTok);
        const pname = pTok.value;
        this.next();
        const ptype = this.readTypeAnnot(); // B3D v5 `:type`
        let dflt: Expr | undefined;
        if (this.isSym('=')) { this.next(); dflt = this.parseExpr(); }
        let sp: StructParam = dflt === undefined
          ? { name: pname, line: pTok.line, col: pTok.col }
          : { name: pname, default: dflt, line: pTok.line, col: pTok.col };
        if (ptype !== undefined) sp = { ...sp, type: ptype };
        params.push(sp);
        if (this.isSym(',')) { this.next(); this.skipNl(); continue; }
        break;
      }
    }
    this.skipNl();
    this.expectSym(')');
    // reject duplicate param names
    const seen = new Set<string>();
    for (const p of params) { if (seen.has(p.name)) this.error(`duplicate parameter '${p.name}' in fn '${name}'`, { type: 'ident', value: p.name, line: p.line, col: p.col }); seen.add(p.name); }

    // B3D v5 optional return type `: type`
    const returnType = this.readTypeAnnot();

    this.skipNl();
    let body: FnStmt[];
    if (this.isSym('=')) {
      // short form: fn name(params) = expr
      this.next();
      const expr = this.parseExpr();
      body = [{ kind: 'return', expr, line, col }];
    } else {
      // block form
      this.expectSym('{');
      this.skipNl();
      body = this.parseFnBlock();
      this.expectSym('}');
    }
    let def: FnDef = { name, params, body, line, col };
    if (returnType !== undefined) def = { ...def, returnType };
    return { kind: 'fn', def, line, col };
  }

  private parseFnBlock(): FnStmt[] {
    const out: FnStmt[] = [];
    this.skipNl();
    while (!this.isSym('}') && !this.atEnd()) {
      out.push(this.parseFnStmt());
      if (this.peek().type === 'nl') this.skipNl();
    }
    return out;
  }

  private parseFnStmt(): FnStmt {
    const kw = this.peek();
    if (kw.type !== 'ident') this.error(`expected 'let', 'if', 'for', 'return' but found '${kw.value || kw.type}'`, kw);
    const line = kw.line; const col = kw.col;

    if (kw.value === 'let') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected variable name after 'let'`, name);
      this.next();
      const type = this.readTypeAnnot();
      this.expectSym('=');
      const expr = this.parseExpr();
      const base: FnStmt = { kind: 'let', name: name.value, expr, line, col };
      return type === undefined ? base : { ...base, type };
    }
    if (kw.value === 'push') {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') this.error(`expected list variable name after 'push'`, name);
      this.next();
      const expr = this.parseExpr();
      return { kind: 'push', name: name.value, expr, line, col };
    }
    if (kw.value === 'if') return this.parseFnIf(line, col);
    if (kw.value === 'for') {
      this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'ident') this.error(`expected loop variable after 'for'`, nameTok);
      if (KEYWORDS.has(nameTok.value)) this.error(`loop variable '${nameTok.value}' collides with a keyword`, nameTok);
      const name = nameTok.value;
      this.next();
      if (!this.isKw('in')) this.error(`expected 'in' after loop variable`, this.peek());
      this.next();
      const start = this.parseExpr();
      let inclusive = false;
      if (this.isSym('..=')) { inclusive = true; this.next(); }
      else if (this.isSym('..')) { this.next(); }
      else this.error(`expected '..' or '..=' range in 'for'`, this.peek());
      const end = this.parseExpr();
      let step: Expr | undefined;
      if (this.isKw('step')) { this.next(); step = this.parseExpr(); }
      this.skipNl();
      this.expectSym('{');
      this.skipNl();
      const body = this.parseFnBlock();
      this.expectSym('}');
      const out: FnStmt = step === undefined
        ? { kind: 'for', name, start, end, inclusive, body, line, col }
        : { kind: 'for', name, start, end, step, inclusive, body, line, col };
      return out;
    }
    if (kw.value === 'return') {
      this.next();
      const expr = this.parseExpr();
      return { kind: 'return', expr, line, col };
    }
    this.error(`unknown fn statement '${kw.value}' (only let/if/for/return; fn is pure, no scene)`, kw);
  }

  private parseFnIf(line: number, col: number): FnStmt {
    this.next(); // 'if'
    const cond = this.parseExpr();
    this.skipNl();
    this.expectSym('{');
    this.skipNl();
    const then = this.parseFnBlock();
    this.expectSym('}');
    let elseBranch: FnStmt[] | undefined;
    const savedPos = this.pos;
    this.skipNl();
    if (this.isKw('else')) {
      this.next(); // 'else'
      if (this.isKw('if')) {
        const inner = this.parseFnIf(this.peek().line, this.peek().col);
        elseBranch = [inner];
      } else {
        this.skipNl();
        this.expectSym('{');
        this.skipNl();
        elseBranch = this.parseFnBlock();
        this.expectSym('}');
      }
    } else {
      this.pos = savedPos;
    }
    const out: FnStmt = elseBranch === undefined
      ? { kind: 'if', cond, then, line, col }
      : { kind: 'if', cond, then, else: elseBranch, line, col };
    return out;
  }

  // ---- numeric expression (recursive descent; no eval/Function) ----
  // precedence loosest->tightest: || < && < ! < (== != < <= > >=) < (+ -) < (* / %) < unary < atom/call
  parseExpr(): Expr { return this.parseOr(); }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.isSym('||')) { this.next(); const right = this.parseAnd(); left = { kind: 'bin', op: '||', left, right }; }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.isSym('&&')) { this.next(); const right = this.parseNot(); left = { kind: 'bin', op: '&&', left, right }; }
    return left;
  }

  private parseNot(): Expr {
    if (this.isSym('!')) { this.next(); return { kind: 'unary', op: '!', arg: this.parseNot() }; }
    return this.parseCmp();
  }

  private parseCmp(): Expr {
    let left = this.parseAdditive();
    for (;;) {
      const op = this.matchCmpOp();
      if (!op) break;
      const right = this.parseAdditive();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  private matchCmpOp(): BinOp | null {
    if (this.isSym('==')) { this.next(); return '=='; }
    if (this.isSym('!=')) { this.next(); return '!='; }
    if (this.isSym('<=')) { this.next(); return '<='; }
    if (this.isSym('>=')) { this.next(); return '>='; }
    if (this.isSym('<')) { this.next(); return '<'; }
    if (this.isSym('>')) { this.next(); return '>'; }
    return null;
  }

  private parseAdditive(): Expr {
    let left = this.parseTerm();
    for (;;) {
      if (this.isSym('+')) { this.next(); const right = this.parseTerm(); left = { kind: 'bin', op: '+', left, right }; }
      else if (this.isSym('-')) { this.next(); const right = this.parseTerm(); left = { kind: 'bin', op: '-', left, right }; }
      else break;
    }
    return left;
  }

  private parseTerm(): Expr {
    let left = this.parseFactor();
    for (;;) {
      if (this.isSym('*')) { this.next(); const right = this.parseFactor(); left = { kind: 'bin', op: '*', left, right }; }
      else if (this.isSym('/')) { this.next(); const right = this.parseFactor(); left = { kind: 'bin', op: '/', left, right }; }
      else if (this.isSym('%')) { this.next(); const right = this.parseFactor(); left = { kind: 'bin', op: '%', left, right }; }
      else break;
    }
    return left;
  }

  private parseFactor(): Expr {
    const t = this.peek();
    if (this.isSym('-') || this.isSym('+')) { this.next(); return { kind: 'unary', op: t.value === '-' ? '-' : '+', arg: this.parseFactor() }; }
    return this.parseAtomPrimary();
  }

  private parseAtomPrimary(): Expr {
    const t = this.peek();
    if (t.type === 'number') { this.next(); return this.applyPostfix({ kind: 'num', value: Number(t.value) }); }
    if (t.type === 'ident') {
      this.next();
      // builtin call vs var (B3D v5: call result can take postfix `.x`/`[i]`)
      let base: Expr;
      if (this.isSym('(')) {
        this.next();
        const args: Expr[] = [];
        this.skipNl();
        if (!this.isSym(')')) {
          for (;;) {
            args.push(this.parseExpr());
            if (this.isSym(',')) { this.next(); this.skipNl(); continue; }
            break;
          }
        }
        this.skipNl();
        this.expectSym(')');
        base = { kind: 'call', name: t.value, args, line: t.line, col: t.col };
      } else {
        base = { kind: 'var', name: t.value, line: t.line, col: t.col };
      }
      // ---- dot segments: nodeProp `a.b.c.prop` (Phase-3) OR vec3 member `.x`/`.y`/`.z` (Phase-1) ----
      if (this.isSym('.')) {
        const segs: string[] = [];
        while (this.isSym('.')) {
          this.next();
          const seg = this.peek();
          if (seg.type !== 'ident') this.error(`expected identifier after '.'`, seg);
          this.next();
          segs.push(seg.value);
        }
        const last = segs[segs.length - 1]!;
        if (segs.length === 1 && MEMBER.has(last)) {
          // B3D v5 vec3 member access; disjoint from NodeProp (`x`,`y`,`z` ∉ NODE_PROPS)
          base = { kind: 'member', obj: base, prop: last as 'x' | 'y' | 'z', line: t.line, col: t.col };
        } else if (NODE_PROPS.has(last) && base.kind === 'var') {
          // B3D v4 read-only node geometry; only a plain named node ident; Phase-3 assert only
          return this.applyPostfix({ kind: 'nodeProp', path: [t.value, ...segs.slice(0, -1)], prop: last as never, line: t.line, col: t.col });
        } else {
          this.error(`unknown property '${last}'; member .x/.y/.z needs vec3, node props (known: ${[...NODE_PROPS].join(', ')}) need a named node in \`assert\``, t);
        }
      }
      return this.applyPostfix(base);
    }
    if (this.isSym('(')) { this.next(); const e = this.parseExpr(); this.expectSym(')'); return this.applyPostfix(e); }
    // B3D v5 list literal `[e1, e2, ...]` / `[]`
    if (this.isSym('[')) {
      this.next(); this.skipNl();
      const items: Expr[] = [];
      if (!this.isSym(']')) {
        for (;;) {
          items.push(this.parseExpr());
          this.skipNl();
          if (this.isSym(',')) { this.next(); this.skipNl(); continue; }
          break;
        }
      }
      this.expectSym(']');
      return this.applyPostfix({ kind: 'list', items, line: t.line, col: t.col });
    }
    this.error(`expected number, variable, '(' or '[' but found '${t.value || t.type}'`, t);
  }

  /** B3D v5 postfix: `expr[intIdx]` + `.x`/`.y`/`.z`, chained. */
  private applyPostfix(base: Expr): Expr {
    for (;;) {
      if (this.isSym('[')) {
        const t = this.peek();
        this.next();
        const index = this.parseExpr();
        this.expectSym(']');
        base = { kind: 'index', obj: base, index, line: t.line, col: t.col };
        continue;
      }
      if (this.isSym('.')) {
        const dotTok = this.peek();
        const save = this.pos;
        this.next();
        const seg = this.peek();
        if (seg.type === 'ident' && MEMBER.has(seg.value)) {
          this.next();
          base = { kind: 'member', obj: base, prop: seg.value as 'x' | 'y' | 'z', line: dotTok.line, col: dotTok.col };
          continue;
        }
        this.pos = save; // not a member; restore
        break;
      }
      break;
    }
    return base;
  }
  // ===================== B3D v5.5 create sdf block =====================
  private parseSdfBlock(): import('./ast').SdfStmt[] {
    const out: import('./ast').SdfStmt[] = [];
    this.skipNl();
    while (!this.atEnd()) {
      if (this.isSym('}')) break;
      out.push(this.parseSdfStmt());
      if (this.peek().type === 'nl') this.skipNl();
    }
    if (this.atEnd()) this.error(`unclosed '{' block`);
    return out;
  }

  private parseSdfStmt(): import('./ast').SdfStmt {
    const kw = this.peek();
    if (kw.type !== 'ident') this.error(`expected sdf statement`, kw);
    const line = kw.line; const col = kw.col;
    const word = kw.value;
    if (word === 'let') {
      this.next();
      const name = this.peek(); if (name.type !== 'ident') this.error(`expected variable name after 'let'`, name); this.next();
      const type = this.readTypeAnnot(); this.expectSym('='); const expr = this.parseExpr();
      const base = { kind: 'let' as const, name: name.value, expr, line, col };
      return type === undefined ? base : { ...base, type };
    }
    if (word === 'push') { this.next(); const name = this.peek(); if (name.type !== 'ident') this.error(`expected list name after 'push'`, name); this.next(); return { kind: 'push', name: name.value, expr: this.parseExpr(), line, col }; }
    if (word === 'if') return this.parseSdfIf(line, col);
    if (word === 'for') {
      this.next();
      const nameTok = this.peek(); if (nameTok.type !== 'ident') this.error(`expected loop variable`, nameTok);
      if (KEYWORDS.has(nameTok.value)) this.error(`loop variable collides with keyword`, nameTok);
      const name = nameTok.value; this.next();
      if (!this.isKw('in')) this.error(`expected 'in'`, this.peek()); this.next();
      const start = this.parseExpr(); let inclusive = false;
      if (this.isSym('..=')) { inclusive = true; this.next(); } else if (this.isSym('..')) { this.next(); } else this.error(`expected '..' or '..='`, this.peek());
      const end = this.parseExpr(); let step: Expr | undefined; if (this.isKw('step')) { this.next(); step = this.parseExpr(); }
      this.skipNl(); this.expectSym('{'); this.skipNl(); const body = this.parseSdfBlock(); this.expectSym('}');
      return step === undefined ? { kind: 'for', name, start, end, inclusive, body, line, col } : { kind: 'for', name, start, end, step, inclusive, body, line, col };
    }
    if (word === 'sdf_union' || word === 'sdf_subtract' || word === 'sdf_intersect') {
      this.next();
      let smooth: Expr | undefined;
      if (this.isKw('smooth') && this.isSym(':', 1)) { this.next(); this.next(); smooth = this.parseExpr(); }
      else if (this.isKw('smooth') && (this.peek(1).type === 'number' || this.isSym('(', 1) || this.isSym('-', 1))) { this.next(); smooth = this.parseExpr(); }
      this.skipNl(); this.expectSym('{'); this.skipNl(); const children = this.parseSdfBlock(); this.expectSym('}');
      const kind = word === 'sdf_union' ? 'union' : word === 'sdf_subtract' ? 'subtract' : 'intersect';
      return smooth === undefined ? { kind, children, line, col } : { kind, smooth, children, line, col };
    }
    if (word === 'sdf_displace') {
      this.next();
      let strength: Expr = { kind: 'num', value: 0 }; let scale: Expr = { kind: 'num', value: 1 }; let seed: Expr = { kind: 'num', value: 0 };
      for (;;) {
        const t = this.peek(); if (t.type !== 'ident' || !this.isSym(':', 1)) break;
        const keyTok = this.next(); this.next(); const key = keyTok.value;
        if (key === 'strength') strength = this.parseExpr();
        else if (key === 'scale') scale = this.parseExpr();
        else if (key === 'seed') seed = this.parseExpr();
        else this.error(`unknown sdf_displace param '${key}'`, keyTok);
      }
      this.skipNl(); this.expectSym('{'); this.skipNl(); const children = this.parseSdfBlock(); this.expectSym('}');
      return { kind: 'displace', strength, scale, seed, children, line, col };
    }
    // ---- B3D v5.6e combinators (NOT top-level KEYWORDS) ----
    if (word === 'sdf_mirror' || word === 'sdf_shell' || word === 'sdf_round' || word === 'sdf_offset') {
      this.next();
      let axis: Axis = 'x'; let smooth: Expr | undefined; let thickness: Expr = { kind: 'num', value: 0 };
      let radius: Expr = { kind: 'num', value: 0 }; let amount: Expr = { kind: 'num', value: 0 };
      for (;;) {
        const t = this.peek(); if (t.type !== 'ident' || !this.isSym(':', 1)) break;
        const keyTok = this.next(); this.next(); const key = keyTok.value;
        if (key === 'axis') {
          const ax = this.peek();
          if (ax.type !== 'ident' || !AXES.has(ax.value as Axis)) this.error(`sdf_mirror axis must be x|y|z`, ax);
          axis = ax.value as Axis; this.next();
        } else if (key === 'smooth') { smooth = this.parseExpr(); }
        else if (key === 'thickness') { thickness = this.parseExpr(); }
        else if (key === 'radius') { radius = this.parseExpr(); }
        else if (key === 'amount') { amount = this.parseExpr(); }
        else this.error(`unknown ${word} param '${key}'`, keyTok);
      }
      this.skipNl(); this.expectSym('{'); this.skipNl(); const children = this.parseSdfBlock(); this.expectSym('}');
      if (word === 'sdf_mirror') return smooth === undefined ? { kind: 'mirror', axis, children, line, col } : { kind: 'mirror', axis, smooth, children, line, col };
      if (word === 'sdf_shell') return { kind: 'shell', thickness, children, line, col };
      if (word === 'sdf_round') return { kind: 'round', radius, children, line, col };
      return { kind: 'offset', amount, children, line, col };
    }
    if (SDF_PRIMS.has(word)) {
      this.next();
      if (word === 'sd_mesh') {
        const nodeRef = this.readVerifyRef();
        // `offset:float` scalar (not a vec3 key)
        const params: Param[] = [];
        for (;;) {
          const t = this.peek(); if (t.type !== 'ident' || !this.isSym(':', 1)) break;
          const keyTok = this.next(); this.next(); // key ':'
          if (keyTok.value === 'offset') params.push({ key: 'offset', value: { kind: 'expr', expr: this.parseExpr() }, line: keyTok.line });
          else this.error(`unknown sd_mesh param '${keyTok.value}'`, keyTok);
        }
        return { kind: 'prim', prim: 'sd_mesh', params, nodeRef, line, col };
      }
      if (word === 'sd_chain' || word === 'sd_curve') { const params = this.readParams(); return { kind: 'prim', prim: word, params, line, col }; }
      const params = this.readSdfParams();
      return { kind: 'prim', prim: word as import('./ast').SdfPrimKind, params, line, col };
    }
    this.error(`unknown sdf statement '${word}'`, kw);
  }

  private parseSdfIf(line: number, col: number): import('./ast').SdfStmt {
    this.next(); const cond = this.parseExpr();
    this.skipNl(); this.expectSym('{'); this.skipNl(); const then = this.parseSdfBlock(); this.expectSym('}');
    let elseBranch: import('./ast').SdfStmt[] | undefined; const savedPos = this.pos; this.skipNl();
    if (this.isKw('else')) {
      this.next();
      if (this.isKw('if')) elseBranch = [this.parseSdfIf(this.peek().line, this.peek().col)];
      else { this.skipNl(); this.expectSym('{'); this.skipNl(); elseBranch = this.parseSdfBlock(); this.expectSym('}'); }
    } else this.pos = savedPos;
    return elseBranch === undefined ? { kind: 'if', cond, then, line, col } : { kind: 'if', cond, then, else: elseBranch, line, col };
  }

}

const SDF_PRIMS = new Set<string>(["sd_sphere","sd_ellipsoid","sd_box","sd_capsule","sd_torus","sd_cone","sd_plane","sd_chain","sd_mesh","sd_curve"]);

const KEYWORDS = new Set<string>([
  'let', 'mat', 'material', 'group',
  'box', 'sphere', 'cylinder', 'cone', 'torus', 'plane', 'lathe', 'profile', 'extrude',
  'at', 'rot', 'scale', 'mirror', 'array', 'radial',
  'subdivide', 'sculpt', 'displace', 'deform', 'smooth',
  'point',
  // B3D v2
  'struct', 'for', 'in', 'step', 'if', 'else',
  // B3D v3
  'fn', 'return', 'tube', 'anchor', 'assert',
  'verify_touch', 'verify_seated', 'verify_grounded', 'verify_apart',
  // B3D v4
  'link', 'link_span',
  'verify_manifold', 'verify_connected', 'verify_mesh_apart', 'verify_inside',
  'verify_symmetric', 'verify_upright', 'verify_no_duplicates',
  // B3D v5.6e organic coherence verifiers
  'verify_single_component', 'verify_no_self_intersect',
  // B3D v5
  'push', 'create', 'arch_span',
  'vert', 'tri', 'quad', 'ring', 'from', 'to',
  'ground',
  // B3D v5.5
  'sculpt_curve', 'sculpt_stroke', 'remesh', 'dyntopo', 'flood',
]);

function findParam(params: Param[], key: string): Param | undefined {
  return params.find((p) => p.key === key);
}

function paramToExpr(p: Param): Expr {
  if (p.value.kind === 'expr') return p.value.expr;
  throw new DslError(`expected numeric value for '${p.key}'`, p.line, 1, 'semantic');
}

// ---------------- B3D v5 helpers ----------------

/** desugar a single vec3 expression `e` to `[e.x, e.y, e.z]` member triple (pure; triple-eval safe). */
function tripleMember(e: Expr): [Expr, Expr, Expr] {
  return [
    { kind: 'member', obj: e, prop: 'x', line: 0 },
    { kind: 'member', obj: e, prop: 'y', line: 0 },
    { kind: 'member', obj: e, prop: 'z', line: 0 },
  ];
}