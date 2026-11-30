// 시뮬레이션 "내 코드"(twin/web/arduino_sim.js) 회귀 시험: node tools/test_arduino_sim.js
const fs = require('fs'), path = require('path');
const root = process.argv[2] || path.join(__dirname, '..');
require(path.join(root, 'twin/web/arduino_sim.js'));
const { Sim, transpile } = globalThis.ArduinoSim;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PINS = { buz: 4, trig: 7, echo: 8, ldir: 12, lbrk: 9, lpwm: 10, rdir: 13, rbrk: -1, rpwm: 11, line: 16 };

function make(opts = {}) {
  const out = [], warns = [], errs = [];
  let lineRaw = opts.line ?? 0, dist = opts.dist ?? 40;
  const sim = new Sim({
    onSerial: (l, n) => out.push(`${n}: ${l}`), onWarn: w => warns.push(w), onError: e => errs.push(e), onPins() {},
    pins: () => PINS, measure: () => dist, readLine: p => p === PINS.line ? lineRaw : null,
  });
  const motor = () => {
    const pct = (d, p) => Math.round(sim.out(p) * 100 / 255) * (sim.level(d) ? 1 : -1);
    return { l: pct(12, 10), r: pct(13, 11), buz: sim.level(4) || (sim.toneOn ? 1 : 0) };
  };
  return { sim, out, warns, errs, motor, setDist: v => dist = v, setLine: v => lineRaw = v };
}
let fail = 0;
const ok = (c, msg) => { console.log((c ? '  PASS ' : '  FAIL ') + msg); if (!c) fail++; };

async function runEx(name, fn, opts) {
  console.log(`== ${name}`);
  const src = fs.readFileSync(path.join(root, `examples/${name}/${name}.ino`), 'utf8');
  const t = make(opts);
  try { t.sim.compile(src); } catch (e) { console.log(transpile.toString ? '' : ''); ok(false, 'compile: ' + e.message); return; }
  t.sim.start();
  try { await fn(t); } finally { t.sim.stop(); }
  if (t.errs.length) ok(false, 'runtime: ' + t.errs.join(' | '));
  if (t.warns.length) console.log('  warn:', t.warns.join(' / '));
  console.log('  out:', t.out.slice(0, 8).join(' | '));
}

