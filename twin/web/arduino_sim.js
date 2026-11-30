/* arduino_sim.js — 바이브코딩으로 만든 아두이노 코드(.ino)를 브라우저에서 돌리는 작은 시뮬레이터
 *
 * - 컴파일러가 아니라 "아두이노 C++의 자주 쓰는 부분"을 JavaScript로 바꿔 실행한다(외부 의존 없음, file:// 동작).
 * - 지원: 전역/지역 변수, 배열, 함수, if/for/while/switch, #define, enum, String, Serial, SoftwareSerial,
 *   pinMode/digitalWrite/digitalRead/analogWrite/analogRead, delay/millis/micros, pulseIn, tone/noTone, map/constrain 등.
 * - 미지원: class/struct/template, 포인터 연산, 외부 라이브러리(Servo, Wire 등), 인터럽트.
 * - 핀 → 로봇 동작(모터·부저·센서) 연결은 hooks로 바깥(smars_console.html)이 맡는다.
 *
 * window.ArduinoSim = { transpile(src) → { js, warnings }, Sim(hooks) }
 */
(function (g) {
'use strict';

class SimError extends Error {
  // line: 원래 코드의 줄 번호(알 때만). errors: 검사기가 찾은 오류 목록 [{line, msg}]
  constructor(msg, line = null, errors = null) {
    super(line ? `${line}번째 줄: ${msg}` : msg);
    this.line = line; this.plain = msg; this.errors = errors || [{ line, msg }];
  }
}
const STOP = { stop: true };   // 정지 신호(오류 아님)

// ─── 1. 변환기 ─────────────────────────────────────────────────────────────
const BASE_LIST = [
  'unsigned\\s+long\\s+long', 'unsigned\\s+long\\s+int', 'unsigned\\s+long', 'unsigned\\s+int', 'unsigned\\s+short',
  'unsigned\\s+char', 'signed\\s+char', 'long\\s+long', 'long\\s+int', 'long\\s+double', 'short\\s+int',
  'unsigned', 'signed', 'long', 'short', 'int', 'byte', 'char', 'bool', 'boolean', 'float', 'double', 'word',
  'String', 'size_t', 'auto', 'u?int(?:8|16|32|64)_t', 'void',
];
const QUAL = '(?:(?:const|static|volatile|constexpr|inline|register)\\s+)*';
const ESC = { n: 10, r: 13, t: 9, 0: 0, '\\': 92, "'": 39, '"': 34, a: 7, b: 8, f: 12, v: 11 };
const PWM_PINS = [3, 5, 6, 9, 10, 11];

function kindOf(base, ptr, isArr) {
  const b = base.replace(/\s+/g, ' ');
  if (b === 'char' || b === 'signed char') return (ptr || isArr) ? 'string' : 'char';
  if (ptr) return 'ptr';
  if (b === 'String') return 'string';
  if (/float|double/.test(b)) return 'float';
  if (b === 'bool' || b === 'boolean') return 'bool';
  if (b === 'void') return 'void';
  if (b === 'auto') return 'auto';
  return 'int';
}

// 괄호 짝 찾기: s[i]가 여는 괄호일 때 짝이 되는 닫는 괄호 위치
function matchClose(s, i) {
  const open = s[i], close = { '(': ')', '[': ']', '{': '}' }[open];
  let d = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === open) d++;
    else if (s[j] === close) { d--; if (d === 0) return j; }
  }
  return -1;
}
// 최상위 쉼표로 나누기
function splitTop(s) {
  const out = []; let d = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) d--;
    else if (c === ',' && d === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

// 1-1. 주석 제거, 문자열·글자 상수를 자리표시로
function scan(src) {
  const strs = []; let out = ''; let i = 0; const n = src.length; let line = 1;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '\n') line++;
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2;
      const nl = (src.slice(i, end).match(/\n/g) || []).length; line += nl;
      out += '\n'.repeat(nl); i = end; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"' && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
      if (src[j] !== '"') throw new SimError('큰따옴표(")가 닫히지 않았습니다. 문자열 끝에 " 를 넣으세요.', line);
      strs.push(src.slice(i, j + 1)); out += `__S${strs.length - 1}__`; i = j + 1; continue;
    }
    if (c === "'") {
      let j = i + 1, val;
      if (src[j] === '\\') {
        const e = src[j + 1];
        if (e === 'x') { const m = /^[0-9a-fA-F]{1,2}/.exec(src.slice(j + 2)); val = m ? parseInt(m[0], 16) : 0; j += 2 + (m ? m[0].length : 0); }
        else { val = e in ESC ? ESC[e] : e.charCodeAt(0); j += 2; }
      } else { val = src.codePointAt(j); j += val > 0xffff ? 2 : 1; }
      if (src[j] !== "'") throw new SimError(`작은따옴표(')에는 글자 하나만 넣습니다('A'). 여러 글자는 큰따옴표("ABC")를 쓰세요.`, line);
      out += `__C${val}__`; i = j + 1; continue;
    }
    out += c; i++;
  }
  return { code: out, strs };
}

// ─── 1-0. 검사기: 실행 전에 흔한 실수를 줄 번호와 함께 찾는다 ───────────────
const lineAt = (s, i) => s.slice(0, i).split('\n').length;
// 아두이노 기본 함수의 인자 개수 [최소, 최대, 설명]
const API_ARITY = {
  pinMode: [2, 2, '핀, INPUT/OUTPUT'], digitalWrite: [2, 2, '핀, HIGH/LOW'], digitalRead: [1, 1, '핀'],
  analogWrite: [2, 2, '핀, 0~255'], analogRead: [1, 1, '핀'], delay: [1, 1, '밀리초'], delayMicroseconds: [1, 1, '마이크로초'],
  millis: [0, 0, ''], micros: [0, 0, ''], pulseIn: [2, 3, '핀, HIGH/LOW[, 제한 시간]'], tone: [2, 3, '핀, 주파수[, 길이]'],
  noTone: [1, 1, '핀'], map: [5, 5, '값, 원래 최소, 원래 최대, 새 최소, 새 최대'], constrain: [3, 3, '값, 최소, 최대'],
  random: [1, 2, '최대 또는 (최소, 최대)'],
};
function checkCalls(code, arity, problems) {
  const re = /(?<![\w.$])([A-Za-z_]\w*)\s*\(/g; let m;
  while ((m = re.exec(code))) {
    const name = m[1];
    if (/function\s+$/.test(code.slice(Math.max(0, m.index - 12), m.index))) continue;
    const user = arity[name];
    const spec = user ? (user.n === 1 ? [user.min, user.max, ''] : null) : API_ARITY[name];
    if (!spec) continue;
    const open = re.lastIndex - 1, close = matchClose(code, open);
    if (close < 0) continue;
    const inner = code.slice(open + 1, close).trim();
    const n = inner ? splitTop(inner).length : 0;
    if (n < spec[0] || n > spec[1]) {
      const want = spec[0] === spec[1] ? `${spec[0]}개` : `${spec[0]}~${spec[1]}개`;
      problems.push({ level: 'error', line: lineAt(code, m.index),
        msg: `${name}()에는 값이 ${want}${spec[2] ? `(${spec[2]})` : ''} 필요한데 ${n}개를 넣었습니다.` });
    }
  }
}
const JS_WORDS = new Set(('if else for while do switch case default break continue return true false let const async function await of '
  + 'typeof new void this Number String Boolean Math Array Infinity NaN undefined null in '
  + 'unsigned signed long short int byte char bool boolean float double word size_t auto static volatile register inline constexpr').split(' '));
const API_CACHE = new Map();
function apiNamesFor(libs) {
  const key = [...(libs || [])].sort().join(',');
  if (!API_CACHE.has(key)) API_CACHE.set(key, Object.keys(new Sim({ libs: [...(libs || [])] })._api()));
  return API_CACHE.get(key);
}
function editDist(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function checkNames(code, kinds, funcs, declared, problems, apiNames) {
  const known = new Set([...Object.keys(kinds), ...funcs, ...declared, ...(apiNames || apiNamesFor([]))]);
  code = code.replace(/"[^"\n]*"/g, '""');   // 변환기가 넣은 문자열("Servo" 등). 원래 문자열은 이미 자리표시(__S0__)
  for (const m of code.matchAll(/\blet\s+(\w+)/g)) known.add(m[1]);
  for (const m of code.matchAll(/\bfunction\s+\w+\s*\(([^)]*)\)/g))
    for (const p of m[1].split(',')) { const n = (/^\s*(\w+)/.exec(p) || [])[1]; if (n) known.add(n); }
  const seen = new Set(); let count = 0;
  const re = /(?<![\w.$])([A-Za-z_]\w*)/g; let m;
  while ((m = re.exec(code))) {
    const n = m[1];
    if (n.startsWith('__') || JS_WORDS.has(n) || known.has(n) || /^u?int\d+_t$/.test(n) || seen.has(n)) continue;
    if (/\.\s*$/.test(code.slice(Math.max(0, m.index - 3), m.index))) continue;   // obj . name
    seen.add(n);
    const cand = [...known].filter(k => !k.startsWith('__') && k.length >= 3)
      .map(k => [k, k.toLowerCase() === n.toLowerCase() ? 0 : editDist(k.toLowerCase(), n.toLowerCase())])
      .filter(x => x[1] <= Math.min(2, Math.floor(n.length / 3))).sort((a, b) => a[1] - b[1])[0];
    problems.push({ level: 'error', line: lineAt(code, m.index), msg: cand
      ? `"${n}"를 찾을 수 없습니다. "${cand[0]}"를 잘못 쓴 것 아닌가요? (대·소문자도 정확히 맞춰야 합니다)`
      : `"${n}"를 찾을 수 없습니다. 선언하지 않은 변수·함수이거나, 시뮬레이터가 지원하지 않는 함수입니다.` });
    if (++count >= 6) break;
  }
}

// 괄호 짝·세미콜론 누락·자주 하는 실수(문자열·주석·전처리 줄을 지운 코드에서)
function checkStructure(code, errors, warnings) {
  const stack = [], openOf = new Map(), lineEnd = [];
  let line = 1;
  const WANT = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i <= code.length; i++) {
    const c = code[i];
    if (c === '\n' || i === code.length) {
      const top = [...stack].reverse().find(x => x.c === '{');
      lineEnd[line] = { inParen: stack.some(x => x.c !== '{'), init: !!(top && top.init), idx: i };
      line++; continue;
    }
    if (c === '(' || c === '[') stack.push({ c, i, line });
    else if (c === '{') {
      const before = code.slice(Math.max(0, i - 12), i).trimEnd();
      const parent = stack[stack.length - 1];
      const init = /[=,(]$|\breturn$/.test(before) && !/\)$/.test(before) || (before.endsWith('{') && parent && parent.init)
        || /\benum\b[\w\s:]*$/.test(code.slice(Math.max(0, i - 80), i));
      stack.push({ c, i, line, init: !!init });
    } else if (WANT[c]) {
      const want = WANT[c];
      if (!stack.length) { errors.push({ line, msg: `짝이 없는 '${c}'가 있습니다. 여는 '${want}'가 빠졌거나 '${c}'가 하나 더 들어갔습니다.` }); return; }
      const top = stack.pop();
      if (top.c !== want && top.c === '{') {   // { 안에서 ) ] 가 남음 → 닫는 괄호가 하나 더 들어감
        errors.push({ line, msg: `짝이 없는 '${c}'가 있습니다. 여는 '${want}'가 빠졌거나 '${c}'가 하나 더 들어갔습니다.` });
        return;
      }
      if (top.c !== want) {
        errors.push({ line: top.line, msg: `'${top.c}'가 닫히지 않았습니다(${line}번째 줄에서 '${c}'를 만났습니다). 짝이 되는 '${({ '(': ')', '[': ']', '{': '}' })[top.c]}'를 넣으세요.` });
        return;
      }
      openOf.set(i, top.i);
      // 같은 줄에서 문장 뒤에 바로 } 가 오면 세미콜론 누락: { Serial.begin(9600) }
      if (c === '}' && !top.init) {
        const pre = code.slice(top.i + 1, i), lastNl = pre.lastIndexOf('\n');
        const tail = pre.slice(lastNl + 1).trimEnd();
        if (/(?:[\w)\]]|\+\+|--)$/.test(tail) && !/(?:^|[\s;{}])(?:else|do)$/.test(tail) && pre.trim())
          errors.push({ line, msg: "'}' 앞 문장 끝에 세미콜론(;)이 빠졌습니다." });
      }
    }
  }
  if (stack.length) {
    const top = stack[stack.length - 1];
    errors.push({ line: top.line, msg: `'${top.c}'가 닫히지 않았습니다. 짝이 되는 '${({ '(': ')', '[': ']', '{': '}' })[top.c]}'를 넣으세요.` });
    return;
  }
  // 세미콜론 누락: 문장처럼 끝난 줄 다음에 새 문장이 오면
  const lines = code.split('\n');
  const nextSig = k => { for (let j = k + 1; j < lines.length; j++) if (lines[j].trim()) return lines[j].trim(); return ''; };
  for (let k = 0; k < lines.length; k++) {
    const t = lines[k].trim(), ln = k + 1;
    if (!t) continue;
    const st = lineEnd[ln];
    if (!st || st.inParen || st.init) continue;
    if (!/(?:[\w)\]]|\+\+|--)$/.test(t)) continue;
    if (/(?:^|[\s}])(?:else|do)$/.test(t) || /^(?:public|private|protected)$/.test(t)) continue;
    if (t.endsWith(')')) {
      const endIdx = code.lastIndexOf(')', st.idx);
      const o = openOf.get(endIdx);
      if (o != null && /\b(?:if|for|while|switch)\s*$/.test(code.slice(Math.max(0, o - 10), o))) continue;
    }
    const nx = nextSig(k);
    if (!nx || /^(?:[{.)\],;?:=<>+\-*/%&|^]|__S)/.test(nx)) continue;
    errors.push({ line: ln, msg: '줄 끝에 세미콜론(;)이 빠졌습니다.' });
    if (errors.length >= 6) return;
  }
  // 자주 하는 실수(경고)
  const re = /\b(if|while|for)\s*\(/g; let m;
  while ((m = re.exec(code))) {
    const open = re.lastIndex - 1, close = matchClose(code, open);
    if (close < 0) continue;
    const inner = code.slice(open + 1, close), ln = lineAt(code, m.index);
    if (m[1] === 'if' && /(?:^|[^=!<>+\-*/%&|^])=(?!=)/.test(inner))
      warnings.push({ line: ln, msg: `if 조건에 '='(값 넣기)를 썼습니다. 같은지 비교하려면 '=='를 쓰세요.` });
    const after = code.slice(close + 1).match(/^\s*;/);
    const doWhile = m[1] === 'while' && /\}\s*$/.test(code.slice(0, m.index));
    if (after && !doWhile)
      warnings.push({ line: ln, msg: `${m[1]} (…) 바로 뒤에 ';'가 있어 조건${m[1] === 'if' ? '과 상관없이' : '문이 빈 채로 반복되고'} 아래 코드가 실행됩니다. ';'를 지우세요.` });
  }
}

