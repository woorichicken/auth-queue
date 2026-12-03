// 자동 시작 시험 — 한 파일 = 한 프로세스라서 임시 큐를 환경변수로 먼저 정한 뒤 모듈을 불러온다. 실제 Aside·NICE·신청서 정보는 건드리지 않는다(채우기·창 열기는 가짜).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'authq-auto-'));
process.env.AUTHQ_DIR = DIR; process.env.AUTHQ_DRY = '1';
const lib = await import('./authq-lib.mjs');
const w = await import('./authq-watch.mjs');

let n = 0;
const addLive = (extra = {}) => lib.updateQueue(q => {
  const it = { id: lib.nextId(q), service: '자동 시험 ' + (++n), type: 'pass-nice', human: 'PASS', lane: 'lane-z', live: true, tab: { targetId: '' }, ...extra };
  lib.setState(it, 'preparing', '시험', 'test'); q.items.push(it); return it.id;
});
const item = id => lib.loadQueue().items.find(x => x.id === id);
const goNow = (id, msAgo = 0) => lib.updateQueue(q => { q.items.find(x => x.id === id).goAt = new Date(Date.now() - msAgo).toISOString(); });
const reset = () => lib.updateQueue(q => { q.items = []; });
const log = () => existsSync(join(DIR, 'runs', 'autofill.log')) ? readFileSync(join(DIR, 'runs', 'autofill.log'), 'utf8') : '';
const readyAfterFill = id => () => { lib.updateQueue(q => { const x = q.items.find(y => y.id === id); x.readyAt = new Date().toISOString(); lib.setState(x, 'waiting_human', '채움 끝', 'fill'); }); return { status: 0, out: '' }; };
const tab = (id8, url = 'https://nice.checkplus.co.kr/cert/main/menu') => ({ targetId: id8 + 'XXXXXXXX', url, title: 'NICE' });

test('꺼져 있으면 아무것도 안 한다 — 신청서 정보 경로가 없거나 off', () => {
  reset(); const id = addLive(); goNow(id);
  assert.equal(w.autoStart({ findTabs: () => [tab('NICE0001')] }), null);
  lib.saveConfig({ profile: '/가짜/경로.json' }); lib.saveConfig({ ...lib.loadConfig(), autoFill: false });
  assert.equal(w.autoStart({ findTabs: () => [tab('NICE0001')] }), null);
  lib.saveConfig({ profile: '/가짜/경로.json' });                      // 이후 시험은 켠 상태
});

test('「시작」(goAt)을 누른 건만 — 안 누른 시간제 줄은 건드리지 않는다', () => {
  reset(); addLive();
  assert.equal(w.autoStart({ findTabs: () => [tab('NICE0001')] }), null);
});

test('성공 — 창을 찾아 큐 줄에 잇고 채우기 → 준비됨 · 로그에 성공이 남는다', () => {
  reset(); const id = addLive(); goNow(id);
  let called = null;
  const r = w.autoStart({ findTabs: () => [tab('NICE0001')], runFill: (i, prof) => { called = [i, prof]; return readyAfterFill(i)(); } });
  assert.deepEqual(r, { ok: true, id }); assert.deepEqual(called, [id, '/가짜/경로.json']);
  const it = item(id); assert.equal(it.state, 'waiting_human'); assert.equal(it.autoDone, true); assert.ok(it.tab.targetId.startsWith('NICE0001'));
  assert.match(log(), new RegExp(`${id} 성공`));
  assert.deepEqual(w.autoStart({ findTabs: () => [tab('NICE0001')] }), { hold: '앞 건이 인증 중(준비됨)' });   // 창이 살아 있는 동안은 다른 건도 기다린다
  lib.updateQueue(q => { q.items.find(y => y.id === id).readyAt = new Date(Date.now() - 20 * 60_000).toISOString(); });
  assert.equal(w.autoStart({ findTabs: () => [tab('NICE0001')] }), null);       // 창이 오래되면 풀리지만 이 건은 autoDone — 다시 돌지 않는다
});

