// SpeckDL Expression Parser
// Recursive-descent + Pratt parser for SpeckDL expressions.
// Takes a token stream and produces an Expr AST.

import { TokenType, tokenize, Token as TokenT, Tokenizer } from './tokenizer.js';
import {
  Expr, BinaryOp, LiteralExpr, IdentExpr, UnaryExpr, BinaryExpr,
  CallExpr, MemberExpr, IndexExpr, IfExpr, ObjectExpr, SetExpr,
  MapExpr, RangeExpr, ParenthesizedExpr, ForallExpr
} from './ast.js';

// --- Precedence (higher = binds tighter) ---

const PREC = {
  LOWEST: 0,
  IMPLIES: 0.5,  // implies (lowest binary operator, right-associative)
  OR: 1,         // or, ||
  AND: 1.5,      // and, && (binds tighter than or)
  EQUALITY: 2,   // ==, !=
  COMPARISON: 3, // <, >, <=, >=
  SET: 4,        // in, notIn
  ADDITIVE: 5,   // +, -, union, \
  MULTIPLY: 6,   // *, /, %
  PREFIX: 7,     // not, -
  POSTFIX: 8,    // f(), x.y, x[y]
} as const;

/** Get operator precedence. Handles both symbol tokens and ident-based keywords. */
function precOf(type: TokenType, value?: string): number {
  // Ident-based keywords (or, and, in, not, union)
  if (type === TokenType.IDENT) {
    switch (value) {
      case 'implies': return PREC.IMPLIES;
      case 'or': return PREC.OR;
      case 'and': return PREC.AND;
      case 'in': case 'notIn': return PREC.SET;
      case 'not': return PREC.PREFIX;
      case 'union': return PREC.ADDITIVE;
    }
  }
  switch (type) {
    case TokenType.ARROW: return PREC.IMPLIES;
    case TokenType.DBLPIPE: return PREC.OR;
    case TokenType.DBLAMP: return PREC.AND;
    case TokenType.EQ: case TokenType.NEQ: return PREC.EQUALITY;
    case TokenType.LT: case TokenType.GT:
    case TokenType.LTE: case TokenType.GTE: return PREC.COMPARISON;
    case TokenType.NOTIN: return PREC.SET;
    case TokenType.ADD: case TokenType.SUB:
    case TokenType.UNION: case TokenType.BACKSLASH: return PREC.ADDITIVE;
    case TokenType.MUL: case TokenType.DIV: case TokenType.MOD: return PREC.MULTIPLY;
    case TokenType.LPAREN: case TokenType.DOT:
    case TokenType.LBRACKET: return PREC.POSTFIX;
    default: return PREC.LOWEST;
  }
}

/** Map token type + value to binary operator name. */
function binOp(type: TokenType, value?: string): BinaryOp | null {
  if (type === TokenType.IDENT) {
    switch (value) {
      case 'implies': return 'implies';
      case 'or': return 'or';
      case 'and': return 'and';
      case 'in': return 'in';
      case 'notIn': return 'notin';
      case 'union': return 'union';
    }
  }
  switch (type) {
    case TokenType.EQ: return 'eq';
    case TokenType.NEQ: return 'neq';
    case TokenType.LT: return 'lt';
    case TokenType.GT: return 'gt';
    case TokenType.LTE: return 'lte';
    case TokenType.GTE: return 'gte';
    case TokenType.ADD: return 'add';
    case TokenType.SUB: return 'sub';
    case TokenType.MUL: return 'mul';
    case TokenType.DIV: return 'div';
    case TokenType.MOD: return 'mod';
    case TokenType.DBLPIPE: return 'or';
    case TokenType.DBLAMP: return 'and';
    case TokenType.BACKSLASH: return 'diff';
    case TokenType.UNION: return 'union';
    case TokenType.NOTIN: return 'notin';
    default: return null;
  }
}

export class ExpressionParser {
  private tokens: TokenT[];
  private pos: number = 0;

  constructor(tokens: TokenT[]) {
    this.tokens = tokens;
  }

  parse(): Expr {
    return this.expr(PREC.LOWEST);
  }

  /** Like parse(), but throws if any input is left over. */
  parseComplete(): Expr {
    const e = this.expr(PREC.LOWEST);
    const rest = this.current();
    if (rest.type !== TokenType.EOF) {
      throw new Error(`Unexpected ${rest.type} ('${rest.value}') at ${rest.line}:${rest.col}: trailing input not parsed`);
    }
    // The tokenizer ends the stream early at a character it does not know,
    // returning an EOF token that carries that character.
    if (rest.value !== '') {
      throw new Error(`Unexpected character '${rest.value}' at ${rest.line}:${rest.col}: trailing input not parsed`);
    }
    return e;
  }

