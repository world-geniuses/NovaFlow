// 计价表达式引擎：把「模型价」写成表达式，按本次用量求值。
//
// 口径来自实测校准（见 gateway/DESIGN.md）：
//   表达式变量是**原始 token 数**，系数是 **USD / 百万 token**，所以
//     usd   = expr(tokens) / 1e6
//     quota = round(usd * quota_per_unit * group_ratio)
//
// 支持的语法就是官方预设实际用到的那个子集（故意做小，方便审计）：
//   数字 / 变量 / 字符串 / 括号 / 一元 - ! / * / + - / < <= > >= / == != / && / || / ?: /
//   函数 weekday("TZ")、hour("TZ")、tier("名字", 表达式)
//
// 变量：p 输入(缓存未命中)、cr 缓存命中、c 输出、cc 缓存写入、img 图片、img_cr 图片缓存命中、len 上下文长度

const TZ_CACHE = new Map();

/** 取某个时区下的时间字段（ISO 星期：周一=1…周日=7；小时 0–23） */
function zonedPart(date, timeZone) {
  let fmt = TZ_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    TZ_CACHE.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return { weekday: WD[p.weekday], hour: Number(p.hour), date: `${p.year}-${p.month}-${p.day}` };
}

// ── 词法 ──────────────────────────────────────────────────────