test('실패 — 시도 수·메모·로그가 남고, 3번째에 담당 에이전트에 알린다(오류가 조용히 사라지지 않는다)', () => {
  reset(); const id = addLive(); goNow(id);
  const deps = { findTabs: () => [tab('NICE0002')], runFill: () => ({ status: 5, out: '일부 칸이 다르다 010-1234-5678' }) };
  for (const k of [1, 2]) { const r = w.autoStart(deps); assert.equal(r.ok, false); assert.match(item(id).autoNote, new RegExp(`실패\\(${k}/3\\)`)); }
  assert.equal(item(id).autoOff, undefined);
  const out = []; const orig = console.log; console.log = (...a) => { out.push(a.join(' ')); orig(...a); };
  const r3 = w.autoStart(deps); console.log = orig;
  assert.equal(r3.ok, false); assert.equal(item(id).autoOff, true);
  assert.match(item(id).autoNote, /입력 뒤 되읽기가 달라/); assert.match(item(id).autoNote, /autofill\.log/);
  assert.ok(out.some(l => /DRY send lane-z: \[authq\] .* 자동 채움이 안 됩니다/.test(l)));
  const L = log(); assert.match(L, /실패 1\/3/); assert.match(L, /실패 3\/3/); assert.doesNotMatch(L, /010-1234-5678/);   // 개인 번호는 가려서 남는다
  assert.equal(w.autoStart(deps), null);                                          // 꺼진 건은 더 안 돈다
});

test('치명 실패(신청서 정보 모자람·지원 안 하는 창) — 시도를 안 쓰고 바로 끄고 알린다', () => {
  reset(); const id = addLive(); goNow(id);
  const r = w.autoStart({ findTabs: () => [tab('NICE0003')], runFill: () => ({ status: 3, out: '준비 안 됨: 성명 없음' }) });
  assert.equal(r.ok, false); assert.equal(item(id).autoOff, true); assert.match(item(id).autoNote, /재시도 안 함/); assert.match(log(), /\(치명\)/);
});

test('창이 아직 안 떴으면 90초까지는 시도를 쓰지 않고 기다리다, 넘으면 실패로 남긴다', () => {
  reset(); const id = addLive(); goNow(id, 10_000);
  assert.deepEqual(w.autoStart({ findTabs: () => [] }), { wait: 'NICE 창이 뜨기를 기다림' }); assert.equal(item(id).autoTries || 0, 0);
  goNow(id, 120_000);
  const r = w.autoStart({ findTabs: () => [] }); assert.equal(r.ok, false); assert.match(r.reason, /90초 안에 못 찾음/); assert.equal(item(id).autoTries, 1);
});

test('창이 둘이면 어느 것인지 모른다고 남기고 멈춘다 · 다른 건이 쓰는 창은 후보에서 뺀다', () => {
  reset(); const a = addLive({ tab: { targetId: 'USEDTAB1XXXX' } }); const b = addLive(); goNow(b);
  lib.updateQueue(q => { const x = q.items.find(y => y.id === a); lib.setState(x, 'waiting_human', '인증 중', 't'); x.readyAt = new Date(Date.now() - 20 * 60_000).toISOString(); });
  const one = w.autoStart({ findTabs: () => [tab('USEDTAB1'), tab('NICE0004')], runFill: readyAfterFill(b) });
  assert.deepEqual(one, { ok: true, id: b }); assert.ok(item(b).tab.targetId.startsWith('NICE0004'));       // USEDTAB1 은 a 가 쓰는 창이라 뺐다
  reset(); const c = addLive(); goNow(c);
  const two = w.autoStart({ findTabs: () => [tab('NICE0005'), tab('NICE0006')] });
  assert.equal(two.ok, false); assert.match(two.reason, /2개라 어느 것인지 모름/);
});

test('앞 건의 창이 살아 있으면 기다린다(동시에 채우지 않는다)', () => {
  reset(); const a = addLive(); lib.updateQueue(q => { const x = q.items.find(y => y.id === a); lib.setState(x, 'waiting_human', '준비됨', 't'); x.readyAt = new Date().toISOString(); });
  const b = addLive(); goNow(b);
  assert.deepEqual(w.autoStart({ findTabs: () => [tab('NICE0007')] }), { hold: '앞 건이 인증 중(준비됨)' });
});

test('창 열기 명령 — 있으면 한 번 실행하고, 실패하면 로그에 남는다', () => {
  reset(); const id = addLive({ openCmd: 'open-signup.sh' }); goNow(id);
  let opened = 0;
  const ok = w.autoStart({ runOpen: () => { opened++; return { ok: true, why: '' }; }, findTabs: () => [tab('NICE0008')], runFill: readyAfterFill(id) });
  assert.deepEqual(ok, { ok: true, id }); assert.equal(opened, 1); assert.ok(item(id).openedAt);
  reset(); const id2 = addLive({ openCmd: 'broken.sh' }); goNow(id2);
  const bad = w.autoStart({ runOpen: () => ({ ok: false, why: '종료 1', out: 'no such file' }), findTabs: () => [] });
  assert.equal(bad.ok, false); assert.match(item(id2).autoNote, /창 열기 명령 실패/); assert.match(log(), /창 열기 명령 실패/);
});