// 전체 검사: { errors:[{line,msg}], warnings:[{line,msg}], r(transpile 결과) }
function check(src, opts = {}) {
  opts = { ...opts, apiNames: apiNamesFor(opts.libs) };
  const errors = [], warnings = [];
  const text = String(src || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) { errors.push({ line: null, msg: '코드가 비어 있습니다. AI가 만들어 준 .ino 코드 전체를 붙여 넣으세요.' }); return { errors, warnings }; }
  let sc;
  try { sc = scan(text); } catch (e) { errors.push({ line: e.line || null, msg: e.plain || e.message }); return { errors, warnings }; }
  // 전처리 줄(줄 잇기 \ 포함)은 구조 검사에서 뺀다
  const ls = sc.code.split('\n'); let cont = false;
  for (let k = 0; k < ls.length; k++) {
    const pre = cont || ls[k].trim().startsWith('#');
    cont = pre && /\\\s*$/.test(ls[k]);
    if (pre) ls[k] = '';
  }
  checkStructure(ls.join('\n'), errors, warnings);
  if (errors.length) return { errors, warnings };
  let r;
  try { r = transpile(text, opts); }
  catch (e) { errors.push({ line: e.line || null, msg: e.plain || e.message }); return { errors, warnings }; }
  for (const w of r.warnings) warnings.push({ line: null, msg: w });
  for (const p of r.problems) (p.level === 'error' ? errors : warnings).push({ line: p.line, msg: p.msg });
  if (!r.funcs.has('setup')) warnings.push({ line: null, msg: 'setup() 함수가 없습니다. 핀 설정(pinMode)·Serial.begin은 보통 setup()에 넣습니다.' });
  if (!errors.length) {
    const e = jsSyntax(r, opts.apiNames);
    if (e) errors.push(e);
  }
  errors.sort((a, b) => (a.line || 0) - (b.line || 0));
  return { errors, warnings, r };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function wrapJs(js, names) {
  return `"use strict";\nconst {${names.join(', ')}} = __api;\nreturn (async () => {\n${js}\n;return { setup: typeof setup === 'function' ? setup : null, loop: typeof loop === 'function' ? loop : null };\n})();`;
}
const JS_MSG = [
  [/has already been declared/, m => `"${(/'?(\w+)'? has already/.exec(m) || [])[1]}"라는 이름을 두 번 선언했습니다(또는 아두이노 기본 함수 이름과 같습니다). 이름을 바꾸세요.`],
  [/Unexpected end of input/, () => '코드가 중간에 끝났습니다. 괄호나 세미콜론이 빠졌는지 확인하세요.'],
  [/Unexpected token|Unexpected identifier|missing \) after|Invalid or unexpected token|Unexpected number|Unexpected string/, m => `문법이 맞지 않는 곳이 있습니다(${m}). 빠진 기호(; , ) })나 잘못 쓴 단어를 확인하세요.`],
  [/Invalid left-hand side/, () => '값을 넣을 수 없는 곳에 = 를 썼습니다.'],
];
// 생성 코드 문법 오류를 함수 단위로 좁혀 원래 줄 번호로 알려 준다
function jsSyntax(r, names) {
  try { new AsyncFunction('__api', wrapJs(r.js, names)); return null; } catch (e) {
    const tr = msg => { for (const [re, f] of JS_MSG) if (re.test(msg)) return f(msg); return `코드를 해석하지 못했습니다(${msg}).`; };
    const js = r.js, off = r.hoistedLines || 0;
    const starts = [...js.matchAll(/(^|\n)async function (\w+)/g)].map(m => ({ i: m.index + m[1].length, name: m[2] }));
    for (let k = 0; k < starts.length; k++) {
      const a = starts[k].i, b = k + 1 < starts.length ? starts[k + 1].i : js.length;
      let chunk = js.slice(a, b);
      // 다음 함수 앞에 끼어 있는 전역 선언까지 함께 시험하지 않도록, 함수 본문만 자른다
      const open = chunk.indexOf('{'), close = open >= 0 ? matchClose(chunk, open) : -1;
      if (close > 0) chunk = chunk.slice(0, close + 1);
      try { new AsyncFunction(chunk); } catch (e2) {
        const line = js.slice(0, a).split('\n').length - off;
        return { line, msg: `${starts[k].name}() 함수 안: ${tr(e2.message)}` };
      }
    }
    return { line: null, msg: tr(e.message) };
  }
}

// ─── 라이브러리(로봇별 허용 목록 opts.libs) ─────────────────────────────────
// cls: C++ 클래스(객체 선언 → __new), async: 기다려야 하는 메서드(await), header: #include 이름
const LIB_DEFS = {
  Servo:          { header: /^Servo(\.h)?$/, cls: true },
  ServoTimer2:    { header: /^ServoTimer2(\.h)?$/, cls: true },
  ESP32_ISR_Servo:{ header: /^ESP32_ISR_Servo(\.h)?$/ },
  LedControl:     { header: /^LedControl(\.h)?$/, cls: true },
  Otto:           { header: /^Otto\w*(\.h)?$/, cls: true, async: ['home', 'walk', 'turn', 'bend', 'shakeLeg', 'updown', 'swing',
    'tiptoeSwing', 'jitter', 'ascendingTurn', 'moonwalker', 'crusaito', 'flapping', 'jump', '_tone', 'bendTones', 'sing',
    'playGesture', '_moveServos', '_moveSingle', 'oscillateServos', '_execute', 'writeText'] },
  Wire:           { header: /^Wire(\.h)?$/ },
  WiFi:           { header: /^(WiFi|WebServer|ESPmDNS|WiFiClient|WiFiAP)(\.h)?$/ },
};
// 시뮬레이터에 없는(허용 안 된) 부품 라이브러리 → 실행 전에 알려 준다
const BLOCK_LIBS = ['Servo', 'ServoTimer2', 'ESP32_ISR_Servo', 'LedControl', 'Otto', 'Wire', 'WiFi', 'WebServer',
  'LiquidCrystal\\w*', 'Adafruit\\w*', 'SPI', 'NewPing', 'IRremote\\w*', 'DHT', 'MPU6050\\w*', 'I2Cdev'];
const libAllowed = (libs, name) => libs.has(name) || (name === 'WebServer' && libs.has('WiFi'));