  /** Parse expression with given minimum precedence. */
  private expr(minPrec: number): Expr {
    const tok = this.advance();
    let left = this.prefix(tok);

    while (this.pos < this.tokens.length) {
      const peek = this.current();
      const p = precOf(peek.type, peek.value);
      if (p <= minPrec) break;
      // COLON only used inside if-expr (handled in prefix) — stop here
      if (peek.type === TokenType.COLON) break;
      const opTok = this.advance();
      left = this.infix(left, opTok);
    }

    return left;
  }

  // --- Prefix parsers ---

  private prefix(tok: TokenT): Expr {
    switch (tok.type) {
      case TokenType.FORALL:
        return this.parseForall(tok);
      case TokenType.IDENT:
      case TokenType.TYPE:
      case TokenType.CONSTANT:
        return this.identOrCall(tok);
      case TokenType.NUMBER:
        return { kind: 'literal', type: 'number', value: tok.value, token: tok } as LiteralExpr;
      case TokenType.STRING:
        return { kind: 'literal', type: 'string', value: tok.value, token: tok } as LiteralExpr;
      case TokenType.BOOL:
        return { kind: 'literal', type: 'bool', value: tok.value, token: tok } as LiteralExpr;
      case TokenType.NULL:
        return { kind: 'literal', type: 'null', value: 'null', token: tok } as LiteralExpr;
      case TokenType.NOT:
        return { kind: 'unary', op: 'not', operand: this.expr(PREC.PREFIX), token: tok } as UnaryExpr;
      case TokenType.SUB:
        return { kind: 'unary', op: 'neg', operand: this.expr(PREC.PREFIX), token: tok } as UnaryExpr;
      case TokenType.IF:
        return this.parseIf(tok);
      case TokenType.LBRACE:
        return this.parseBrace(tok);
      case TokenType.LBRACKET:
        return this.parseBracket(tok);
      case TokenType.LPAREN:
        return this.parseParens(tok);
      case TokenType.EMPTYSET:
        return { kind: 'call', callee: 'emptySet', args: [], token: tok } as CallExpr;
      default:
        throw new Error(`Unexpected token '${tok.value}' (${tok.type}) at ${tok.line}:${tok.col}`);
    }
  }

  private identOrCall(tok: TokenT): Expr {
    // "not" is a unary prefix, including `not (writerActive and checkpointActive)`.
    if (tok.value === 'not' && this.current().type !== TokenType.DOT) {
      return { kind: 'unary', op: 'not', operand: this.expr(PREC.PREFIX), token: tok } as UnaryExpr;
    }
    // Function call: ident(
    if (this.current().type === TokenType.LPAREN) {
      const lp = this.advance();
      return this.parseCallWithCallee(tok, lp);
    }
    return { kind: 'ident', name: tok.value, token: tok } as IdentExpr;
  }

  // --- Infix parsers ---

  private infix(left: Expr, opTok: TokenT): Expr {
    const p = precOf(opTok.type, opTok.value);

    switch (opTok.type) {
      case TokenType.LPAREN:
        return this.parseCallWithCallee((left as IdentExpr).token, opTok);
      case TokenType.DOT:
        return this.parseMember(left, opTok);
      case TokenType.LBRACKET:
        return this.parseIndex(left, opTok);
      default: {
        // Binary operator (symbol or ident-based keyword)
        const op = opTok.type === TokenType.ARROW ? 'implies' : binOp(opTok.type, opTok.value);
        if (!op) throw new Error(`Not an infix operator: ${opTok.type} '${opTok.value}'`);
        // `a implies b implies c` is `a implies (b implies c)`.
        const right = this.expr(op === 'implies' ? PREC.LOWEST : p);
        return { kind: 'binary', op, left, right, token: opTok } as BinaryExpr;
      }
    }
  }

  // --- Specific parsers ---

  private parseForall(tok: TokenT): ForallExpr {
    const varTok = this.expect(TokenType.IDENT, 'Expected binder name after forall');
    const inTok = this.current();
    if (!(inTok.type === TokenType.IDENT && inTok.value === 'in') && inTok.type !== TokenType.IN) {
      throw new Error(`Expected 'in' after forall binder at ${inTok.line}:${inTok.col}`);
    }
    this.advance();
    const domain = this.expr(PREC.LOWEST);
    this.expect(TokenType.COLON, 'Expected : after forall domain');
    const body = this.expr(PREC.LOWEST);
    return { kind: 'forall', variable: varTok.value, domain, body, token: tok };
  }

  private parseIf(ifTok: TokenT): IfExpr {
    const condition = this.expr(PREC.LOWEST);
    this.expect(TokenType.COLON, 'Expected : after if condition');
    const thenBranch = this.expr(PREC.LOWEST);
    let elseBranch: Expr | null = null;
    if (this.current().type === TokenType.ELSE) {
      this.advance();
      elseBranch = this.expr(PREC.LOWEST);
    }
    return { kind: 'if', condition, thenBranch, elseBranch, token: ifTok };
  }

