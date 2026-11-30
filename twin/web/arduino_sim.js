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

class SimError extends Error {}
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
      if (src[j] !== '"') throw new SimError(`${line}번째 줄: 큰따옴표(")가 닫히지 않았습니다.`);
      strs.push(src.slice(i, j + 1)); out += `__S${strs.length - 1}__`; i = j + 1; continue;
    }
    if (c === "'") {
      let j = i + 1, val;
      if (src[j] === '\\') {
        const e = src[j + 1];
        if (e === 'x') { const m = /^[0-9a-fA-F]{1,2}/.exec(src.slice(j + 2)); val = m ? parseInt(m[0], 16) : 0; j += 2 + (m ? m[0].length : 0); }
        else { val = e in ESC ? ESC[e] : e.charCodeAt(0); j += 2; }
      } else { val = src.codePointAt(j); j += val > 0xffff ? 2 : 1; }
      if (src[j] !== "'") throw new SimError(`${line}번째 줄: 작은따옴표(')에는 글자 하나만 넣습니다('A'). 여러 글자는 큰따옴표("ABC")를 쓰세요.`);
      out += `__C${val}__`; i = j + 1; continue;
    }
    out += c; i++;
  }
  return { code: out, strs };
}

function transpile(src) {
  const warnings = [];
  let { code, strs } = scan(String(src).replace(/\r\n?/g, '\n'));

  // 1-2. 전처리기(#include, #define, #if…)
  code = code.replace(/\\\n/g, ' ');
  code = code.split('\n').map(ln => {
    const t = ln.trim();
    if (!t.startsWith('#')) return ln;
    let m;
    if ((m = /^#\s*include\s*[<"_]?\s*([\w./]*)/.exec(t))) {
      const lib = m[1] || '';
      if (lib && !/^(Arduino|SoftwareSerial|EEPROM|avr\/\w+)(\.h)?$/.test(lib) && !/^__S\d+__$/.test(lib))
        warnings.push(`#include ${lib}: 시뮬레이터에 없는 라이브러리입니다. 이 라이브러리 함수를 쓰면 실행 중 오류가 납니다.`);
      return '';
    }
    if ((m = /^#\s*define\s+(\w+)\(([^)]*)\)\s*(.*)$/.exec(t))) return `const ${m[1]} = (${m[2]}) => (${m[3] || 0});`;
    if ((m = /^#\s*define\s+(\w+)\s*(.*)$/.exec(t))) return `const ${m[1]} = ${m[2].trim() === '' ? 1 : `(${m[2].trim()})`};`;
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
      prev = m[1];
    }
    const nl = '\n'.repeat((all.match(/\n/g) || []).length);
    return (parts.length ? `const ${parts.join(', ')};` : '') + (v ? ` let ${v} = 0;` : '') + nl;
  });
  for (const t of enumTypes) code = code.replace(new RegExp(`\\b${t}::(\\w+)`, 'g'), '$1');

  // 1-4. 지원하지 않는 문법
  const bad = /\b(struct|class|template|typedef|union|goto|operator|namespace)\b|::/.exec(code);
  if (bad) {
    const line = code.slice(0, bad.index).split('\n').length;
    throw new SimError(`${line}번째 줄: "${bad[0]}"는 시뮬레이터가 지원하지 않습니다. 구조체·클래스 없이 변수와 함수로 다시 써 달라고 AI에게 요청하세요.`);
  }
  const lib = /\b(Servo|LiquidCrystal\w*|Adafruit\w*|Wire|SPI|NewPing|IRremote\w*|DHT)\b/.exec(code);
  if (lib) {
    const line = code.slice(0, lib.index).split('\n').length;
    throw new SimError(`${line}번째 줄: ${lib[1]} 라이브러리는 시뮬레이터에 없습니다(SMARS 수업 로봇에 없는 부품이거나 외부 라이브러리). 외부 라이브러리 없이 써 달라고 요청하세요.`);
  }

  // 1-5. SoftwareSerial 객체
  code = code.replace(/\bSoftwareSerial\s+(\w+)\s*\(([^)]*)\)\s*;/g, (a, name, args) => `let ${name} = __softSerial(${args});`);
  code = code.replace(/\bSoftwareSerial\s+(\w+)\s*=\s*SoftwareSerial\s*\(([^)]*)\)\s*;/g, (a, name, args) => `let ${name} = __softSerial(${args});`);

  const BASE = `(?:${BASE_LIST.concat(enumTypes).join('|')})`;
  const TYPE = `${QUAL}(${BASE})(?:\\s+const)?(?:\\s+PROGMEM)?((?:\\s*[*&]+\\s*)|\\s+)`;
  const kinds = Object.create(null);   // 변수 이름 → 'int' | 'char' | 'string' | 'float' | 'bool' | 'ptr' | 'arr'
  const funcs = new Set();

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
      out += `async function ${name}(${params.join(', ')}) {` + '\n'.repeat((code.slice(at, re.lastIndex).match(/\n/g) || []).length);
      last = re.lastIndex;
    }
    code = out + code.slice(last);
  }

  // 1-7. 자잘한 문법: sizeof, 형변환, 숫자 접미사, F(), ->, NULL
  code = code.replace(new RegExp(`\\bsizeof\\s*\\(\\s*(\\w+)\\s*\\)\\s*\\/\\s*sizeof\\s*\\(\\s*(?:\\1\\s*\\[\\s*0\\s*\\]|${BASE}\\s*)\\s*\\)`, 'g'), '$1.length');
  code = code.replace(new RegExp(`\\bsizeof\\s*\\(\\s*(${BASE})\\s*\\)`, 'g'), (a, b) =>
    String(/long|float|double|32/.test(b) ? 4 : /char|byte|bool|8_t/.test(b) ? 1 : 2));
  code = code.replace(/\bsizeof\s*\(\s*(\w+)\s*\)/g, '__sizeof($1)');
  code = code.replace(/\b(?:static|reinterpret|const)_cast\s*<[^>]*>\s*\(/g, '(');
  code = code.replace(/\bF\s*\(\s*(__S\d+__)\s*\)/g, '$1');
  code = code.replace(/->/g, '.').replace(/\b(NULL|nullptr)\b/g, '0').replace(/\bPROGMEM\b/g, '');
  code = code.replace(/\b(0[xX][0-9a-fA-F]+|\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+|\d+(?:[eE][+-]?\d+)?)(?:[uU][lL]{0,2}|[lL]{1,2}[uU]?|[fF])\b/g, '$1');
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
      if (!/[/.]/.test(rhs) || /^\s*__i\(/.test(rhs)) continue;
      out += code.slice(last, m.index) + (m[2] === '/=' ? `${name} = __i(${name} / (${rhs}))` : `${name} = __i(${rhs})`);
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

  // 1-13. 기다리는 함수는 await
  const awaitNames = [...funcs, 'delay'];
  code = code.replace(new RegExp(`(?<![\\w.$])(?<!function\\s+)(${awaitNames.join('|')})\\s*\\(`, 'g'), 'await $1(');

  // 1-14. 문자열 되돌리기 ("a" "b" 이어 쓰기 포함)
  code = code.replace(/(__S\d+__)\s*(?=__S\d+__)/g, '$1 + ');
  code = code.replace(/__S(\d+)__/g, (a, k) => strs[+k]);

  if (!funcs.has('loop')) throw new SimError('loop() 함수가 없습니다. 아두이노 코드에는 setup()과 loop()가 있어야 합니다.');
  return { js: hoisted.join('\n') + (hoisted.length ? '\n' : '') + code, warnings, hoistedLines: hoisted.length ? hoisted.length : 0, kinds };
}

// ─── 2. 실행기 ─────────────────────────────────────────────────────────────
const CONSTS = {
  HIGH: 1, LOW: 0, INPUT: 0, OUTPUT: 1, INPUT_PULLUP: 2, LED_BUILTIN: 13,
  A0: 14, A1: 15, A2: 16, A3: 17, A4: 18, A5: 19,
  DEC: 10, HEX: 16, OCT: 8, BIN: 2, PI: Math.PI, HALF_PI: Math.PI / 2, TWO_PI: Math.PI * 2,
  DEG_TO_RAD: Math.PI / 180, RAD_TO_DEG: 180 / Math.PI, LSBFIRST: 0, MSBFIRST: 1, CHANGE: 1, FALLING: 2, RISING: 3,
};
const pinName = p => p >= 14 && p <= 19 ? `A${p - 14}` : `D${p}`;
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
class Sim {
  constructor(hooks) { this.h = hooks; this.running = false; this.fn = null; this.reset(); }
  reset() {
    this.pins = Array.from({ length: 20 }, () => ({ mode: 0, v: 0, pwm: null, used: false }));
    this.toneOn = false; this.trigPulsed = false;
    this.warned = new Set();
    this.Serial = new SimSerial(this, 'Serial', false);
    this.softs = [];
    this.eeprom = new Uint8Array(1024).fill(255);
    this.outCount = 0; this.outWindow = 0; this.outDropped = 0;
  }
  compile(src) {
    let r;
    try { r = transpile(src); }
    catch (e) { if (e instanceof SimError) throw e; throw new SimError('코드를 해석하지 못했습니다: ' + e.message); }
    this.warnings = r.warnings;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const names = Object.keys(this._api());
    const body = `"use strict";\nconst {${names.join(', ')}} = __api;\nreturn (async () => {\n${r.js}\n;return { setup: typeof setup === 'function' ? setup : null, loop: typeof loop === 'function' ? loop : null };\n})();`;
    this.lineOffset = 5 + r.hoistedLines;   // 생성 코드 줄 - 원래 줄(대략)
    try { this.fn = new AsyncFunction('__api', body); }
    catch (e) {
      throw new SimError(`코드를 실행할 수 있게 바꾸지 못했습니다(${e.message}). 괄호·세미콜론이 빠졌거나, 시뮬레이터가 지원하지 않는 문법(포인터 연산, 클래스, 외부 라이브러리 등)이 있습니다.`);
    }
    this.js = r.js;
    return r;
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
    if (!port.isSoft && port.baud !== 57600)
      this._warnOnce('baud', `Serial.begin(${port.baud}): SMARS 웹 콘솔(USB 시리얼)은 57600 baud입니다. 실제 로봇에서는 글자가 깨집니다. 시뮬레이터는 그대로 보여 줍니다.`);
    if (port.isSoft && port.baud !== 9600)
      this._warnOnce('btbaud', `${port.name}.begin(${port.baud}): 블루투스 모듈(HC-05/BLE)은 보통 9600 baud입니다.`);
  }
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
    if (!(p >= 0 && p < 20)) { this._warnOnce('badpin' + p, `${fn}: ${p}번 핀은 아두이노 우노에 없습니다(D0~D13, A0~A5).`); return -1; }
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
        p = trunc(p); if (p >= 0 && p <= 5) p += 14;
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
        sim._warnOnce('tone', 'tone()은 실제 SMARS 로봇에서 오른쪽 모터(D11 PWM)를 멈추게 합니다(타이머 충돌). 능동 부저는 digitalWrite(부저 핀, HIGH/LOW)로 켜고 끄세요.');
        if (p !== P().buz) { sim._warnOnce('tonepin' + p, `tone(${pinName(p)}): ${pinName(p)}에는 부저가 없습니다(부저 = ${pinName(P().buz)}).`); return; }
        sim.toneOn = true; clearTimeout(sim.toneT);
        if (dur) sim.toneT = setTimeout(() => { sim.toneOn = false; h.onPins(); }, Number(dur));
        h.onPins();
      },
      noTone() { sim.toneOn = false; clearTimeout(sim.toneT); h.onPins(); },
      random(a, b) { if (b === undefined) { b = a; a = 0; } a = trunc(a); b = trunc(b); return b <= a ? a : a + Math.floor(Math.random() * (b - a)); },
      randomSeed() {},
      map: (x, a, b, c, d) => trunc((x - a) * (d - c) / (b - a) + c),
      constrain: (x, a, b) => Math.min(Math.max(x, a), b),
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
      __chr: c => typeof c === 'number' ? (c === 0 ? '' : String.fromCharCode(c & 0xffff)) : String(c),
      __i: v => typeof v === 'number' ? Math.trunc(v) : (typeof v === 'boolean' ? +v : trunc(v)),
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

g.ArduinoSim = { transpile, Sim, SimError, pinName };
})(typeof window !== 'undefined' ? window : globalThis);