function transpile(src, opts = {}) {
  const libs = new Set(opts.libs || []);
  const robotName = opts.robotName || 'SMARS 수업 로봇';
  const warnings = [];
  const problems = [];                    // 검사기용 [{level:'error'|'warn', line, msg}]
  const declared = new Set();             // #define·enum·매크로 인자 등 변수 선언 밖에서 생기는 이름
  let { code, strs } = scan(String(src).replace(/\r\n?/g, '\n'));

  // 1-2. 전처리기(#include, #define, #if…)
  code = code.replace(/\\\n/g, ' ');
  code = code.split('\n').map(ln => {
    const t = ln.trim();
    if (!t.startsWith('#')) return ln;
    let m;
    if ((m = /^#\s*include\s*[<"_]?\s*([\w./]*)/.exec(t))) {
      const lib = m[1] || '';
      const okLib = [...libs].some(n => LIB_DEFS[n] && LIB_DEFS[n].header.test(lib));
      if (lib && !okLib && !/^(Arduino|SoftwareSerial|EEPROM|math|avr\/\w+)(\.h)?$/.test(lib) && !/^__S\d+__$/.test(lib))
        warnings.push(`#include ${lib}: 시뮬레이터에 없는 라이브러리입니다. 이 라이브러리 함수를 쓰면 실행 중 오류가 납니다.`);
      return '';
    }
    if ((m = /^#\s*define\s+(\w+)\(([^)]*)\)\s*(.*)$/.exec(t))) {
      declared.add(m[1]); for (const a of m[2].split(',')) if (a.trim()) declared.add(a.trim());
      return `const ${m[1]} = (${m[2]}) => (${m[3] || 0});`;
    }
    if ((m = /^#\s*define\s+(\w+)\s*(.*)$/.exec(t)) && declared.add(m[1])) return `const ${m[1]} = ${m[2].trim() === '' ? 1 : `(${m[2].trim()})`};`;
    if (/^#\s*(if|ifdef|ifndef|else|elif|endif|pragma|undef|error|warning)/.test(t)) {
      if (!/^#\s*pragma/.test(t)) warnings.push(`${t}: 조건부 컴파일(#if 등)은 무시하고 모든 코드를 그대로 씁니다.`);
      return '';
    }
    return '';
  }).join('\n');

  // 1-3. enum
  const enumTypes = [];
  code = code.replace(/\benum\s+(?:class\s+|struct\s+)?(\w+)?\s*(?::\s*\w+\s*)?\{([^}]*)\}\s*(\w+)?\s*;/g, (all, name, body, v) => {
    if (name) enumTypes.push(name);
    const parts = []; let prev = null;
    for (const it of splitTop(body)) {
      const t = it.trim(); if (!t) continue;
      const m = /^(\w+)\s*(?:=\s*([\s\S]+))?$/.exec(t); if (!m) continue;
      parts.push(`${m[1]} = ${m[2] !== undefined ? `(${m[2]})` : prev === null ? '0' : `(${prev} + 1)`}`);
      prev = m[1]; declared.add(m[1]);
    }
    if (v) declared.add(v);
    const nl = '\n'.repeat((all.match(/\n/g) || []).length);
    return (parts.length ? `const ${parts.join(', ')};` : '') + (v ? ` let ${v} = 0;` : '') + nl;
  });
  for (const t of enumTypes) code = code.replace(new RegExp(`\\b${t}::(\\w+)`, 'g'), '$1');

  // 1-4. 지원하지 않는 문법
  const bad = /\b(struct|class|template|typedef|union|goto|operator|namespace)\b|::/.exec(code);
  if (bad) {
    const line = code.slice(0, bad.index).split('\n').length;
    throw new SimError(`"${bad[0]}"는 시뮬레이터가 지원하지 않습니다. 구조체·클래스 없이 변수와 함수로 다시 써 달라고 AI에게 요청하세요.`, line);
  }
  const blocked = BLOCK_LIBS.filter(n => !libAllowed(libs, n.replace(/\\w\*$/, '')));
  const lib = blocked.length && new RegExp(`\\b(${blocked.join('|')})\\b`).exec(code);
  if (lib) {
    const line = code.slice(0, lib.index).split('\n').length;
    throw new SimError(`${lib[1]} 라이브러리는 시뮬레이터에 없습니다(${robotName}에 없는 부품이거나 외부 라이브러리). 외부 라이브러리 없이 써 달라고 요청하세요.`, line);
  }

  // 1-5. SoftwareSerial 객체
  code = code.replace(/\bSoftwareSerial\s+(\w+)\s*\(([^)]*)\)\s*;/g, (a, name, args) => `let ${name} = __softSerial(${args});`);
  code = code.replace(/\bSoftwareSerial\s+(\w+)\s*=\s*SoftwareSerial\s*\(([^)]*)\)\s*;/g, (a, name, args) => `let ${name} = __softSerial(${args});`);

  // 1-5b. 라이브러리 객체: Servo s; / Servo s[4]; / LedControl lc(12,11,10,1); / LedControl lc = LedControl(…); / Otto Otto;
  const instances = [];                 // { name, cls }
  const libClasses = [...libs].filter(n => LIB_DEFS[n] && LIB_DEFS[n].cls);
  for (const C of libClasses) {
    const re = new RegExp(`(^|[;{}\\n])(\\s*)(?:static\\s+)?${C}\\s+([^;(){}=]+?(?:\\([^;]*?\\)|=\\s*${C}\\s*\\([^;]*?\\))?(?:\\s*,\\s*[^;]+?)*)\\s*;`, 'g');
    code = code.replace(re, (all, pre, sp, body) => {
      const decls = splitTop(body).map(d => {
        const m = /^\s*(\w+)\s*(?:\[\s*([^\]]*)\])?\s*(?:\(([\s\S]*)\)|=\s*\w+\s*\(([\s\S]*)\))?\s*$/.exec(d);
        if (!m) return null;
        instances.push({ name: m[1], cls: C }); declared.add(m[1]);
        const args = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
        return m[2] !== undefined ? `${m[1]} = __newArr("${C}", ${m[2] || 0})` : `${m[1]} = __new("${C}", [${args}])`;
      });
      if (decls.some(x => !x)) return all;
      const nl = s => (s.match(/\n/g) || []).length;
      return `${pre}${sp}let ${decls.join(', ')};` + '\n'.repeat(nl(all) - nl(pre) - nl(sp));
    });
  }

  const BASE = `(?:${BASE_LIST.concat(enumTypes, libClasses).join('|')})`;
  const TYPE = `${QUAL}(${BASE})(?:\\s+const)?(?:\\s+PROGMEM)?((?:\\s*[*&]+\\s*(?:const\\s+)?)|\\s+)`;
  const kinds = Object.create(null);   // 변수 이름 → 'int' | 'char' | 'string' | 'float' | 'bool' | 'ptr' | 'arr'
  const funcs = new Set();
  const arity = Object.create(null);   // 함수 이름 → {min, max, n(정의 개수)}
  const w16s = new Set(), w16a = new Set();   // 16비트로 감쌀 정수 변수(항상 / 비트 조립 때만)

  // 1-6. 함수 정의(최상위) → async function, 원형 선언은 지움
  {
    const depth = []; let d = 0;
    for (let i = 0; i < code.length; i++) { depth.push(d); if (code[i] === '{') d++; else if (code[i] === '}') d--; }
    const re = new RegExp(`(^|[\\s;}])${TYPE}(\\w+)\\s*\\(([^()]*)\\)\\s*(?:const\\s*)?(\\{|;)`, 'g');
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      const at = m.index + m[1].length;
      if (depth[at] !== 0) continue;
      const name = m[4];
      if (['if', 'while', 'for', 'switch', 'return'].includes(name)) continue;
      out += code.slice(last, at);
      if (m[6] === ';') { out += '\n'.repeat((m[0].match(/\n/g) || []).length); last = re.lastIndex; continue; }
      const params = m[5].trim() === '' || m[5].trim() === 'void' ? [] : splitTop(m[5]).map(p => {
        const t = p.replace(/=[\s\S]*$/, '').replace(/\[[^\]]*\]/g, ' ').trim();
        const pm = new RegExp(`^${TYPE}(\\w+)\\s*$`).exec(t + ' ') || new RegExp(`^${TYPE}(\\w+)`).exec(t);
        const nm = (/(\w+)\s*$/.exec(t) || [])[1];
        if (pm && nm) kinds[nm] = kindOf(pm[1], pm[2].includes('*'), /\[/.test(p));
        const dm = /=([\s\S]+)$/.exec(p);
        return nm ? (dm ? `${nm} = ${dm[1].trim()}` : nm) : '_';
      });
      funcs.add(name);
      const ar = arity[name] || (arity[name] = { min: 0, max: 0, n: 0 });
      ar.n++; ar.max = params.length; ar.min = params.filter(x => !x.includes('=')).length;
      out += `async function ${name}(${params.join(', ')}) {` + '\n'.repeat((code.slice(at, re.lastIndex).match(/\n/g) || []).length);
      last = re.lastIndex;
    }
    code = out + code.slice(last);
  }

  checkCalls(code, arity, problems);

  // 1-7. 자잘한 문법: 이진 상수(B1010), sizeof, 형변환, 숫자 접미사, F(), ->, NULL
  code = code.replace(/(?<![\w.$])B([01]{1,8})\b/g, (a, b) => String(parseInt(b, 2)));
  code = code.replace(new RegExp(`\\bsizeof\\s*\\(\\s*(\\w+)\\s*\\)\\s*\\/\\s*sizeof\\s*\\(\\s*(?:\\1\\s*\\[\\s*0\\s*\\]|${BASE}\\s*)\\s*\\)`, 'g'), '$1.length');
  code = code.replace(new RegExp(`\\bsizeof\\s*\\(\\s*(${BASE})\\s*\\)`, 'g'), (a, b) =>
    String(/long|float|double|32/.test(b) ? 4 : /char|byte|bool|8_t/.test(b) ? 1 : 2));
  code = code.replace(/\bsizeof\s*\(\s*(\w+)\s*\)/g, '__sizeof($1)');
  code = code.replace(/\b(?:static|reinterpret|const)_cast\s*<[^>]*>\s*\(/g, '(');
  code = code.replace(/\bF\s*\(\s*(__S\d+__)\s*\)/g, '$1');
  code = code.replace(/->/g, '.').replace(/\b(NULL|nullptr)\b/g, '0').replace(/\bPROGMEM\b/g, '');
  // 16진수는 F가 숫자 자리이므로 u·l 접미사만 지운다(0xFF를 0xF + f로 읽지 않게)
  code = code.replace(/\b(0[xX][0-9a-fA-F]+)(?:[uU][lL]{0,2}|[lL]{1,2}[uU]?)\b/g, '$1');
  code = code.replace(/(?<![\w.])(\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+|\d+(?:[eE][+-]?\d+)?)(?:[uU][lL]{0,2}|[lL]{1,2}[uU]?|[fF])\b/g, '$1');
  // (char)x → 글자 표시, 나머지 형변환은 지움
  code = code.replace(new RegExp(`\\(\\s*(?:const\\s+)?(${BASE})\\s*(\\*?)\\s*\\)\\s*(?=[\\w(\\-+!~.])`, 'g'),
    (a, b, p) => (b === 'char' && !p) ? '__CHARCAST__ ' : '');
  code = code.replace(/(?<![\w.])(?:int|long|byte|word|unsigned)\s*\(/g, '__i(');
  code = code.replace(/(?<![\w.])(?:float|double)\s*\(/g, 'Number(');
  code = code.replace(/(?<![\w.])char\s*\(/g, '__CHARCAST__ (');
  code = code.replace(/(?<![\w.])(?:bool|boolean)\s*\(/g, 'Boolean(');

  // 1-8. 범위 for: for (int x : arr) → for (let x of arr)
  code = code.replace(new RegExp(`\\bfor\\s*\\(\\s*(?:const\\s+)?${BASE}\\s*&?\\s*(\\w+)\\s*:(?!:)`, 'g'), 'for (let $1 of ');

  // 1-9. 변수 선언 → let (static 지역 변수는 맨 위로 올려 값이 유지되게)
  const hoisted = [];
  {
    const re = new RegExp(`(^|[;{}(:])(\\s*)${TYPE}(?=[A-Za-z_])`, 'g');
    let out = '', last = 0, m, depthAt = 0, depthPos = 0;
    const depthTo = pos => {
      for (; depthPos < pos; depthPos++) { if (code[depthPos] === '{') depthAt++; else if (code[depthPos] === '}') depthAt--; }
      return depthAt;
    };
    while ((m = re.exec(code))) {
      const typeStart = m.index + m[1].length + m[2].length;
      const isStatic = /\bstatic\b/.test(m[0]);
      const base = m[3], ptr = m[4].includes('*');
      // 선언 끝(;) 찾기
      let i = re.lastIndex, d = 0;
      for (; i < code.length; i++) {
        const c = code[i];
        if ('([{'.includes(c)) d++;
        else if (')]}'.includes(c)) { if (d === 0) break; d--; }
        else if (c === ';' && d === 0) break;
      }
      const declText = code.slice(re.lastIndex, i);
      const level = depthTo(typeStart);
      const decls = splitTop(declText).map(dt => {
        const dm = /^\s*([*&]*)\s*(\w+)\s*((?:\[[^\]]*\]\s*)*)\s*(?:=\s*([\s\S]*?)|(\{[\s\S]*\}))?\s*$/.exec(dt);
        if (!dm) return dt;
        const name = dm[2], dims = dm[3].trim(), isArr = !!dims;
        let init = dm[4] !== undefined ? dm[4] : dm[5] !== undefined ? dm[5] : undefined;
        const k = kindOf(base, ptr || dm[1].includes('*'), isArr);
        const strInit = init !== undefined && /^\s*__S\d+__\s*$/.test(init);
        kinds[name] = isArr ? (strInit ? 'string' : 'arr') : k;
        // 16비트 정수: int16_t·short는 항상, AVR(우노·나노)의 int는 비트 조립(<<)할 때 음수로 넘어가게
        const b1 = base.replace(/\s+/g, ' ');
        if (!isArr && k === 'int') {
          if (/^(int16_t|short|short int)$/.test(b1)) w16s.add(name);
          else if (opts.board !== 'esp32' && /^(int|signed|signed int)$/.test(b1)) w16a.add(name);
        }
        if (init !== undefined && /^\s*\{/.test(init)) {
          init = init.replace(/\{/g, '[').replace(/\}/g, ']');
          if (!isArr) init = init.replace(/^\s*\[([\s\S]*)\]\s*$/, '$1') || '0';
        }
        if (init === undefined) {
          const dflt = k === 'string' ? '""' : k === 'bool' ? 'false' : '0';
          if (isArr) {
            const sizes = [...dims.matchAll(/\[([^\]]*)\]/g)].map(x => x[1].trim() || '0');
            init = `__arr([${sizes.join(', ')}], ${dflt})`;
          } else init = dflt;
        } else if (!isArr && k === 'int' && /[/.]/.test(init)) init = `__i(${init})`;
        return `${name} = ${init}`;
      });
      out += code.slice(last, typeStart);
      if (isStatic && level > 0) {
        hoisted.push(`let ${decls.join(', ').replace(/\n/g, ' ')};`);
        out += '\n'.repeat((declText.match(/\n/g) || []).length);
        last = i + 1;
      }
      else { out += `let ${decls.join(', ')}`; last = i; }
      re.lastIndex = Math.max(re.lastIndex, i);
    }
    code = out + code.slice(last);
  }

  const isCharId = s => kinds[s] === 'char';
  const floatIds = Object.keys(kinds).filter(k => kinds[k] === 'float');
  const looksFloat = s => /\d\.\d|\d\.(?!\w)|(?<![\w.])\.\d/.test(s) || floatIds.some(f => new RegExp(`\\b${f}\\b`).test(s));

  // 1-10. 출력 인자: 글자(char)는 글자로, 정수 나눗셈은 정수로
  const charArg = a => {
    const t = a.trim();
    if (t.startsWith('__CHARCAST__')) return `__chr(${t.slice(12)})`;
    if (/^\w+$/.test(t) && isCharId(t)) return `__chr(${t})`;
    if (/^__C\d+__$/.test(t)) return `__chr(${t})`;
    if (/__C\d+__/.test(t) && !/[-+*/%]/.test(t)) return t.replace(/__C(\d+)__/g, '__chr($1)');
    return null;
  };
  {
    const re = /\b(\w+)\s*\.\s*(print|println)\s*\(/g;
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      const open = re.lastIndex - 1, close = matchClose(code, open);
      if (close < 0) break;
      const args = splitTop(code.slice(open + 1, close));
      if (args.length && args[0].trim()) {
        const a0 = args[0];
        const c = charArg(a0);
        if (c) args[0] = c;
        else if (a0.includes('/') && args.length === 1 && !looksFloat(a0)) args[0] = `__i(${a0})`;
      }
      out += code.slice(last, open + 1) + args.join(',') + ')';
      last = close + 1; re.lastIndex = close + 1;
    }
    code = out + code.slice(last);
  }
  // String += 글자
  code = code.replace(/\b(\w+)(\s*\+=\s*)([^;]+);/g, (a, lhs, op, rhs) => {
    if (kinds[lhs] !== 'string') return a;
    const c = charArg(rhs);
    return c ? `${lhs}${op}${c};` : a;
  });
  // String(글자)
  code = code.replace(/\bString\s*\(\s*(__CHARCAST__\s*[^()]*?|\w+|__C\d+__)\s*\)/g, (a, x) => {
    const c = charArg(x); return c ? `String(${c})` : a;
  });
  // 문자열 메서드(아두이노 방식: 글자는 숫자, 일부는 제자리 변경)
  code = code.replace(/\.(charAt|indexOf|lastIndexOf|toInt|toFloat|equals|equalsIgnoreCase|c_str|compareTo|startsWith|endsWith)\s*\(/g, '.__$1(');
  code = code.replace(/(?<=(?:^|[;{}]|\))\s*)(\w+)\s*\.\s*(trim|toUpperCase|toLowerCase|replace|remove|concat)\s*\(([^;]*)\)\s*;/gm,
    (a, v, fn, args) => `${v} = ${v}.__${fn}(${args});`);
  code = code.replace(/\.length\s*\(\s*\)/g, '.length');
  // 문자열 글자 하나 읽기 s[i] → 글자 숫자
  for (const name of Object.keys(kinds)) if (kinds[name] === 'string')
    code = code.replace(new RegExp(`(?<![\\w.])${name}\\s*\\[`, 'g'), `__sidx(${name})[`);

  code = code.replace(/__CHARCAST__\s*/g, '').replace(/__C(\d+)__/g, '$1');

  // 1-11. 정수 변수에 대입할 때 정수로 자르기
  {
    const re = /(?<![\w.\]])(\w+)\s*(\/=|=(?!=))/g;
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      const name = m[1];
      if (kinds[name] !== 'int') continue;
      const prev = code.slice(Math.max(0, m.index - 2), m.index);
      if (/[=!<>]$/.test(prev)) continue;
      let i = re.lastIndex, d = 0;
      for (; i < code.length; i++) {
        const c = code[i];
        if ('([{'.includes(c)) d++;
        else if (')]}'.includes(c)) { if (d === 0) break; d--; }
        else if ((c === ';' || c === ',') && d === 0) break;
      }
      const rhs = code.slice(re.lastIndex, i);
      const is16 = w16s.has(name) || (w16a.has(name) && /<</.test(rhs));
      if (!is16 && (!/[/.]/.test(rhs) || /^\s*__i\(/.test(rhs))) continue;
      const fn = is16 ? '__w16' : '__i';
      out += code.slice(last, m.index) + (m[2] === '/=' ? `${name} = ${fn}(${name} / (${rhs}))` : `${name} = ${fn}(${rhs})`);
      last = i; re.lastIndex = i;
    }
    code = out + code.slice(last);
  }

  // 1-12. 반복문 안에서 화면이 멈추지 않게 양보(await __tick())
  {
    const re = /\b(while|for)\s*\(|\bdo\s*\{/g;
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      if (m[0].startsWith('do')) {
        out += code.slice(last, re.lastIndex) + ' await __tick();';
        last = re.lastIndex; continue;
      }
      const open = re.lastIndex - 1, close = matchClose(code, open);
      if (close < 0) break;
      let j = close + 1; while (/\s/.test(code[j] || '')) j++;
      const before = code.slice(0, m.index).trimEnd();
      if (m[1] === 'while' && before.endsWith('}') && code[j] === ';') { re.lastIndex = close + 1; continue; }  // do … while(조건);
      if (code[j] === '{') { out += code.slice(last, j + 1) + ' await __tick();'; last = j + 1; }
      else if (code[j] === ';') { out += code.slice(last, j) + '{ await __tick(); }'; last = j + 1; }
      re.lastIndex = close + 1;
    }
    code = out + code.slice(last);
  }

  checkNames(code, kinds, funcs, declared, problems, opts.apiNames);

  // 1-13. 기다리는 함수는 await
  const awaitNames = [...funcs, 'delay'];
  code = code.replace(new RegExp(`(?<![\\w.$])(?<!function\\s+)(${awaitNames.join('|')})\\s*\\(`, 'g'), 'await $1(');
  // 라이브러리 객체의 시간이 걸리는 메서드(Otto.walk 등)도 await
  for (const { name, cls } of instances) {
    const am = LIB_DEFS[cls].async;
    if (!am) continue;
    code = code.replace(new RegExp(`(?<![\\w.$])(${name}(?:\\s*\\[[^\\]]*\\])?)\\s*\\.\\s*(${am.join('|')})\\s*\\(`, 'g'), 'await $1.$2(');
  }

  // 1-14. 문자열 되돌리기 ("a" "b" 이어 쓰기 포함)
  code = code.replace(/(__S\d+__)\s*(?=__S\d+__)/g, '$1 + ');
  code = code.replace(/__S(\d+)__/g, (a, k) => strs[+k]);

  if (!funcs.has('loop')) throw new SimError('loop() 함수가 없습니다. 아두이노 코드에는 setup()과 loop()가 있어야 합니다.');
  return { js: hoisted.join('\n') + (hoisted.length ? '\n' : '') + code, warnings, problems, hoistedLines: hoisted.length ? hoisted.length : 0, kinds, funcs };
}

// ─── 2. 실행기 ─────────────────────────────────────────────────────────────
const CONSTS = {
  HIGH: 1, LOW: 0, INPUT: 0, OUTPUT: 1, INPUT_PULLUP: 2, LED_BUILTIN: 13,
  A0: 14, A1: 15, A2: 16, A3: 17, A4: 18, A5: 19,
  DEC: 10, HEX: 16, OCT: 8, BIN: 2, PI: Math.PI, HALF_PI: Math.PI / 2, TWO_PI: Math.PI * 2,
  DEG_TO_RAD: Math.PI / 180, RAD_TO_DEG: 180 / Math.PI, LSBFIRST: 0, MSBFIRST: 1, CHANGE: 1, FALLING: 2, RISING: 3,
};
// pitches.h 음 이름(NOTE_C4 = 262 …): tone()과 함께 자주 쓴다
['C', 'CS', 'D', 'DS', 'E', 'F', 'FS', 'G', 'GS', 'A', 'AS', 'B'].forEach((n, k) => {
  for (let o = 0; o <= 8; o++) { const midi = 12 * (o + 1) + k; if (midi >= 23 && midi <= 111) CONSTS[`NOTE_${n}${o}`] = Math.round(440 * 2 ** ((midi - 69) / 12)); }
});
const pinName = p => p >= 14 && p <= 21 ? `A${p - 14}` : `D${p}`;
const trunc = v => Math.trunc(Number(v));

function fmt(v, f) {
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'nan';
    if (!Number.isFinite(v)) return 'inf';
    if (Number.isInteger(v) && (f === 2 || f === 8 || f === 16)) return (v < 0 ? v >>> 0 : v).toString(f).toUpperCase();
    if (Number.isInteger(v) && (f === undefined || f === 10)) return String(v);
    return v.toFixed(f === undefined || f === 10 ? 2 : Math.max(0, Math.min(10, f)));
  }
  if (Array.isArray(v)) return v.every(x => typeof x === 'number') ? String.fromCharCode(...v.filter(x => x > 0)) : String(v);
  return String(v);
}

// 아두이노 String 방식 메서드(이 페이지 안에서만 쓰는 이름 __*)
const strProto = {
  __charAt(i) { return i >= 0 && i < this.length ? this.charCodeAt(i) : 0; },
  __indexOf(x, from) { return String.prototype.indexOf.call(this, typeof x === 'number' ? String.fromCharCode(x) : String(x), from); },
  __lastIndexOf(x, from) { return String.prototype.lastIndexOf.call(this, typeof x === 'number' ? String.fromCharCode(x) : String(x), from); },
  __toInt() { const m = /^\s*[-+]?\d+/.exec(this); return m ? parseInt(m[0], 10) : 0; },
  __toFloat() { const v = parseFloat(this); return Number.isNaN(v) ? 0 : v; },
  __equals(s) { return String(this) === String(s); },
  __equalsIgnoreCase(s) { return String(this).toLowerCase() === String(s).toLowerCase(); },
  __c_str() { return String(this); },
  __compareTo(s) { return String(this) < String(s) ? -1 : String(this) > String(s) ? 1 : 0; },
  __startsWith(s) { return String(this).startsWith(String(s)); },
  __endsWith(s) { return String(this).endsWith(String(s)); },
  __trim() { return String(this).trim(); },
  __toUpperCase() { return String(this).toUpperCase(); },
  __toLowerCase() { return String(this).toLowerCase(); },
  __replace(a, b) { const c = x => typeof x === 'number' ? String.fromCharCode(x) : String(x); return String(this).split(c(a)).join(c(b)); },
  __remove(i, n) { const s = String(this); return n === undefined ? s.slice(0, i) : s.slice(0, i) + s.slice(i + n); },
  __concat(x) { return String(this) + fmt(x); },
};
for (const [k, fn] of Object.entries(strProto))
  if (!Object.prototype.hasOwnProperty.call(String.prototype, k))
    Object.defineProperty(String.prototype, k, { value: fn, configurable: true, writable: true });

class SimSerial {
  constructor(sim, name, isSoft) { this.sim = sim; this.name = name; this.isSoft = isSoft; this.rx = ''; this.tx = ''; this.baud = 0; this.flushT = null; }
  begin(b) { this.baud = Number(b) || 0; this.sim._onBegin(this); }
  end() { this.baud = 0; }
  available() { return this.rx.length; }
  read() { if (!this.rx) return -1; const c = this.rx.charCodeAt(0); this.rx = this.rx.slice(1); return c; }
  peek() { return this.rx ? this.rx.charCodeAt(0) : -1; }
  readString() { const s = this.rx; this.rx = ''; return s; }
  readStringUntil(t) {
    const ch = typeof t === 'number' ? String.fromCharCode(t) : String(t);
    const i = this.rx.indexOf(ch); let s;
    if (i < 0) { s = this.rx; this.rx = ''; } else { s = this.rx.slice(0, i); this.rx = this.rx.slice(i + 1); }
    return s;
  }
  parseInt() { const m = /-?\d+/.exec(this.rx); if (!m) { this.rx = ''; return 0; } this.rx = this.rx.slice(m.index + m[0].length); return parseInt(m[0], 10); }
  parseFloat() { const m = /-?\d+(?:\.\d+)?/.exec(this.rx); if (!m) { this.rx = ''; return 0; } this.rx = this.rx.slice(m.index + m[0].length); return parseFloat(m[0]); }
  find(s) { const t = typeof s === 'number' ? String.fromCharCode(s) : String(s); const i = this.rx.indexOf(t); if (i < 0) { this.rx = ''; return false; } this.rx = this.rx.slice(i + t.length); return true; }
  setTimeout() {}
  flush() {}
  availableForWrite() { return 63; }
  listen() { return true; }
  isListening() { return true; }
  overflow() { return false; }
  print(v, f) { const s = fmt(v, f); this._out(s); return s.length; }
  println(v, f) { const s = (v === undefined ? '' : fmt(v, f)) + '\n'; this._out(s); return s.length; }
  write(v) { this._out(typeof v === 'number' ? String.fromCharCode(v & 255) : fmt(v)); return 1; }
  _out(s) {
    if (!this.baud) this.sim._warnOnce('nobegin' + this.name, `${this.name}.begin(...)을 부르기 전에 ${this.name}로 출력했습니다. 실제 보드에서는 아무것도 나오지 않습니다.`);
    this.tx += s;
    let i;
    while ((i = this.tx.indexOf('\n')) >= 0) {
      const line = this.tx.slice(0, i).replace(/\r$/, '');
      this.tx = this.tx.slice(i + 1);
      this.sim._emit(line, this);
    }
    clearTimeout(this.flushT);
    if (this.tx) this.flushT = setTimeout(() => { if (this.tx) { const t = this.tx; this.tx = ''; this.sim._emit(t, this); } }, 300);
  }
}

// hooks: onSerial(line, portName), onWarn(msg), onPins(), onError(msg), measure(pin) → cm|-1|null, readLine(pin) → 0|1|null, pins() → {trig, echo, buz, line}
// 로봇 설정(hooks): board 'uno'|'nano'|'esp32', libs [허용 라이브러리], robotName, baud {serial, soft},
//   toneWarn(문장|null), i2c {주소: 장치}, imu() → {ax,ay,az(g), gx,gy,gz(°/s)}
class Sim {
  constructor(hooks) {
    this.h = hooks; this.running = false; this.fn = null;
    this.board = hooks.board || 'uno';
    this.libs = hooks.libs || [];
    this.npins = this.board === 'esp32' ? 40 : this.board === 'nano' ? 22 : 20;
    this.reset();
  }
  reset() {
    this.pins = Array.from({ length: this.npins }, () => ({ mode: 0, v: 0, pwm: null, used: false }));
    this.servos = {};                 // 핀 → SimServo
    this.matrices = [];               // LedControl 등 8x8 표시
    this.mouth = null;                // Otto putMouth 번호
    this.i2c = { addr: -1, tx: [], rx: [] };
    this.toneOn = false; this.toneFreq = 0; this.trigPulsed = false;
    this.warned = new Set();
    this.Serial = new SimSerial(this, 'Serial', false);
    this.softs = [];
    this.eeprom = new Uint8Array(1024).fill(255);
    this.outCount = 0; this.outWindow = 0; this.outDropped = 0;
  }
  // 검사 → 오류가 있으면 SimError(errors 목록)를 던지고, 없으면 실행 준비. 반환: { r, warnings:[{line,msg}] }
  compile(src) {
    let c;
    try { c = check(src, { libs: this.libs, robotName: this.h.robotName, board: this.board }); }
    catch (e) { if (e instanceof SimError) throw e; throw new SimError('코드를 해석하지 못했습니다: ' + e.message); }
    if (c.errors.length) {
      const f = c.errors[0];
      throw new SimError(f.msg + (c.errors.length > 1 ? ` (오류 ${c.errors.length}개)` : ''), f.line, c.errors);
    }
    const r = c.r;
    this.warnings = c.warnings.map(w => (w.line ? `${w.line}번째 줄: ` : '') + w.msg);
    this.lineOffset = 5 + r.hoistedLines;   // 생성 코드 줄 - 원래 줄(대략)
    this.fn = new AsyncFunction('__api', wrapJs(r.js, apiNamesFor(this.libs)));
    this.js = r.js;
    return { r, warnings: c.warnings };
  }
  start() {
    if (!this.fn) throw new SimError('먼저 코드를 불러오세요.');
    this.stop();
    this.reset();
    for (const w of this.warnings || []) this.h.onWarn(w);
    this.running = true;
    this.t0 = performance.now(); this.lastYield = this.t0;
    const runId = this.runId = (this.runId || 0) + 1;
    this.done = this._run(runId);
    return this.done;
  }
  stop() {
    this.running = false;
    clearTimeout(this.toneT);
    for (const s of [this.Serial, ...this.softs]) clearTimeout(s.flushT);
  }
  async _run(runId) {
    try {
      const { setup, loop } = await this.fn(this._api());
      if (setup) await setup();
      while (this.running && this.runId === runId) { await loop(); await this._tick(); }
    } catch (e) {
      if (e === STOP || !this.running || this.runId !== runId) return;
      this.running = false;
      this.h.onError(this._explain(e));
    }
  }
  _explain(e) {
    let msg = e && e.message ? e.message : String(e);
    const m = /<anonymous>:(\d+):\d+/.exec((e && e.stack) || '');
    const line = m ? parseInt(m[1], 10) - this.lineOffset : null;
    if (e instanceof ReferenceError) {
      const n = (/^(\S+) is not defined/.exec(msg) || [])[1];
      if (n) msg = `"${n}"를 찾을 수 없습니다. 선언하지 않은 변수이거나 시뮬레이터가 지원하지 않는 함수입니다.`;
      else if (/before initialization/.test(msg)) msg = `변수를 선언하기 전에 썼습니다: ${msg}`;
    } else if (e instanceof TypeError && /is not a function/.test(msg)) {
      msg = `함수가 아닌 것을 함수처럼 불렀거나, 시뮬레이터가 지원하지 않는 함수입니다: ${msg}`;
    } else if (e instanceof RangeError && /call stack/.test(msg)) {
      msg = '함수가 자기 자신을 끝없이 부르고 있습니다(재귀).';
    }
    return (line && line > 0 ? `(대략 ${line}번째 줄) ` : '') + msg;
  }
  async _tick() {
    if (!this.running) throw STOP;
    const now = performance.now();
    if (now - this.lastYield > 12) {
      await new Promise(r => setTimeout(r, 0));
      this.lastYield = performance.now();
      if (!this.running) throw STOP;
    }
  }
  _warnOnce(key, msg) { if (this.warned.has(key)) return; this.warned.add(key); this.h.onWarn(msg); }
  _emit(line, port) {
    const now = performance.now();
    if (now - this.outWindow > 1000) {
      if (this.outDropped) this.h.onWarn(`출력이 너무 많아 ${this.outDropped}줄을 생략했습니다. 출력 사이에 delay()나 millis() 간격을 두세요.`);
      this.outWindow = now; this.outCount = 0; this.outDropped = 0;
    }
    if (++this.outCount > 100) { this.outDropped++; return; }
    this.h.onSerial(line, port.name, port.isSoft);
  }
  _onBegin(port) {
    const B = this.h.baud || { serial: 57600, soft: 9600, serialWhy: 'SMARS 웹 콘솔(USB 시리얼)은 57600 baud입니다.' };
    if (!port.isSoft && B.serial && port.baud !== B.serial)
      this._warnOnce('baud', `Serial.begin(${port.baud}): ${B.serialWhy || `이 로봇의 웹 콘솔은 ${B.serial} baud입니다.`} 실제 로봇에서는 글자가 깨집니다. 시뮬레이터는 그대로 보여 줍니다.`);
    if (port.isSoft && B.soft && port.baud !== B.soft)
      this._warnOnce('btbaud', `${port.name}.begin(${port.baud}): 이 로봇의 블루투스 모듈은 ${B.soft} baud입니다.`);
  }
  // 시간이 걸리는 라이브러리 동작용: 멈춤(STOP)을 지키며 기다린다
  async _sleep(ms) {
    if (!this.running) throw STOP;
    await new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));
    this.lastYield = performance.now();
    if (!this.running) throw STOP;
  }
  servoAngle(p) { const s = this.servos[p]; return s && s.pin === p ? s.angle() : null; }
  pinName(p) { return this.board === 'esp32' ? `GPIO${p}` : pinName(p); }
  // 콘솔에서 보낸 글자 → 코드의 시리얼(블루투스 객체가 있으면 그쪽, 없으면 Serial)
  feed(text) {
    const soft = this.softs.find(s => s.baud);
    const port = soft || this.Serial;
    if (!port.baud) this._warnOnce('feednobegin', '코드가 Serial.begin(...)을 하지 않아 보낸 글자를 받을 수 없습니다.');
    port.rx += text;
    if (port.rx.length > 256) port.rx = port.rx.slice(-256);
  }
  out(p) { const s = this.pins[p]; if (!s || s.mode !== 1) return 0; return s.pwm != null ? s.pwm : s.v * 255; }
  level(p) { const s = this.pins[p]; return s && s.mode === 1 ? s.v : 0; }

  _pin(p, fn) {
    p = trunc(p);
    if (!(p >= 0 && p < this.npins)) {
      const B = { uno: '아두이노 우노에 없습니다(D0~D13, A0~A5)', nano: '아두이노 나노에 없습니다(D0~D13, A0~A7)', esp32: 'ESP32에 없습니다(GPIO0~39)' }[this.board];
      this._warnOnce('badpin' + p, `${fn}: ${p}번 핀은 ${B}.`); return -1;
    }
    return p;
  }
  _api() {
    const sim = this, h = this.h;
    const P = () => (h.pins ? h.pins() : {});
    const api = {
      ...CONSTS,
      Serial: sim.Serial,
      __softSerial(rx, tx) { const s = new SimSerial(sim, `BT(${pinName(trunc(rx))},${pinName(trunc(tx))})`, true); sim.softs.push(s); return s; },
      pinMode(p, m) {
        p = sim._pin(p, 'pinMode'); if (p < 0) return;
        if (p <= 1) sim._warnOnce('usbpin', `${pinName(p)}은 USB 시리얼(업로드·시리얼 모니터) 핀이라 다른 용도로 쓰지 않습니다.`);
        sim.pins[p].mode = m === 1 ? 1 : m === 2 ? 2 : 0; sim.pins[p].used = true; h.onPins();
      },
      digitalWrite(p, v) {
        p = sim._pin(p, 'digitalWrite'); if (p < 0) return;
        const s = sim.pins[p];
        if (s.mode !== 1) sim._warnOnce('nomode' + p, `pinMode(${pinName(p)}, OUTPUT) 없이 digitalWrite(${pinName(p)}, …)를 썼습니다. 실제 보드에서는 출력이 나가지 않아 부품이 움직이지 않습니다. setup()에 pinMode를 넣으세요.`);
        s.v = v ? 1 : 0; s.pwm = null; s.used = true;
        if (p === P().trig && s.v) sim.trigPulsed = true;
        h.onPins();
      },
      digitalRead(p) {
        p = sim._pin(p, 'digitalRead'); if (p < 0) return 0;
        const dg = h.digital ? h.digital(p) : null;   // 로봇별 디지털 센서(터치 등)
        if (dg != null) return dg ? 1 : 0;
        const r = h.readLine ? h.readLine(p) : null;
        if (r != null) return r;
        const s = sim.pins[p];
        return s.mode === 1 ? s.v : s.mode === 2 ? 1 : 0;
      },
      analogWrite(p, v) {
        p = sim._pin(p, 'analogWrite'); if (p < 0) return;
        v = Math.max(0, Math.min(255, trunc(v) || 0));
        const s = sim.pins[p]; s.mode = 1; s.used = true;
        if (PWM_PINS.includes(p)) { s.pwm = v; s.v = v > 0 ? 1 : 0; }
        else {
          sim._warnOnce('nopwm' + p, `analogWrite(${pinName(p)}): ${pinName(p)}은 PWM 핀이 아니라 128 이상이면 켜짐, 미만이면 꺼짐으로만 동작합니다(PWM 핀: D3 D5 D6 D9 D10 D11).`);
          s.pwm = null; s.v = v >= 128 ? 1 : 0;
        }
        h.onPins();
      },
      analogRead(p) {
        p = trunc(p); if (p >= 0 && p <= 7 && sim.board !== 'esp32') p += 14;
        const a = h.analog ? h.analog(p) : null;      // 로봇별 아날로그 센서(소리 등)
        if (a != null) return Math.max(0, Math.min(sim.board === 'esp32' ? 4095 : 1023, Math.round(a)));
        if (h.digital) { const d = h.digital(p); if (d != null) return d ? 1000 : 20; }
        const r = h.readLine ? h.readLine(p) : null;
        if (r != null) return r ? 900 + Math.floor(Math.random() * 40) : 60 + Math.floor(Math.random() * 40);
        return 0;
      },
      analogReference() {},
      delay: async ms => {
        if (!sim.running) throw STOP;
        await new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));
        sim.lastYield = performance.now();
        if (!sim.running) throw STOP;
      },
      delayMicroseconds() {},
      millis: () => Math.floor(performance.now() - sim.t0),
      micros: () => Math.floor((performance.now() - sim.t0) * 1000),
      pulseIn(p, state, timeout = 1000000) {
        p = sim._pin(p, 'pulseIn'); if (p < 0) return 0;
        const pins = P();
        if (p !== pins.echo) { sim._warnOnce('pulsepin' + p, `pulseIn(${pinName(p)}): ${pinName(p)}에는 초음파 Echo가 연결되어 있지 않습니다(Echo = ${pinName(pins.echo)}).`); return 0; }
        if (!sim.trigPulsed) { sim._warnOnce('notrig', `pulseIn 전에 Trig(${pinName(pins.trig)})를 HIGH로 올렸다 내리지 않아 초음파가 측정을 시작하지 않습니다.`); return 0; }
        sim.trigPulsed = false;
        const cm = h.measure ? h.measure(p) : -1;
        if (cm == null || cm < 0) return 0;
        const us = Math.round(cm * 58);
        return us > timeout ? 0 : us;
      },
      tone(p, f, dur) {
        p = sim._pin(p, 'tone'); if (p < 0) return;
        const tw = h.toneWarn === undefined ? 'tone()은 실제 SMARS 로봇에서 오른쪽 모터(D11 PWM)를 멈추게 합니다(타이머 충돌). 능동 부저는 digitalWrite(부저 핀, HIGH/LOW)로 켜고 끄세요.' : h.toneWarn;
        if (tw) sim._warnOnce('tone', tw);
        if (p !== P().buz) { sim._warnOnce('tonepin' + p, `tone(${pinName(p)}): ${pinName(p)}에는 부저가 없습니다(부저 = ${pinName(P().buz)}).`); return; }
        sim.toneOn = true; sim.toneFreq = Number(f) || 0; clearTimeout(sim.toneT);
        if (dur) sim.toneT = setTimeout(() => { sim.toneOn = false; h.onPins(); }, Number(dur));
        h.onPins();
      },
      noTone() { sim.toneOn = false; clearTimeout(sim.toneT); h.onPins(); },
      random(a, b) { if (b === undefined) { b = a; a = 0; } a = trunc(a); b = trunc(b); return b <= a ? a : a + Math.floor(Math.random() * (b - a)); },
      randomSeed() {},
      map: (x, a, b, c, d) => trunc((x - a) * (d - c) / (b - a) + c),
      constrain: (x, a, b) => Math.min(Math.max(x, a), b),
      NAN: NaN, INFINITY: Infinity, isnan: Number.isNaN, isinf: v => !Number.isFinite(v) && !Number.isNaN(v),
      abs: Math.abs, min: Math.min, max: Math.max, sq: x => x * x, sqrt: Math.sqrt, pow: Math.pow,
      sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2: Math.atan2, floor: Math.floor, ceil: Math.ceil, round: Math.round, fabs: Math.abs, log: Math.log, exp: Math.exp,
      bitRead: (x, n) => (x >> n) & 1, bitSet: (x, n) => x | (1 << n), bitClear: (x, n) => x & ~(1 << n),
      bitWrite: (x, n, b) => b ? x | (1 << n) : x & ~(1 << n), bit: n => 1 << n, lowByte: x => x & 255, highByte: x => (x >> 8) & 255,
      isDigit: c => c >= 48 && c <= 57, isdigit: c => c >= 48 && c <= 57,
      isAlpha: c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122), isalpha: c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
      isAlphaNumeric: c => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122),
      isSpace: c => c === 32 || (c >= 9 && c <= 13), isspace: c => c === 32 || (c >= 9 && c <= 13), isWhitespace: c => c === 32 || c === 9,
      isUpperCase: c => c >= 65 && c <= 90, isLowerCase: c => c >= 97 && c <= 122,
      toupper: c => (c >= 97 && c <= 122) ? c - 32 : c, tolower: c => (c >= 65 && c <= 90) ? c + 32 : c,
      toUpperCase: c => (c >= 97 && c <= 122) ? c - 32 : c, toLowerCase: c => (c >= 65 && c <= 90) ? c + 32 : c,
      attachInterrupt() { sim._warnOnce('irq', 'attachInterrupt(인터럽트)는 시뮬레이터에서 동작하지 않습니다.'); },
      detachInterrupt() {}, interrupts() {}, noInterrupts() {}, digitalPinToInterrupt: p => p,
      EEPROM: {
        read: a => sim.eeprom[trunc(a) & 1023], write: (a, v) => { sim.eeprom[trunc(a) & 1023] = v; },
        update: (a, v) => { sim.eeprom[trunc(a) & 1023] = v; }, length: () => 1024,
        get: (a, v) => v, put: () => {},
      },
      __tick: () => sim._tick(),
      __new: (cls, args) => makeLib(sim, cls, args),
      __newArr: (cls, n) => Array.from({ length: Math.max(0, trunc(n) || 0) }, () => makeLib(sim, cls, [])),
      ...(sim.board === 'nano' ? { A6: 20, A7: 21 } : {}),
      ...(sim.libs.includes('Wire') ? { Wire: new SimWire(sim) } : {}),
      ...(sim.libs.includes('Otto') ? OTTO_CONSTS : {}),
      __chr: c => typeof c === 'number' ? (c === 0 ? '' : String.fromCharCode(c & 0xffff)) : String(c),
      __i: v => typeof v === 'number' ? Math.trunc(v) : (typeof v === 'boolean' ? +v : trunc(v)),
      __w16: v => ((Math.trunc(Number(v)) | 0) << 16) >> 16,
      __arr(sizes, dflt) {
        const make = k => Array.from({ length: Math.max(0, trunc(sizes[k]) || 0) }, () => k + 1 < sizes.length ? make(k + 1) : dflt);
        return make(0);
      },
      __sizeof: x => Array.isArray(x) ? x.length * 2 : typeof x === 'string' ? x.length + 1 : 2,
      __sidx: s => typeof s === 'string' ? Array.from(s, ch => ch.charCodeAt(0)) : s,
    };
    return api;
  }
}