const PUNCT = ['||', '&&', '==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '(', ')', ',', '?', ':', '!'];

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"' || ch === "'") {
      const end = src.indexOf(ch, i + 1);
      if (end < 0) throw new Error(`字符串没有闭合：${src.slice(i, i + 20)}`);
      out.push({ t: 'str', v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(src.slice(i));
      out.push({ t: 'num', v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      out.push({ t: 'ident', v: m[0] });
      i += m[0].length;
      continue;
    }
    const p = PUNCT.find((s) => src.startsWith(s, i));
    if (!p) throw new Error(`表达式里有不认识的字符 ${JSON.stringify(ch)}（位置 ${i}）`);
    out.push({ t: 'punct', v: p });
    i += p.length;
  }
  out.push({ t: 'eof', v: null });
  return out;
}

// ── 语法（递归下降） ──────────────────────────────────────────

function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = (v) => {
    const tk = tokens[pos];
    if (tk.t !== 'punct' || tk.v !== v) throw new Error(`期望 ${JSON.stringify(v)}，实际 ${JSON.stringify(tk.v ?? tk.t)}`);
    pos++;
  };
  const isPunct = (v) => { const tk = peek(); return tk.t === 'punct' && tk.v === v; };

  function ternary() {
    const test = or();
    if (!isPunct('?')) return test;
    eat('?');
    const yes = ternary();
    eat(':');
    const no = ternary();
    return { k: 'cond', test, yes, no };
  }
  // 优先级层：用函数声明（会提升），引用在**调用时**解析，避免 const 之间的暂时性死区
  const level = (next, ops) => () => {
    let left = next();
    while (peek().t === 'punct' && ops.includes(peek().v)) {
      const op = peek().v; pos++;
      left = { k: 'bin', op, left, right: next() };
    }
    return left;
  };
  function or() { return level(and, ['||'])(); }
  function and() { return level(equality, ['&&'])(); }
  function equality() { return level(relational, ['==', '!='])(); }
  function relational() { return level(additive, ['<', '<=', '>', '>='])(); }
  function additive() { return level(multiplicative, ['+', '-'])(); }
  function multiplicative() { return level(unary, ['*', '/'])(); }

  function unary() {
    if (isPunct('-') || isPunct('!')) { const op = peek().v; pos++; return { k: 'un', op, arg: unary() }; }
    return primary();
  }

  function primary() {
    const tk = peek();
    if (tk.t === 'num') { pos++; return { k: 'num', v: tk.v }; }
    if (tk.t === 'str') { pos++; return { k: 'str', v: tk.v }; }   // 只做函数参数用（时区名、档位名）
    if (tk.t === 'punct' && tk.v === '(') { eat('('); const e = ternary(); eat(')'); return e; }
    if (tk.t === 'ident') {
      pos++;
      if (isPunct('(')) {
        eat('(');
        const args = [];
        if (!isPunct(')')) {
          args.push(ternary());
          while (isPunct(',')) { eat(','); args.push(ternary()); }
        }
        eat(')');
        return { k: 'call', name: tk.v, args };
      }
      return { k: 'var', name: tk.v };
    }
    throw new Error(`表达式在 ${JSON.stringify(tk.v ?? tk.t)} 处不完整`);
  }

  const ast = ternary();
  if (peek().t !== 'eof') throw new Error(`表达式尾部有多余内容：${JSON.stringify(peek().v)}`);
  return ast;
}

// ── 求值 ──────────────────────────────────────────────────────

const VARS = new Set(['p', 'cr', 'c', 'cc', 'img', 'img_cr', 'len']);

function callFn(name, args, ctx) {
  if (name === 'tier') {
    if (typeof args[0] !== 'string') throw new Error('tier() 的第一个参数必须是字符串');
    const value = args[1];
    ctx.tier = args[0];
    return value;
  }
  if (name === 'weekday' || name === 'hour') {
    if (typeof args[0] !== 'string') throw new Error(`${name}() 的参数必须是时区字符串，例如 weekday("UTC")`);
    const z = zonedPart(ctx.now, args[0]);
    return name === 'weekday' ? z.weekday : z.hour;
  }
  throw new Error(`表达式里用了不支持的函数 ${name}()`);
}

function evalNode(node, ctx) {
  switch (node.k) {
    case 'num': return node.v;
    case 'str': return node.v;
    case 'var':
      if (!VARS.has(node.name)) throw new Error(`表达式里用了未知变量 ${node.name}`);
      return Number(ctx.usage[node.name] ?? 0);
    case 'un': return node.op === '-' ? -evalNode(node.arg, ctx) : !evalNode(node.arg, ctx);
    case 'cond': return evalNode(node.test, ctx) ? evalNode(node.yes, ctx) : evalNode(node.no, ctx);
    case 'call': return callFn(node.name, node.args.map((a) => evalNode(a, ctx)), ctx);
    case 'bin': {
      const a = evalNode(node.left, ctx);
      // 短路：&& / || 的右值只在需要时求值（预设里右侧没有副作用，但保持语义正确）
      if (node.op === '&&') return a ? evalNode(node.right, ctx) : a;
      if (node.op === '||') return a ? a : evalNode(node.right, ctx);
      const b = evalNode(node.right, ctx);
      switch (node.op) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return b === 0 ? 0 : a / b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        case '==': return a === b;
        case '!=': return a !== b;
        default: throw new Error(`不支持的运算符 ${node.op}`);
      }
    }
    default: throw new Error(`不支持的语法节点 ${node.k}`);
  }
}

const astCache = new Map();

/** 求值：返回 { amount, tier }，amount = expr(tokens)，单位是「USD 的 1e6 倍」 */
export function evaluatePricing(expr, usage, now = new Date()) {
  if (typeof expr !== 'string' || !expr.trim()) throw new Error('计价表达式为空');
  let ast = astCache.get(expr);
  if (!ast) { ast = parse(tokenize(expr)); astCache.set(expr, ast); }
  const ctx = { usage, now, tier: null };
  // 布尔结果参与算术时按 1/0 处理（预设不会这么写，但别悄悄给出 NaN）
  const amount = Number(evalNode(ast, ctx));
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`计价表达式求值结果非法：${amount}`);
  return { amount, tier: ctx.tier };
}

/**
 * 本次请求该扣多少积分。
 * @returns {{points:number, usd:number, amount:number, tier:string|null}}
 */
export function pointsFor({ expr, usage, pointsPerUsd = 700, groupRatio = 1, now = new Date() }) {
  const { amount, tier } = evaluatePricing(expr, usage, now);
  const usd = amount / 1e6;
  return { points: Math.max(1, Math.ceil(usd * pointsPerUsd * groupRatio)), usd, amount, tier };
}

export const __internals = { tokenize, parse, zonedPart };