  private parseBrace(openTok: TokenT): Expr {
    if (this.current().type === TokenType.RBRACE) {
      this.advance();
      return { kind: 'set', elements: [], token: openTok } as SetExpr;
    }

    // Spread literal: { ...record, field: val, ... }
    if (this.current().type === TokenType.ELLIPSIS) {
      this.advance();
      const spreadBase = this.expr(PREC.LOWEST);
      const fields: { key: string; value: Expr }[] = [];
      while (this.current().type === TokenType.COMMA) {
        this.advance();
        if (this.current().type === TokenType.RBRACE) break;
        const keyTok = this.expect(TokenType.IDENT, 'Expected field name');
        this.expect(TokenType.COLON, 'Expected :');
        const v = this.expr(PREC.LOWEST);
        fields.push({ key: keyTok.value, value: v });
      }
      this.expect(TokenType.RBRACE, 'Expected }');
      return { kind: 'object', fields, spread: spreadBase, token: openTok } as ObjectExpr;
    }

    // Parse the first entry above implication so `{ 1 -> f(y) }` stays a map
    // literal. `->` is also SpeckDL implication, and implication would
    // otherwise consume the arrow before this brace parser sees it.
    const first = this.expr(PREC.IMPLIES);

    // Map literal: key -> val
    if (this.current().type === TokenType.ARROW) {
      this.advance();
      const val = this.expr(PREC.LOWEST);
      const entries = [{ key: first, value: val }];
      while (this.current().type === TokenType.COMMA) {
        this.advance();
        if (this.current().type === TokenType.RBRACE) break;
        const k = this.expr(PREC.LOWEST);
        this.expect(TokenType.ARROW, 'Expected -> in map literal');
        const v = this.expr(PREC.LOWEST);
        entries.push({ key: k, value: v });
      }
      this.expect(TokenType.RBRACE, 'Expected }');
      return { kind: 'map', entries, token: openTok } as MapExpr;
    }

    // Object literal: ident: val or number: val (map-style numeric keys)
    const isLiteralKey = first.kind === 'ident'
      || (first.kind === 'literal' && (first as LiteralExpr).type === 'number');
    if (isLiteralKey && this.current().type === TokenType.COLON) {
      this.advance();
      const val = this.expr(PREC.LOWEST);
      const keyName = first.kind === 'ident'
        ? (first as IdentExpr).name
        : (first as LiteralExpr).value;
      const fields = [{ key: keyName, value: val }];
      while (this.current().type === TokenType.COMMA) {
        this.advance();
        if (this.current().type === TokenType.RBRACE) break;
        const keyTok = this.current();
        if (keyTok.type !== TokenType.IDENT && keyTok.type !== TokenType.NUMBER) {
          throw new Error(`Expected field name but got ${keyTok.type} ('${keyTok.value}') at ${keyTok.line}:${keyTok.col}`);
        }
        this.advance();
        this.expect(TokenType.COLON, 'Expected :');
        const v = this.expr(PREC.LOWEST);
        fields.push({ key: keyTok.value, value: v });
      }
      this.expect(TokenType.RBRACE, 'Expected }');
      return { kind: 'object', fields, token: openTok } as ObjectExpr;
    }

    // Set literal: expr, expr, ...
    const elements = [first];
    while (this.current().type === TokenType.COMMA) {
      this.advance();
      if (this.current().type === TokenType.RBRACE) break;
      elements.push(this.expr(PREC.LOWEST));
    }
    this.expect(TokenType.RBRACE, 'Expected }');
    return { kind: 'set', elements, token: openTok } as SetExpr;
  }

  private parseBracket(openTok: TokenT): Expr {
    const first = this.expr(PREC.LOWEST);

    // Range: [start..end]
    if (this.current().type === TokenType.DOTDOT) {
      this.advance();
      const startNum = first.kind === 'literal' && first.type === 'number'
        ? parseInt((first as LiteralExpr).value) : 0;
      const end = this.expr(PREC.LOWEST);
      this.expect(TokenType.RBRACKET, 'Expected ]');
      return { kind: 'range', start: startNum, end, token: openTok } as RangeExpr;
    }

    // List: [a, b, c]
    const elements = [first];
    while (this.current().type === TokenType.COMMA) {
      this.advance();
      if (this.current().type === TokenType.RBRACKET) break;
      elements.push(this.expr(PREC.LOWEST));
    }
    this.expect(TokenType.RBRACKET, 'Expected ]');
    return { kind: 'call', callee: 'Array', args: elements, token: openTok } as CallExpr;
  }