// ─── 3. 부품 라이브러리 흉내 ───────────────────────────────────────────────
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// Servo / ServoTimer2: 핀마다 펄스 폭(µs)을 기억하고, 바깥(트윈)은 sim.servoAngle(핀)으로 읽는다
class SimServo {
  constructor(sim, kind) { this.sim = sim; this.kind = kind; this.pin = -1; this.min = 544; this.max = 2400; this.us = 1500; }
  attach(pin, min, max) {
    const p = this.sim._pin(pin, 'attach'); if (p < 0) return 0;
    if (this.kind === 't2') { this.min = 750; this.max = 2250; }
    if (min !== undefined) this.min = Number(min);
    if (max !== undefined) this.max = Number(max);
    if (this.pin >= 0 && this.sim.servos[this.pin] === this) delete this.sim.servos[this.pin];
    this.pin = p; this.sim.servos[p] = this;
    const s = this.sim.pins[p]; s.used = true; s.mode = 1;
    this.sim.h.onPins(); return 1;
  }
  write(v) {
    v = Number(v) || 0;
    if (this.kind === 't2' || v >= 544) return this.writeMicroseconds(v);   // ServoTimer2.write = µs, Servo.write(544 이상) = µs
    this.us = this.min + clamp(v, 0, 180) * (this.max - this.min) / 180;
    this._changed();
  }
  writeMicroseconds(us) { this.us = clamp(Number(us) || 0, this.min, this.max); this._changed(); }
  _changed() {
    if (this.pin < 0) this.sim._warnOnce('servonoattach', 'Servo.attach(핀) 없이 write()를 썼습니다. 실제 보드에서는 서보가 움직이지 않습니다.');
    this.sim.h.onPins();
  }
  read() { return this.kind === 't2' ? Math.round(this.us) : Math.round(this.angle()); }
  readMicroseconds() { return Math.round(this.us); }
  angle() { return (this.us - this.min) * 180 / (this.max - this.min); }
  attached() { return this.pin >= 0 && this.sim.servos[this.pin] === this; }
  detach() { if (this.attached()) delete this.sim.servos[this.pin]; this.pin = -1; this.sim.h.onPins(); }
}

