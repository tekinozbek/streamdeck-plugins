/**
 * JSONPath-style queries on parsed JSON. Hand-written; no eval(), no regexes built from user input.
 *
 *   items[0].count  items.0.count      plain paths (as before)
 *   items[-1]                          from the end
 *   items[*].count  obj.*              every element / value
 *   ..Value                            "Value" anywhere below
 *   ['key.with dots']                  quoted name
 *   items[?name=="cpu"].temp           elements whose name is "cpu"
 *   ..[?Text=="Package" && Type=="Temperature"].Value
 *
 * Filter operators: == != < <= > >=, *= (contains), ^= (starts with), $= (ends with), && || ! ( ).
 * A bare path in a filter tests that it exists: [?SensorId].
 * A query that matches several values returns the first, in document order.
 *
 * Cost stays linear in the size of the data for each step of the query: "..", "*" and filters each visit a
 * node at most once per step, and filter paths can't nest "..", "*" or filters.
 */

// Runs on API values, so it must not backtrack: "\d+\.?\d*" would take quadratic time on a long run of digits.
export const NUMERIC = /^\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*$/;

export function toNum(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && NUMERIC.test(v)) return Number(v);
  return NaN;
}

/** Own properties only, so "constructor", "__proto__" etc. aren't reachable via the prototype. */
function member(cur: unknown, key: string): unknown {
  if (cur === null || cur === undefined) return undefined;
  const o = Object(cur);
  return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}

function index(cur: unknown, i: number): unknown {
  if (i >= 0) return member(cur, String(i)); // as before: also reads "0" keys and string characters
  return Array.isArray(cur) ? cur[cur.length + i] : undefined;
}

function children(cur: unknown): unknown[] {
  if (Array.isArray(cur)) return cur;
  if (cur !== null && typeof cur === "object") return Object.values(cur);
  return [];
}

/** Every container at or below the given nodes, in document order, each once. */
function descendants(nodes: unknown[]): unknown[] {
  const seen = new Set<unknown>();
  const out: unknown[] = [];
  const stack: unknown[] = [];
  for (let k = nodes.length - 1; k >= 0; k--) stack.push(nodes[k]);
  while (stack.length) {
    const n = stack.pop();
    if (n === null || typeof n !== "object" || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    const c = children(n);
    for (let k = c.length - 1; k >= 0; k--) stack.push(c[k]);
  }
  return out;
}

// ---- Query AST ----

type Simple = { kind: "name"; name: string } | { kind: "index"; i: number };
type Step = Simple | { kind: "all" } | { kind: "filter"; f: Filter } | { kind: "desc" };

type Operand = { kind: "lit"; v: unknown } | { kind: "path"; steps: Simple[] };
type Filter =
  | { kind: "or" | "and"; l: Filter; r: Filter }
  | { kind: "not"; f: Filter }
  | { kind: "cmp"; op: string; l: Operand; r: Operand }
  | { kind: "exists"; p: Operand };

const OPS = ["==", "!=", "<=", ">=", "*=", "^=", "$=", "<", ">"];

class QueryParser {
  private i = 0;
  constructor(private s: string) {}

  private fail(what: string): never {
    throw new Error(`${what} at ${this.i} in query`);
  }
  private ws() { while (this.s[this.i] === " " || this.s[this.i] === "\t") this.i++; }
  private eat(t: string): boolean {
    if (this.s.startsWith(t, this.i)) {
      this.i += t.length;
      return true;
    }
    return false;
  }

  parse(): Step[] {
    const steps: Step[] = [];
    const s = this.s;
    if (s === "$" || s.startsWith("$.") || s.startsWith("$[")) this.i = 1;
    let first = true;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === ".") {
        if (s[this.i + 1] === ".") {
          this.i += 2;
          if (s[this.i] === ".") this.fail('Unexpected "."');
          steps.push({ kind: "desc" });
          if (s[this.i] === "[") continue; // ..[?…]
          if (this.i >= s.length) this.fail("Expected a name after ..");
        } else {
          this.i++;
          if (this.i >= s.length) break; // trailing "." is ignored, as before
          if (s[this.i] === "[") continue;
        }
        steps.push(this.nameStep());
      } else if (c === "[") {
        steps.push(this.bracket());
      } else if (first) {
        steps.push(this.nameStep());
      } else {
        this.fail(`Unexpected "${c}"`);
      }
      first = false;
    }
    return steps;
  }

  /** A name runs to the next "." or "[" (so "weird key" still works); "*" alone is a wildcard. */
  private nameStep(): Step {
    const start = this.i;
    while (this.i < this.s.length && this.s[this.i] !== "." && this.s[this.i] !== "[") this.i++;
    const name = this.s.slice(start, this.i);
    return name === "*" ? { kind: "all" } : { kind: "name", name };
  }

  private bracket(): Step {
    this.i++; // [
    this.ws();
    let step: Step;
    if (this.s[this.i] === "?") {
      this.i++;
      step = { kind: "filter", f: this.or() };
    } else if (this.eat("*")) {
      step = { kind: "all" };
    } else {
      step = this.simpleBracket();
    }
    this.ws();
    if (!this.eat("]")) this.fail('Expected "]"');
    return step;
  }

  /** Inside [ ]: an integer or a quoted name. */
  private simpleBracket(): Simple {
    const c = this.s[this.i];
    if (c === '"' || c === "'") return { kind: "name", name: this.str() };
    const m = /^-?\d+/.exec(this.s.slice(this.i, this.i + 20));
    if (!m) this.fail("Expected an index, a quoted name, * or ?filter");
    this.i += m[0].length;
    return { kind: "index", i: Number(m[0]) };
  }

  private str(): string {
    const q = this.s[this.i];
    const end = this.s.indexOf(q, this.i + 1);
    if (end < 0) this.fail("Unterminated string");
    const v = this.s.slice(this.i + 1, end);
    this.i = end + 1;
    return v;
  }

  private or(): Filter {
    let l = this.and();
    for (this.ws(); this.eat("||"); this.ws()) l = { kind: "or", l, r: this.and() };
    return l;
  }
  private and(): Filter {
    let l = this.unary();
    for (this.ws(); this.eat("&&"); this.ws()) l = { kind: "and", l, r: this.unary() };
    return l;
  }
  private unary(): Filter {
    this.ws();
    if (this.s[this.i] === "!" && this.s[this.i + 1] !== "=") {
      this.i++;
      return { kind: "not", f: this.unary() };
    }
    if (this.eat("(")) {
      const f = this.or();
      this.ws();
      if (!this.eat(")")) this.fail('Expected ")"');
      return f;
    }
    const l = this.operand();
    this.ws();
    const op = OPS.find((o) => this.s.startsWith(o, this.i));
    if (!op) {
      if (l.kind !== "path") this.fail("Expected an operator");
      return { kind: "exists", p: l };
    }
    this.i += op.length;
    this.ws();
    return { kind: "cmp", op, l, r: this.operand() };
  }

  private operand(): Operand {
    const c = this.s[this.i];
    if (c === '"' || c === "'") return { kind: "lit", v: this.str() };
    const num = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i, this.i + 64));
    if (num) {
      this.i += num[0].length;
      return { kind: "lit", v: Number(num[0]) };
    }
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (this.s.startsWith(word, this.i) && !/[\w.[]/.test(this.s[this.i + word.length] ?? "")) {
        this.i += word.length;
        return { kind: "lit", v };
      }
    }
    return { kind: "path", steps: this.relPath() };
  }

  /** @, @.a.b, a.b[0], a['x y']: names and indexes only. */
  private relPath(): Simple[] {
    const steps: Simple[] = [];
    let needName = true;
    if (this.eat("@")) needName = false;
    for (;;) {
      if (needName || this.eat(".")) {
        const m = /^[^\s.[\]()=!<>*^$&|'"]+/.exec(this.s.slice(this.i));
        if (!m) this.fail("Expected a name");
        this.i += m[0].length;
        steps.push({ kind: "name", name: m[0] });
        needName = false;
      } else if (this.s[this.i] === "[") {
        this.i++;
        this.ws();
        steps.push(this.simpleBracket());
        this.ws();
        if (!this.eat("]")) this.fail('Expected "]"');
      } else {
        return steps;
      }
    }
  }
}