  private parseParens(openTok: TokenT): Expr {
    const expr = this.expr(PREC.LOWEST);
    this.expect(TokenType.RPAREN, 'Expected )');
    return { kind: 'parens', expr, token: openTok } as ParenthesizedExpr;
  }

  private parseCallWithCallee(nameTok: TokenT, lpTok: TokenT): Expr {
    const callee = nameTok.value;
    const args: Expr[] = [];
    if (this.current().type !== TokenType.RPAREN) {
      args.push(this.expr(PREC.LOWEST));
      while (this.current().type === TokenType.COMMA) {
        this.advance();
        if (this.current().type === TokenType.RPAREN) break;
        args.push(this.expr(PREC.LOWEST));
      }
    }
    this.expect(TokenType.RPAREN, 'Expected )');

    const call: CallExpr = { kind: 'call', callee, args, token: nameTok };

    // Postfix chaining (f(x).y, f(x)[z]) and infix operators (f(x) \ {y})
    // are left to the caller's precedence loop. Consuming an infix operator
    // here ignored the enclosing precedence: `a <= f(x) && c` became
    // `a <= (f(x) && c)` and `a * f(x) + 1` became `a * (f(x) + 1)`.
    return call;
  }

  private parseMember(obj: Expr, dotTok: TokenT): Expr {
    const propTok = this.expect(TokenType.IDENT, 'Expected property name after .');
    const member: MemberExpr = {
      kind: 'member', object: obj, property: propTok.value, token: dotTok
    };
    // Chain: x.y.z() or x.y[z]
    while (this.pos < this.tokens.length) {
      const peek = this.current();
      if (peek.type === TokenType.DOT) {
        const d = this.advance();
        return this.parseMember(member, d);
      }
      if (peek.type === TokenType.LBRACKET) {
        const b = this.advance();
        return this.parseIndex(member, b);
      }
      if (peek.type === TokenType.LPAREN) {
        const lp = this.advance();
        // Method call: x.y(args) — wrap as call with member as callee
        const args: Expr[] = [];
        if (this.current().type !== TokenType.RPAREN) {
          args.push(this.expr(PREC.LOWEST));
          while (this.current().type === TokenType.COMMA) {
            this.advance();
            if (this.current().type === TokenType.RPAREN) break;
            args.push(this.expr(PREC.LOWEST));
          }
        }
        this.expect(TokenType.RPAREN, 'Expected )');
        // Return as a method call on the member
        const methodCall: CallExpr = {
          kind: 'call', callee: `${propTok.value}()`, args: [obj, ...args], token: dotTok
        };
        // Actually, for TS generation we want: obj.prop(args)
        // Let's represent this as a call with the member expression as the callee
        // For now, keep it as a member + separate call representation
        return { kind: 'call', callee: propTok.value, args: [obj, ...args], token: dotTok } as CallExpr;
      }
      break;
    }
    return member;
  }

  private parseIndex(obj: Expr, bracketTok: TokenT): Expr {
    const idx = this.expr(PREC.LOWEST);
    this.expect(TokenType.RBRACKET, 'Expected ]');
    const index: IndexExpr = {
      kind: 'index', object: obj, index: idx, token: bracketTok
    };
    // Chain: x[y].z or x[y][z]
    while (this.pos < this.tokens.length) {
      const peek = this.current();
      if (peek.type === TokenType.DOT) {
        const d = this.advance();
        return this.parseMember(index, d);
      }
      if (peek.type === TokenType.LBRACKET) {
        const b = this.advance();
        return this.parseIndex(index, b);
      }
      break;
    }
    return index;
  }

  // --- Helpers ---

  private current(): TokenT {
    return this.pos < this.tokens.length
      ? this.tokens[this.pos]
      : { type: TokenType.EOF, value: '', pos: 0, line: 0, col: 0 };
  }

  private advance(): TokenT {
    const tok = this.current();
    if (this.pos < this.tokens.length) this.pos++;
    return tok;
  }

  private expect(type: TokenType, msg?: string): TokenT {
    const tok = this.current();
    if (tok.type !== type) {
      throw new Error(msg || `Expected ${type} but got ${tok.type} ('${tok.value}') at ${tok.line}:${tok.col}`);
    }
    return this.advance();
  }
}

/** Parse a single SpeckDL expression string to AST. */
export function parseExpression(src: string): Expr {
  const tokens = new Tokenizer(src).tokenize();
  return new ExpressionParser(tokens).parse();
}

/**
 * Parse a whole SpeckDL expression string, failing on leftover input.
 * parseExpression() stops at the first token it cannot continue with, so
 * `P implies Q` comes back as `P`; callers that must not lose the tail (the
 * Z3 backend) use this instead.
 */
export function parseExpressionComplete(src: string): Expr {
  const tokens = new Tokenizer(src).tokenize();
  return new ExpressionParser(tokens).parseComplete();
}