// LedControl(MAX7219 8x8): rows[장치][행], 비트7 = 왼쪽 칸
class SimLedControl {
  constructor(sim, args) {
    this.sim = sim; this.n = clamp(trunc(args[3] ?? 1) || 1, 1, 8);
    this.rows = Array.from({ length: this.n }, () => [0, 0, 0, 0, 0, 0, 0, 0]);
    this.off = Array(this.n).fill(true);
    sim.matrices.push(this);
  }
  getDeviceCount() { return this.n; }
  shutdown(a, b) { if (this.rows[a]) { this.off[a] = !!b; this.sim.h.onPins(); } }
  setIntensity() {}
  setScanLimit() {}
  clearDisplay(a) { if (this.rows[a]) { this.rows[a].fill(0); this.sim.h.onPins(); } }
  setLed(a, row, col, on) {
    const r = this.rows[a]; if (!r || row < 0 || row > 7 || col < 0 || col > 7) return;
    const bit = 0x80 >> col; r[row] = on ? (r[row] | bit) : (r[row] & ~bit); this.sim.h.onPins();
  }
  setRow(a, row, v) { const r = this.rows[a]; if (r && row >= 0 && row < 8) { r[row] = v & 255; this.sim.h.onPins(); } }
  setColumn(a, col, v) { for (let row = 0; row < 8; row++) this.setLed(a, row, col, (v >> (7 - row)) & 1); }
  setDigit() {}
  setChar() {}
  view(a = 0) {
    if (!this.rows[a]) return null;
    if (this.off[a]) this.sim._warnOnce('mtxoff', 'LED 매트릭스가 꺼져 있습니다(MAX7219는 켤 때 절전 상태). setup()에 lc.shutdown(0, false)를 넣으세요.');
    return this.off[a] ? [0, 0, 0, 0, 0, 0, 0, 0] : this.rows[a].slice();
  }
}

