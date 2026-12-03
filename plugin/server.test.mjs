// 인증 큐 플러그인 서버 시험 — 앱(1.40.0) 없이, 앱이 하듯 stdin 에 한 줄씩 써서 확인한다.
// 실행: node --test ~/.claude/skills/auth-queue/plugin/server.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));

function item(id, extra = {}) {
  return { id, service: '서비스 ' + id, type: 'captcha-next', human: '보안문자 → 다음', lane: 'aaaa1111', deadline: '2099-01-01 12:00',
    tab: { targetId: 'T' + id + 'XXXXXXXX' }, state: 'waiting_human', history: [], ...extra };
}
function sandbox(items) {
  const dir = mkdtempSync(join(tmpdir(), 'authq-plugin-'));
  mkdirSync(join(dir, 'queue'), { recursive: true });
  const file = join(dir, 'queue', 'queue.json');
  const write = its => writeFileSync(file, JSON.stringify({ meta: { lastRead: new Date().toISOString() }, items: its }));
  write(items);
  return { dir, file, write };
}

// 앱처럼: 서버를 띄우고 id 를 붙여 한 줄씩 보내고, 같은 id 의 답을 기다린다
const procs = [];
// 시험이 단언에서 실패해 stdin 을 못 닫아도 서버 프로세스가 남아 시험 전체가 멈추지 않게 — 끝나면 모두 정리한다(11-30 시험이 3분 넘게 멈췄다)
after(() => procs.forEach(p => { try { p.kill(); } catch {} }));
function start(dir, env = {}) {
  const p = spawn(process.execPath, [SERVER], { env: { ...process.env, AUTHQ_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(p);
  let buf = '', next = 1; const waiting = new Map();
  p.stdout.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch {} }
  });
  const call = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); p.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
  return { p, call };
}

test('queue.now — 문자 건은 하나만 「지금 할 것」, 나머지는 「다음」 · 판정은 큐 화면과 같은 규칙(humanNow)', async () => {
  const s = sandbox([item('A01', { otp: true }), item('A02', { otp: true, deadline: '2099-02-01' }), item('A03', { type: 'captcha-submit' }),
    item('A04', { state: 'preparing', note: '탭 없음' }), item('A05', { state: 'returned' })]);
  const { p, call } = start(s.dir);
  const r = (await call('queue.now')).result;
  assert.deepEqual(r.now.map(x => x.id), ['A01', 'A03']);
  assert.deepEqual(r.later.map(x => x.id), ['A02']);
  assert.deepEqual(r.prep.map(x => x.id), ['A04']);
  assert.deepEqual(r.done.map(x => x.id), ['A05']);
  assert.equal(r.now[0].history, undefined); // 기록·원자료는 내보내지 않는다
  p.stdin.end();
});

test('큐 파일이 바뀌면 다음 호출이 따라온다 · 서버는 큐 파일을 쓰지 않는다', async () => {
  const s = sandbox([item('A01')]);
  const { p, call } = start(s.dir);
  assert.equal((await call('queue.now')).result.now.length, 1);
  s.write([item('A01', { state: 'verified' }), item('A02')]);
  const before = statSync(s.file).mtimeMs;
  const r = (await call('queue.now')).result;
  assert.deepEqual(r.now.map(x => x.id), ['A02']);
  await call('queue.list'); await call('mentions.search', { query: '' });
  assert.equal(statSync(s.file).mtimeMs, before);
  p.stdin.end();
});

test('@ 메뉴 — 열린 줄만 · 8줄까지 · 1.5초 안', async () => {
  const s = sandbox(Array.from({ length: 12 }, (_, i) => item('A' + String(i + 1).padStart(2, '0'))).concat([item('A99', { state: 'returned' })]));
  const { p, call } = start(s.dir);
  const t0 = Date.now();
  const r = (await call('mentions.search', { query: '' })).result;
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(r.length, 8);
  assert.ok(r.every(x => x.label && x.text.length <= 300 && !/A99/.test(x.label)));
  const one = (await call('mentions.search', { query: 'a03' })).result;
  assert.deepEqual(one.map(x => x.id), ['A03']);
  p.stdin.end();
});

test('「탭 앞으로」는 부를 때만 — 주소를 모르면 거절, 알면 그 주소로(시험은 실제 Aside 안 건드림)', async () => {
  const s = sandbox([item('A01'), item('A02', { tab: { targetId: 'TA02XXXXXXXX', lastUrl: 'https://www.kmcert.com/kmcis/web_v5/kmcisSms01.jsp' } })]);
  const { p, call } = start(s.dir, { AUTHQ_FOCUS_DRY: '1' });
  assert.match((await call('queue.focus', { id: 'A01' })).error.message, /아직 감시기가/);
  assert.deepEqual((await call('queue.focus', { id: 'A02' })).result, { dry: true, url: 'https://www.kmcert.com/kmcis/web_v5/kmcisSms01.jsp', title: '' });
  assert.match((await call('없는.메서드')).error.message, /없는 메서드/);
  p.stdin.end();
});

test('stdin 이 닫히면 1초 안에 끝난다(앱이 죽었을 때의 유일한 신호)', async () => {
  const s = sandbox([item('A01')]);
  const { p, call } = start(s.dir);
  await call('queue.now');
  const t0 = Date.now();
  const code = await new Promise(res => { p.on('exit', c => res(c)); p.stdin.end(); });
  assert.equal(code, 0);
  assert.ok(Date.now() - t0 < 1000);
});