// ---- Evaluation ----

function walk(cur: unknown, steps: Simple[]): unknown {
  for (const st of steps) {
    cur = st.kind === "name" ? member(cur, st.name) : index(cur, st.i);
    if (cur === undefined) return undefined;
  }
  return cur;
}

function value(o: Operand, node: unknown): unknown {
  return o.kind === "lit" ? o.v : walk(node, o.steps);
}

function compare(op: string, a: unknown, b: unknown): boolean {
  const x = toNum(a), y = toNum(b);
  const numeric = (typeof a === "number" || typeof b === "number") && !Number.isNaN(x) && !Number.isNaN(y);
  switch (op) {
    case "==": return numeric ? x === y : isPrimitive(a) && a === b;
    case "!=": return !compare("==", a, b);
    case "*=": case "^=": case "$=": {
      if (!isText(a) || !isText(b)) return false;
      const s = String(a), t = String(b);
      return op === "*=" ? s.includes(t) : op === "^=" ? s.startsWith(t) : s.endsWith(t);
    }
  }
  // < <= > >=: numbers (numeric text counts), else text with text.
  let d: number;
  if (!Number.isNaN(x) && !Number.isNaN(y)) d = x - y;
  else if (typeof a === "string" && typeof b === "string") d = a < b ? -1 : a > b ? 1 : 0;
  else return false;
  return op === "<" ? d < 0 : op === "<=" ? d <= 0 : op === ">" ? d > 0 : d >= 0;
}

const isPrimitive = (v: unknown) => v === null || typeof v !== "object";
const isText = (v: unknown) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

function test(f: Filter, node: unknown): boolean {
  switch (f.kind) {
    case "or": return test(f.l, node) || test(f.r, node);
    case "and": return test(f.l, node) && test(f.r, node);
    case "not": return !test(f.f, node);
    case "exists": return value(f.p, node) !== undefined;
    case "cmp": return compare(f.op, value(f.l, node), value(f.r, node));
  }
}

/** All values the query selects, in document order. */
export function queryAll(data: unknown, path: string): unknown[] {
  const steps = new QueryParser(path).parse();
  let nodes: unknown[] = [data];
  for (const st of steps) {
    if (st.kind === "desc") {
      nodes = descendants(nodes);
      continue;
    }
    const next: unknown[] = [];
    for (const n of nodes) {
      if (st.kind === "name" || st.kind === "index") {
        const v = st.kind === "name" ? member(n, st.name) : index(n, st.i);
        if (v !== undefined) next.push(v);
      } else {
        for (const c of children(n)) if (st.kind === "all" || test(st.f, c)) next.push(c);
      }
    }
    nodes = next;
    if (!nodes.length) break;
  }
  return nodes;
}

/** The first value the query selects, or undefined. Throws on a malformed query. */
export function query(data: unknown, path: string): unknown {
  return queryAll(data, path)[0];
}