// Wire(I2C) + 장치 흉내. 장치: { read(reg), write(reg, v) }
class SimWire {
  constructor(sim) { this.sim = sim; this.addr = -1; this.tx = []; this.rx = []; this.begun = false; }
  dev(a) { const d = this.sim.h.i2c; return d ? d[a] || null : null; }
  begin() { this.begun = true; }
  setClock() {}
  setWireTimeout() {}
  beginTransmission(a) {
    if (!this.begun) this.sim._warnOnce('wirebegin', 'Wire.begin()을 부르기 전에 I2C를 썼습니다. setup()에 Wire.begin()을 넣으세요.');
    this.addr = trunc(a); this.tx = [];
  }
  write(v) {
    if (typeof v === 'string') { for (const ch of v) this.tx.push(ch.charCodeAt(0) & 255); return v.length; }
    this.tx.push(trunc(v) & 255); return 1;
  }
  endTransmission() {
    const d = this.dev(this.addr);
    if (!d) { this.sim._warnOnce('i2cnack' + this.addr, `I2C 주소 0x${this.addr.toString(16)}에 장치가 없습니다(응답 없음).`); return 2; }
    if (this.tx.length) {
      let reg = this.tx[0]; d.ptr = reg;
      for (let k = 1; k < this.tx.length; k++) d.write(reg++, this.tx[k]);
    }
    this.tx = []; return 0;
  }
  requestFrom(a, n) {
    const d = this.dev(trunc(a)); n = trunc(n);
    if (!d) { this.rx = []; return 0; }
    if (d.beginRead) d.beginRead();     // 한 번의 요청 = 한 번의 측정(어느 레지스터부터 읽든)
    this.rx = Array.from({ length: n }, () => d.read(d.ptr++ & 255) & 255);
    return n;
  }
  available() { return this.rx.length; }
  read() { return this.rx.length ? this.rx.shift() : -1; }
}
// MPU6050(주소 0x68): 가속도·자이로 레지스터. imu() → {ax,ay,az(g), gx,gy,gz(°/s)}
class MPU6050Device {
  constructor(sim, imu) { this.sim = sim; this.imu = imu; this.reg = new Uint8Array(256); this.reg[0x6B] = 0x40; this.reg[0x75] = 0x68; this.ptr = 0; this.snap = null; }
  write(r, v) { this.reg[r] = v; }
  beginRead() { this.snap = null; }
  read(r) {
    if (r >= 0x3B && r <= 0x48) {
      if (!this.snap) this.snap = this._sample();
      if (this.reg[0x6B] & 0x40) { this.sim._warnOnce('mpusleep', 'MPU6050이 잠자기 상태라 0만 읽힙니다. Wire로 0x6B 레지스터에 0을 써서 깨우세요.'); return 0; }
      return this.snap[r - 0x3B];
    }
    return this.reg[r];
  }
  _sample() {
    const m = this.imu() || {};
    const aLsb = [16384, 8192, 4096, 2048][(this.reg[0x1C] >> 3) & 3];
    const gLsb = [131, 65.5, 32.8, 16.4][(this.reg[0x1B] >> 3) & 3];
    const noise = s => (Math.random() - 0.5) * s;
    const w = v => { const i = clamp(Math.round(v), -32768, 32767) & 0xffff; return [i >> 8, i & 255]; };
    const temp = (36.53 - 25) * 340;   // 약 25℃
    return [
      ...w(((m.ax || 0) + noise(0.004)) * aLsb), ...w(((m.ay || 0) + noise(0.004)) * aLsb), ...w(((m.az ?? 1) + noise(0.004)) * aLsb),
      ...w(temp),
      ...w(((m.gx || 0) + noise(0.2)) * gLsb), ...w(((m.gy || 0) + noise(0.2)) * gLsb), ...w(((m.gz || 0) + noise(0.2)) * gLsb),
    ];
  }
}