test('의견 남기기 — feedback.jsonl 에만 추가하고 queue.json 은 안 건드린다 · 길이 상한 · id 형식 검사', async () => {
  const s = sandbox([item('A01')]);
  const { p, call } = start(s.dir);
  const before = statSync(s.file).mtimeMs;
  const r1 = (await call('feedback.add', { text: '판정이 늦어요', id: 'A01' })).result;
  const r2 = (await call('feedback.add', { text: 'x'.repeat(5000), id: '../etc' })).result;
  assert.deepEqual([r1.count, r2.count], [1, 2]);
  assert.equal(statSync(s.file).mtimeMs, before);
  const list = (await call('feedback.list')).result;
  assert.equal(list[0].text.length, 2000); assert.equal(list[0].id, '');           // 이상한 id 는 비움
  assert.equal(list[1].id, 'A01');
  assert.match((await call('feedback.add', { text: '   ' })).error.message, /비어/);
  assert.equal((await call('queue.now')).result.feedbackCount, 2);
  p.stdin.end();
});

test('시간제 줄은 「지금 할 것」과 따로 live 로 · 「지금 할게요」는 부를 때만 · id 검사', async () => {
  const s = sandbox([item('A01', { live: true, state: 'preparing', type: 'pass-nice' })]);
  const { p, call } = start(s.dir, { AUTHQ_GO_DRY: '1' });
  const r = (await call('queue.now')).result;
  assert.deepEqual(r.live.map(x => x.id), ['A01']); assert.equal(r.now.length, 0); assert.equal(r.prep.length, 0);
  assert.deepEqual((await call('queue.go', { id: 'A01' })).result, { dry: true, id: 'A01' });
  assert.match((await call('queue.go', { id: 'A01; rm -rf /' })).error.message, /id 형식/);
  p.stdin.end();
});

test('끝내기는 코멘트 없이 바로 · 코멘트는 따로(끝내지 않음) · id 검사 · 부를 때만(시험은 실제 큐를 안 쓴다)', async () => {
  const s = sandbox([item('A01')]);
  const { p, call } = start(s.dir, { AUTHQ_GO_DRY: '1' });
  assert.deepEqual((await call('queue.finish', { id: 'A01' })).result, { dry: true, id: 'A01', comment: '' });
  assert.deepEqual((await call('queue.comment', { id: 'A01', text: ' 이미 함 ' })).result, { dry: true, id: 'A01', text: '이미 함' });
  assert.match((await call('queue.finish', { id: 'A01 && x' })).error.message, /id 형식/);
  assert.match((await call('queue.comment', { id: '../x', text: 'a' })).error.message, /id 형식/);
  const r = (await call('queue.now')).result;
  assert.equal(r.now[0].state, 'waiting_human'); assert.equal(r.serverVersion, 7);      // 호출했어도 DRY — 큐는 그대로
  p.stdin.end();
});

test('탭 앞으로는 제목까지 넘긴다 — 같은 주소 탭이 여럿이어도 제목으로 좁히려고(11-30 A15)', async () => {
  const s = sandbox([item('A15', { tab: { targetId: 'TA15XXXXXXXX', lastUrl: 'https://nice.checkplus.co.kr/cert/mobileCert/sms/certification', lastTitle: '🔐 칼리스 공모 접수 본인인증(NICE) 보안문자 입력' } })]);
  const { p, call } = start(s.dir, { AUTHQ_FOCUS_DRY: '1' });
  const r = (await call('queue.focus', { id: 'A15' })).result;
  assert.equal(r.title, '🔐 칼리스 공모 접수 본인인증(NICE) 보안문자 입력');
  assert.equal((await call('queue.list')).result[0].tabTitle, r.title);               // 표가 그 이름을 보인다
  p.stdin.end();
});

test('시간제 단계 이름 — 시작 대기 → 에이전트가 여는 중 → 준비됨(남은 분)', async () => {
  const now = new Date().toISOString(), early = new Date(Date.now() - 2 * 60_000).toISOString();
  const s = sandbox([item('A01', { live: true, state: 'preparing', type: 'pass-nice' }), item('A02', { live: true, state: 'preparing', type: 'pass-nice', goAt: now }), item('A03', { live: true, state: 'waiting_human', type: 'pass-nice', readyAt: early })]);
  const { p, call } = start(s.dir);
  const L = (await call('queue.list')).result;
  assert.equal(L.find(x => x.id === 'A01').stateLabel, '시작 대기');
  assert.equal(L.find(x => x.id === 'A02').stateLabel, '시작함 — 에이전트가 여는 중');
  const a3 = L.find(x => x.id === 'A03'); assert.equal(a3.stateLabel, '준비됨 — 들어가서 인증하세요'); assert.ok(a3.readyLeftMin >= 2 && a3.readyLeftMin <= 3);
  p.stdin.end();
});

test('인증 종류 태그 — 탭 주소로 NICE·KMC·PASS·카카오, 모르면 유형으로', async () => {
  const mk = (id, url, type, title = '') => item(id, { type, tab: { targetId: 'T' + id + 'XXXXXXXX', lastUrl: url, lastTitle: title } });
  const s = sandbox([mk('A01', 'https://nice.checkplus.co.kr/cert/mobileCert/sms/certification', 'pass-nice'), mk('A02', 'https://www.kmcert.com/kmcis/web_v5/kmcisSms01.jsp', 'captcha-next'),
    mk('A03', 'https://pass.example/x', 'pass-nice', 'PASS 인증'), mk('A04', 'https://accounts.kakao.com/login', 'qr-kakao'), mk('A05', '', 'login-pw'), mk('A06', '', 'pass-nice')]);
  const { p, call } = start(s.dir);
  const tag = Object.fromEntries((await call('queue.list')).result.map(x => [x.id, x.authTag]));
  assert.deepEqual(tag, { A01: 'NICE', A02: 'KMC', A03: 'PASS', A04: '카카오', A05: '로그인', A06: '본인인증' });
  p.stdin.end();
});