(async () => {
  await runEx('m1_blink', async t => {
    await sleep(1150);
    ok(t.out.slice(0, 3).join() === 'Serial: ON,Serial: OFF,Serial: ON', 'ON/OFF 번갈아 출력');
  });
  await runEx('m2_motor', async t => {
    await sleep(50);
    t.sim.feed('F\n'); await sleep(50);
    let m = t.motor(); ok(m.l === 80 && m.r === 80, `F → 좌우 80 (${m.l},${m.r})`);
    t.sim.feed('L50\n'); await sleep(50);
    m = t.motor(); ok(m.l === -50 && m.r === 50, `L50 → -50/50 (${m.l},${m.r})`);
    t.sim.feed('MOVE B 30\n'); await sleep(50);
    m = t.motor(); ok(m.l === -30 && m.r === -30, `콘솔 MOVE B 30 → -30 (${m.l},${m.r})`);
    t.sim.feed('S\n'); await sleep(50);
    m = t.motor(); ok(m.l === 0 && m.r === 0, 'S → 정지');
    ok(t.out.includes('Serial: cmd F'), '에코 cmd F (글자로 출력)');
  });
  await runEx('m3_buzzer', async t => {
    await sleep(30);
    t.sim.feed('1'); await sleep(60);
    ok(t.motor().buz === 1, '1 → 부저 켜짐');
    await sleep(250);
    ok(t.motor().buz === 0, '200ms 뒤 꺼짐');
    t.sim.feed('3'); await sleep(60); ok(t.motor().buz === 1, 'SOS 시작');
  });
  await runEx('m4_ultra', async t => {
    await sleep(250);
    ok(t.out.some(l => l === 'Serial: 거리 40 cm'), '거리 40 cm');
    ok(t.motor().buz === 0, '40cm 부저 꺼짐');
    t.setDist(15); await sleep(250);
    ok(t.motor().buz === 1, '15cm 부저 켜짐');
    t.setDist(-1); await sleep(250);
    ok(t.out.includes('Serial: 감지 없음'), '감지 없음');
  }, { dist: 40 });
  await runEx('m5_line', async t => {
    await sleep(150);
    ok(t.out.includes('Serial: LINE 0 흰색'), 'LINE 0 흰색');
    t.setLine(1); await sleep(150);
    ok(t.out.includes('Serial: LINE 1 검정'), 'LINE 1 검정');
  });
  await runEx('m6_bt', async t => {
    await sleep(30);
    t.sim.feed('F\n'); await sleep(50);
    let m = t.motor(); ok(m.l === 80 && m.r === 80, `BT F → 80 (${m.l},${m.r})`);
    ok(t.out.some(l => l.endsWith('BT> F')), 'BT> F 출력');
    await sleep(1100);
    m = t.motor(); ok(m.l === 0 && m.r === 0, '1초 뒤 자동 정지');
    t.sim.feed('Z'); await sleep(30); ok(t.motor().buz === 1, 'Z 부저');
  });

  // AI가 자주 내는 모양: String 줄 단위 명령, static 지역 변수, switch, tone 경고, 오타
  const extra = {
    stringCmd: `
#define SPEED 70
const int L_DIR=12, L_PWM=10, R_DIR=13, R_PWM=11;
void setup()
{
  Serial.begin(57600);
  pinMode(L_DIR, OUTPUT); pinMode(L_PWM, OUTPUT); pinMode(R_DIR, OUTPUT); pinMode(R_PWM, OUTPUT);
}
void go(int l, int r) {
  digitalWrite(L_DIR, l >= 0 ? HIGH : LOW); analogWrite(L_PWM, map(abs(l), 0, 100, 0, 255));
  digitalWrite(R_DIR, r >= 0 ? HIGH : LOW); analogWrite(R_PWM, map(abs(r), 0, 100, 0, 255));
}
void loop() {
  static unsigned long last = 0;
  if (Serial.available()) {
    String line = Serial.readStringUntil('\\n');
    line.trim(); line.toUpperCase();
    if (line == "GO") go(SPEED, SPEED);
    else if (line.startsWith("TURN")) go(-SPEED, SPEED);
    else if (line.charAt(0) == 'X') go(0, 0);
    Serial.print("got: "); Serial.println(line);
  }
  if (millis() - last >= 500) { last = millis(); Serial.print("t="); Serial.println(millis() / 1000); }
}`,
    switchTone: `
int mode = 0;
void setup() { Serial.begin(9600); pinMode(4, OUTPUT); }
void loop() {
  if (Serial.available() > 0) {
    char c = Serial.read();
    switch (c) {
      case 'a': mode = 1; break;
      case 'b': mode = 2; break;
      default: break;
    }
  }
  if (mode == 1) { tone(4, 1000, 100); delay(200); }
  float v = 10 / 4;
  int half = 7 / 2;
  Serial.print(half); Serial.print(' '); Serial.println(v);
  delay(300);
}`,
    typo: `void setup() { Serial.begin(57600); }
void loop() {
  digitalWrite(LED_PIN, HIGH);
  delay(100);
}`,
    busy: `void setup(){ Serial.begin(57600); pinMode(4, OUTPUT); }
void loop(){ while (true) { digitalWrite(4, HIGH); } }`,
    syntax: `void setup() { Serial.begin(57600) }
void loop() {}`,
    cls: `class Robot { public: void go(); };
void setup(){} void loop(){}`,
  };
  for (const [name, src] of Object.entries(extra)) {
    console.log(`== ${name}`);
    const t = make();
    try { t.sim.compile(src); } catch (e) { console.log('  compile error:', e.message); continue; }
    t.sim.start();
    if (name === 'stringCmd') {
      await sleep(30); t.sim.feed('go\n'); await sleep(50);
      let m = t.motor(); ok(m.l === 70 && m.r === 70, `GO → 70 (${m.l},${m.r})`);
      t.sim.feed('  turn left \n'); await sleep(50); m = t.motor(); ok(m.l === -70 && m.r === 70, 'TURN');
      t.sim.feed('x\n'); await sleep(50); m = t.motor(); ok(m.l === 0, 'X 정지 (charAt)');
      await sleep(1100);
      ok(t.out.filter(l => l.startsWith('Serial: t=')).length === 2, `static last 유지(500ms마다) ${t.out.filter(l => l.startsWith('Serial: t=')).join(',')}`);
    } else if (name === 'switchTone') {
      await sleep(30); t.sim.feed('a'); await sleep(400);
      ok(t.warns.some(w => w.includes('tone()')), 'tone 경고');
      ok(t.warns.some(w => w.includes('57600')), 'baud 경고');
      ok(t.out.some(l => l.startsWith('Serial: 3 ')), `정수 나눗셈 3, float 2.00 (${t.out[0]})`);
    } else if (name === 'busy') {
      const t0 = Date.now(); let ticks = 0; const iv = setInterval(() => ticks++, 20);
      await sleep(300); clearInterval(iv);
      ok(ticks >= 8, `무한 루프에도 타이머가 돈다 (ticks=${ticks})`);
    } else {
      await sleep(200);
    }
    t.sim.stop();
    if (t.errs.length) console.log('  runtime error:', t.errs.join(' | '));
    if (t.warns.length) console.log('  warn:', t.warns.join(' / '));
    console.log('  out:', t.out.slice(0, 6).join(' | '));
  }
  // 검사기(실행 전 오류 찾기)
  console.log('== check');
  const { check } = globalThis.ArduinoSim;
  const has = (src, line, re, kind = 'errors') => {
    const c = check(src), hit = c[kind].find(e => (line == null || e.line === line) && re.test(e.msg));
    ok(!!hit, `${kind === 'errors' ? '오류' : '경고'} ${line ?? ''}줄 ${re} ← ${c[kind].map(e => `${e.line}:${e.msg}`).join(' | ') || '(없음)'}`);
  };
  const S = 'void setup() { pinMode(4, OUTPUT); }\n';
  has(S + 'void loop() {\n  digitalWrite(4, HIGH)\n  delay(100);\n}', 3, /세미콜론/);
  has('void setup() { Serial.begin(57600) }\nvoid loop() {}', 1, /세미콜론/);
  has(S + 'void loop() {\n  if (1) {\n    delay(1);\n}', 2, /'\{'가 닫히지/);
  has(S + 'void loop() {\n  delay(1));\n}', 3, /짝이 없는 '\)'|닫히지/);
  has(S + 'void loop() {\n  digitalwrite(4, HIGH);\n}', 3, /digitalWrite/);
  has(S + 'void loop() {\n  digitalWrite(4);\n}', 3, /digitalWrite\(\)에는 값이 2개/);
  has(S + 'int spd = 0;\nvoid go(int l, int r) {}\nvoid loop() {\n  go(spd);\n}', 5, /go\(\)에는 값이 2개/);
  has(S + 'int x = 0;\nvoid loop() {\n  if (x = 5) delay(1);\n}', 4, /'=='/, 'warnings');
  has(S + 'void loop() {\n  if (1);\n  delay(1);\n}', 3, /바로 뒤에 ';'/, 'warnings');
  has(S + 'void loop() {\n  int a = 1;\n  int a = 2;\n}', 2, /두 번 선언/);
  // 오탐 없음: 여러 줄 조건·배열 초기화·enum·한 줄 if·do-while
  const clean = `enum Mode { STOP, RUN };
int pins[] = {
  4,
  7
};
Mode mode = STOP;
void setup() { for (int i = 0; i < 2; i++) pinMode(pins[i], OUTPUT); }
void loop() {
  if (mode == RUN &&
      millis() > 10)
    digitalWrite(4, HIGH);
  else digitalWrite(4, LOW);
  int n = 0;
  do { n++; } while (n < 3);
  String s = "a"
    "b";
  Serial.println(s);
}`;
  const cc = check(clean);
  ok(!cc.errors.length, `오탐 없음 ← ${cc.errors.map(e => `${e.line}:${e.msg}`).join(' | ') || '오류 0'}`);
  for (const ex of fs.readdirSync(path.join(root, 'examples'))) {
    const c = check(fs.readFileSync(path.join(root, `examples/${ex}/${ex}.ino`), 'utf8'));
    ok(!c.errors.length, `예제 ${ex} 오류 0 ${c.errors.map(e => `${e.line}:${e.msg}`).join(' | ')}`);
  }
  // 컴파일 오류는 errors 목록과 줄 번호를 가진다
  try { new Sim({ pins: () => PINS }).compile(S + 'void loop() {\n  digitalWrite(4, HIGH)\n  delay(1);\n}'); ok(false, 'compile가 오류를 던져야 함'); }
  catch (e) { ok(e.errors && e.errors[0].line === 3, `SimError.errors[0].line = 3 (${e.message})`); }

  console.log(fail ? `\nFAIL ${fail}` : '\nALL PASS');
  process.exit(fail ? 1 : 0);
})();