// Otto 라이브러리(OttoDIYLib Otto.h): Otto.cpp의 진동자 값을 그대로 쓴다
const OTTO_CONSTS = {
  FORWARD: 1, BACKWARD: -1, LEFT: 1, RIGHT: -1, SMALL: 5, MEDIUM: 15, BIG: 30,
  S_connection: 0, S_disconnection: 1, S_buttonPushed: 2, S_mode1: 3, S_mode2: 4, S_mode3: 5, S_surprise: 6, S_OhOoh: 7,
  S_OhOoh2: 8, S_cuddly: 9, S_sleeping: 10, S_happy: 11, S_superHappy: 12, S_happy_short: 13, S_sad: 14, S_confused: 15,
  S_fart1: 16, S_fart2: 17, S_fart3: 18,
  OttoHappy: 0, OttoSuperHappy: 1, OttoSad: 2, OttoSleeping: 3, OttoFart: 4, OttoConfused: 5, OttoLove: 6, OttoAngry: 7,
  OttoFretful: 8, OttoMagic: 9, OttoWave: 10, OttoVictory: 11, OttoFail: 12,
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, smile: 10, happyOpen: 11,
  happyClosed: 12, heart: 13, bigSurprise: 14, smallSurprise: 15, tongueOut: 16, vamp1: 17, vamp2: 18, lineMouth: 19,
  confused: 20, diagonal: 21, sad: 22, sadOpen: 23, sadClosed: 24, okMouth: 25, xMouth: 26, interrogation: 27,
  thunder: 28, culito: 29, angry: 30,
};
const D2R = d => d * Math.PI / 180;
class SimOtto {
  constructor(sim) { this.sim = sim; this.pins = [-1, -1, -1, -1]; this.trim = [0, 0, 0, 0]; this.servo = []; this.pos = [90, 90, 90, 90]; this.buz = -1; this.rest = false; }
  init(YL, YR, RL, RR, load = true, ...rest) {
    this.pins = [YL, YR, RL, RR].map(trunc);
    this.buz = rest.length === 1 ? trunc(rest[0]) : rest.length >= 2 ? trunc(rest[1]) : -1;
    this.servo = this.pins.map(() => new SimServo(this.sim, 'servo'));
    this.attachServos();
    this._write([90, 90, 90, 90]);
  }
  attachServos() { this.servo.forEach((s, i) => s.attach(this.pins[i])); }
  detachServos() { this.servo.forEach(s => s.detach()); }
  setTrims(a = 0, b = 0, c = 0, d = 0) { this.trim = [a, b, c, d].map(Number); }
  saveTrimsOnEEPROM() {}
  enableServoLimit() {} disableServoLimit() {}
  setRestState(b) { this.rest = !!b; }
  getRestState() { return this.rest; }
  _write(p) {
    if (!this.servo.length) { this.sim._warnOnce('ottoinit', 'Otto.init(…)을 먼저 불러야 서보가 움직입니다.'); return; }
    this.pos = p.slice(); this.servo.forEach((s, i) => s.write(p[i] + this.trim[i]));
  }
  async _moveServos(time, target) {
    this.rest = false;
    const from = this.pos.slice(), T = Number(time) || 0;
    if (T > 10) {
      const t0 = performance.now();
      for (;;) {
        const k = Math.min(1, (performance.now() - t0) / T);
        this._write(from.map((f, i) => f + (target[i] - f) * k));
        if (k >= 1) break;
        await this.sim._sleep(10);
      }
    } else { this._write(target); await this.sim._sleep(T); }
  }
  async _moveSingle(position, n) { const t = this.pos.slice(); t[n] = position; await this._moveServos(0, t); }
  async oscillateServos(A, O, T, ph, cycle = 1) {
    T = Math.max(50, Number(T) || 1000);
    const t0 = performance.now();
    for (;;) {
      const el = performance.now() - t0;
      const ang = i => 90 + O[i] + A[i] * Math.sin(2 * Math.PI * Math.min(el, T * cycle) / T + ph[i]);
      this._write([0, 1, 2, 3].map(ang));
      if (el >= T * cycle) break;
      await this.sim._sleep(10);
    }
  }
  async _execute(A, O, T, ph, steps = 1) {
    this.rest = false;
    const cycles = Math.floor(steps);
    for (let i = 0; i < cycles; i++) await this.oscillateServos(A, O, T, ph);
    if (steps - cycles > 0.01) await this.oscillateServos(A, O, T, ph, steps - cycles);
  }
  async home() { if (!this.rest) { await this._moveServos(500, [90, 90, 90, 90]); this.rest = true; } }
  async walk(steps = 4, T = 1000, dir = 1) {
    await this._execute([30, 30, 20, 20], [0, 0, 4, -4], T, [0, 0, D2R(dir * -90), D2R(dir * -90)], steps);
  }
  async turn(steps = 4, T = 2000, dir = 1) {
    const A = dir === 1 ? [30, 10, 20, 20] : [10, 30, 20, 20];
    await this._execute(A, [0, 0, 4, -4], T, [0, 0, D2R(-90), D2R(-90)], steps);
  }
  async bend(steps = 1, T = 1400, dir = 1) {
    let b1 = [90, 90, 62, 35], b2 = [90, 90, 62, 105];
    if (dir === -1) { b1 = [90, 90, 180 - 35, 180 - 62]; b2 = [90, 90, 180 - 105, 180 - 62]; }
    for (let i = 0; i < steps; i++) { await this._moveServos(400, b1); await this._moveServos(400, b2); await this.sim._sleep(T * 0.8); await this._moveServos(500, [90, 90, 90, 90]); }
  }
  async shakeLeg(steps = 1, T = 2000, dir = -1) {
    let s1 = [90, 90, 58, 35], s2 = [90, 90, 58, 120], s3 = [90, 90, 58, 60];
    if (dir === 1) { s1 = [90, 90, 180 - 35, 180 - 58]; s2 = [90, 90, 180 - 120, 180 - 58]; s3 = [90, 90, 180 - 60, 180 - 58]; }
    const T2 = 1000, Tm = Math.max(T - T2, 400);
    for (let i = 0; i < steps; i++) {
      await this._moveServos(T2 / 2, s1);
      for (let j = 0; j < 2; j++) { await this._moveServos(Tm / 4, s2); await this._moveServos(Tm / 4, s3); }
      await this._moveServos(500, [90, 90, 90, 90]);
    }
    await this.sim._sleep(T);
  }
  async updown(steps = 1, T = 1000, h = 20) { await this._execute([0, 0, h, h], [0, 0, h, -h], T, [0, 0, D2R(-90), D2R(90)], steps); }
  async swing(steps = 1, T = 1000, h = 20) { await this._execute([0, 0, h, h], [0, 0, h / 2, -h / 2], T, [0, 0, 0, 0], steps); }
  async tiptoeSwing(steps = 1, T = 900, h = 20) { await this._execute([0, 0, h, h], [0, 0, h, -h], T, [0, 0, 0, 0], steps); }
  async jitter(steps = 1, T = 500, h = 20) { h = Math.min(25, h); await this._execute([h, h, 0, 0], [0, 0, 0, 0], T, [D2R(-90), D2R(90), 0, 0], steps); }
  async ascendingTurn(steps = 1, T = 900, h = 20) { h = Math.min(13, h); await this._execute([h, h, h, h], [0, 0, h + 4, -h + 4], T, [D2R(-90), D2R(90), D2R(-90), D2R(90)], steps); }
  async moonwalker(steps = 1, T = 900, h = 20, dir = 1) {
    const phi = -dir * 90;
    await this._execute([0, 0, h, h], [0, 0, h / 2 + 2, -h / 2 - 2], T, [0, 0, D2R(phi), D2R(-60 * dir + phi)], steps);
  }
  async crusaito(steps = 1, T = 900, h = 20, dir = 1) {
    await this._execute([25, 25, h, h], [0, 0, h / 2 + 4, -h / 2 - 4], T, [90, 90, D2R(0), D2R(-60 * dir)], steps);
  }
  async flapping(steps = 1, T = 1000, h = 20, dir = 1) {
    await this._execute([12, 12, h, h], [0, 0, h - 10, -h + 10], T, [0, D2R(180), D2R(-90 * dir), D2R(90 * dir)], steps);
  }
  async jump(steps = 1, T = 2000) { await this._moveServos(T, [90, 90, 150, 30]); await this._moveServos(T, [90, 90, 90, 90]); }
  // 소리(Otto 부저는 수동형: 주파수대로 울린다)
  async _tone(f, dur, silence = 1) {
    if (this.buz < 0) { this.sim._warnOnce('ottobuz', 'Otto.init(…)에 부저 핀을 넣지 않아 소리가 나지 않습니다.'); await this.sim._sleep(dur); return; }
    this.sim.toneOn = true; this.sim.toneFreq = Number(f) || 0; this.sim.toneHzPin = this.buz; this.sim.h.onPins();
    await this.sim._sleep(dur);
    this.sim.toneOn = false; this.sim.h.onPins();
    await this.sim._sleep(silence);
  }
  async bendTones(a, b, prop, dur, silence = 1) {
    prop = Number(prop) || 1.02;
    if (a < b) for (let f = a; f < b; f *= prop) await this._tone(f, dur, silence);
    else for (let f = a; f > b; f /= prop) await this._tone(f, dur, silence);
  }
  async sing(n) {
    const SONGS = {
      0: [[659, 50], [1319, 55], [1760, 60]], 1: [[659, 50], [1760, 55], [1319, 50]], 2: [[1319, 30], [1760, 30]],
      6: 'up', 7: 'up', 9: 'down', 10: 'down', 11: 'up', 12: 'up', 13: [[1319, 50], [1568, 50]], 14: 'down', 15: 'updown',
    };
    const s = SONGS[n] ?? [[880, 80], [988, 80]];
    if (s === 'up') await this.bendTones(880, 2349, 1.04, 8, 3);
    else if (s === 'down') await this.bendTones(1760, 880, 1.03, 10, 3);
    else if (s === 'updown') { await this.bendTones(1000, 1700, 1.03, 8, 2); await this.bendTones(1700, 1000, 1.03, 8, 2); }
    else for (const [f, d] of s) await this._tone(f, d, 30);
  }
  async playGesture(g) {
    const FACE = { 0: 11, 1: 11, 2: 22, 3: 19, 4: 16, 5: 20, 6: 13, 7: 30, 8: 20, 9: 28, 10: 10, 11: 11, 12: 26 };
    this.putMouth(FACE[g] ?? 10);
    await this.sing({ 0: 11, 1: 12, 2: 14, 3: 10, 4: 16, 5: 15, 6: 9, 7: 7, 8: 8, 9: 6, 10: 0, 11: 12, 12: 14 }[g] ?? 11);
    if (g === 2 || g === 12) await this.updown(1, 1000, 15);
    else if (g === 3) await this._moveServos(700, [90, 90, 120, 60]);
    else await this.swing(2, 800, 15);
    await this.home();
  }
  putMouth(m) { this.sim.mouth = trunc(m); this.sim.matrixText = null; this.sim.h.onPins(); }
  putAnimationMouth(m) { this.putMouth(m); }
  clearMouth() { this.sim.mouth = -1; this.sim.h.onPins(); }
  initMATRIX() {} matrixIntensity() {}
  setLed(x, y, v) { const m = this.sim.ottoMtx || (this.sim.ottoMtx = [0, 0, 0, 0, 0, 0, 0, 0]); if (y >= 0 && y < 8 && x >= 0 && x < 8) m[y] = v ? m[y] | (0x80 >> x) : m[y] & ~(0x80 >> x); this.sim.mouth = 'mtx'; this.sim.h.onPins(); }
  async writeText(s, speed = 80) { this.sim.matrixText = String(s); this.sim.h.onPins(); await this.sim._sleep(String(s).length * 6 * (Number(speed) || 80)); }
  getDistance() { return this.sim.h.measure ? Math.max(0, this.sim.h.measure()) : 0; }
  getNoise() { return this.sim.h.analog ? this.sim.h.analog(-1) || 0 : 0; }
}

function makeLib(sim, cls, args) {
  switch (cls) {
    case 'Servo': return new SimServo(sim, 'servo');
    case 'ServoTimer2': return new SimServo(sim, 't2');
    case 'LedControl': return new SimLedControl(sim, args || []);
    case 'Otto': return new SimOtto(sim);
    default: throw new Error(`${cls}는 시뮬레이터에 없는 라이브러리입니다.`);
  }
}

g.ArduinoSim = { transpile, check, Sim, SimError, pinName, MPU6050Device };
})(typeof window !== 'undefined' ? window : globalThis);
