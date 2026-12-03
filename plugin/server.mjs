// 인증 큐 플러그인 서버 — CLI Manager 가 stdin 으로 한 줄씩 부르면 stdout 으로 한 줄씩 답한다(결정 0016 · docs/architecture/plugins.md).
//
// 이 서버는 **보는 창**이다. 큐(queue.json)를 읽기만 하고, 상태를 바꾸는 일은 레인이 `authq` 명령으로 한다 —
// 여러 레인이 같이 쓰는 파일이라 여기서 쓰면 덮인다. Aside 잠금도 쥐지 않는다(감시기 authq-watch.mjs 가 엔진).
// CAPTCHA·보안문자는 플러그인도 풀거나 넣지 않는다. 「탭 앞으로」는 사람이 패널 단추를 눌렀을 때만 돈다(자동 호출 없음).
//
// 쓰는 것은 둘뿐이다 — ① 의견(feedback.jsonl 한 줄 추가, 큐 정본과 따로) ② 「지금 할게요」는 authq go 명령을 부른다(큐 파일을 직접 쓰지 않는다).
// import 주의: ../scripts/authq-lib.mjs 를 그대로 쓴다 — 폴더 설치(제자리 실행)에서만 된다.
//   GitHub 설치는 플러그인 폴더만 복사하므로, 그 길로 가면 이 파일과 authq-lib 를 한 파일로 묶어(번들) 낸다.
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { loadQueue, humanNow, liveWaiting, hoursLeft, hhmm, authTag, STATES, OPEN_STATES, addFeedback, readFeedback, CLI } from '../scripts/authq-lib.mjs';

const MAX_MENTIONS = 8;
const WINDOW_MIN = { 'pass-nice': 5 };   // 인증 창이 살아 있는 대략의 분 — PASS·휴대폰 인증은 몇 분 안에 꺼진다(11-30)
const DONE_SHOWN = 12;
// 같은 폴더의 스크립트 — 어디에 설치해도 상대 경로로 찾는다(AUTHQ_SELECT_TAB 으로 바꿀 수 있음)
const HERE = new URL('.', import.meta.url).pathname;
const AUTHQ = new URL('../scripts/authq.mjs', import.meta.url).pathname;
const SELECT_TAB = process.env.AUTHQ_SELECT_TAB || `${HERE}select-tab.applescript`;

// 시간제(PASS) 줄의 단계 이름 — 사람이 지금 어디인지 안다: 시작 대기 → 에이전트가 여는 중 → 준비됨(들어가서 인증)
function phaseLabel(it, now) {
  if (!it.live) return STATES[it.state] || it.state;
  if (it.state === 'preparing') return it.goAt ? '시작함 — 에이전트가 여는 중' : '시작 대기';
  if (it.state === 'waiting_human') return '준비됨 — 들어가서 인증하세요';
  return STATES[it.state] || it.state;
}

// 패널·@ 메뉴에 내보낼 칸만 — 큐 줄의 기록(history)·판정 원자료는 내보내지 않는다
function view(it, now = new Date()) {
  const h = hoursLeft(it, now);
  return {
    id: it.id, service: it.service, authTag: authTag(it), human: it.human, type: it.type, state: it.state, stateLabel: phaseLabel(it, now),
    readyLeftMin: it.live && it.state === 'waiting_human' && it.readyAt && WINDOW_MIN[it.type] ? Math.round(WINDOW_MIN[it.type] - (now - new Date(it.readyAt)) / 60_000) : null,
    deadline: it.deadline || '', hoursLeft: Number.isFinite(h) ? Math.round(h * 10) / 10 : null,
    lane: it.lane, note: it.note || '', humanComment: it.humanComment || '', autoNote: it.autoNote || '', finishedBy: it.finishedBy || '', live: !!it.live, goAt: it.goAt ? hhmm(it.goAt) : '', otp: !!it.otp, noRefresh: !!it.noRefresh,
    tabTitle: it.tab?.lastTitle || it.mark || '', canFocus: !!it.tab?.lastUrl, checkedAt: hhmm(it.checkedAt),
  };
}

export function queueNow(q = loadQueue(), now = new Date()) {
  const { now: todo, later } = humanNow(q, now);
  const prep = q.items.filter(it => ['preparing', 'expired', 'suspected'].includes(it.state));
  const done = q.items.filter(it => !OPEN_STATES.includes(it.state) && it.state !== 'suspected').slice(-DONE_SHOWN).reverse();
  return {
    meta: { lastRead: hhmm(q.meta?.lastRead) + (q.meta?.idle ? '(읽을 탭 없음)' : ''), lastReadFail: q.meta?.lastReadFail || '', updatedAt: hhmm(q.meta?.updatedAt) },
    now: todo.map(it => view(it, now)), later: later.map(it => view(it, now)),
    live: liveWaiting(q).map(it => view(it, now)),
    prep: prep.filter(it => !it.live).map(it => view(it, now)), done: done.map(it => view(it, now)),
    serverVersion: 7, // 패널이 서버가 예전 판인지 알아보는 표시 — 서버를 바꾸면 올린다
    feedbackCount: readFeedback().length,
  };
}

export function mentions(query, q = loadQueue()) {
  const s = String(query || '').toLowerCase();
  return q.items
    .filter(it => OPEN_STATES.includes(it.state) || it.state === 'suspected')
    .filter(it => !s || `${it.id} ${it.service} ${it.human}`.toLowerCase().includes(s))
    .slice(0, MAX_MENTIONS)
    .map(it => ({ id: it.id, label: `${it.id} ${it.service}`, detail: `${STATES[it.state]} · ${it.human}`.slice(0, 80),
      text: `${it.id} ${it.service} — ${STATES[it.state]} · ${it.human}${it.deadline ? ' · 마감 ' + it.deadline : ''}`.slice(0, 300) }));
}

// 사람이 「탭 앞으로」를 눌렀을 때만 — 감시기가 적어 둔 마지막 주소로 Aside 의 그 탭을 고른다.
// 같은 주소 탭이 여럿이면 AppleScript 가 거절한다(엉뚱한 탭을 앞으로 가져오지 않게).
function focus({ id }) {
  const it = loadQueue().items.find(x => x.id === id);
  if (!it) throw new Error('큐에 없는 id: ' + id);
  if (!it.tab?.lastUrl) throw new Error('아직 감시기가 이 탭을 읽지 않았다 — 사이드바에서 🔐 로 찾아 주세요');
  const title = it.tab.lastTitle || '';
  if (process.env.AUTHQ_FOCUS_DRY === '1') return { dry: true, url: it.tab.lastUrl, title };
  return new Promise((resolve, reject) => {
    execFile('osascript', [SELECT_TAB, it.tab.lastUrl, title], { timeout: 10_000 }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, out: String(stdout || '').trim().slice(0, 120) });
      // 어느 탭인지 사람이 알 수 있게 — 사이드바에서 찾을 제목을 그대로 알려 준다(11-30 「어느 탭인지 안 보임」)
      const m = String(stderr || err.message).match(/found (\d+) of (\d+)/);
      reject(new Error(m ? `같은 주소 탭이 ${m[2]}개라 못 골랐다 — 사이드바에서 「${title.slice(0, 60)}」 탭을 찾아 주세요` : `탭을 못 골랐다(닫혔을 수 있음) — 사이드바에서 「${title.slice(0, 60)}」 탭을 찾아 주세요`));
    });
  });
}

// 사람이 「지금 할게요」를 눌렀을 때만 — 레인에게 창을 열라고 알린다(authq go). 큐 파일은 authq 가 쓴다.
function go({ id }) {
  if (!/^A\d+$/.test(String(id || ''))) throw new Error('id 형식이 아님');
  if (process.env.AUTHQ_GO_DRY === '1') return { dry: true, id };
  return new Promise((resolve, reject) => {
    execFile('node', [AUTHQ, 'go', id], { timeout: 20_000 }, (err, out) => {
      if (err) reject(new Error('레인에 알리지 못함: ' + String(err.message).slice(0, 80))); else resolve({ ok: true, out: String(out).trim().slice(0, 120) });
    });
  });
}

// 사람이 「끝내기」를 누르면 바로 끝난다(코멘트는 선택). 큐 파일은 authq finish 가 쓴다.
function authq(args, errPrefix) {
  return new Promise((resolve, reject) => {
    execFile('node', [AUTHQ, ...args], { timeout: 20_000 }, (err, out) => {
      if (err) reject(new Error(errPrefix + ': ' + String(err.message).slice(0, 80))); else resolve({ ok: true, out: String(out).trim().slice(0, 120) });
    });
  });
}
const okId = id => /^A\d+$/.test(String(id || ''));
function finish({ id, comment }) {
  if (!okId(id)) throw new Error('id 형식이 아님');
  const c = String(comment || '').trim().slice(0, 500);
  if (process.env.AUTHQ_GO_DRY === '1') return { dry: true, id, comment: c };
  return authq(['finish', id, ...(c ? [c] : [])], '끝내지 못함');
}
// 건마다 붙이는 메모 — 의견(feedback)과 별개다. 끝내지 않는다.
function comment({ id, text }) {
  if (!okId(id)) throw new Error('id 형식이 아님');
  const t = String(text ?? '').trim().slice(0, 500);
  if (process.env.AUTHQ_GO_DRY === '1') return { dry: true, id, text: t };
  return authq(['comment', id, t], '코멘트를 못 남김');
}

// 의견 — 사람이 패널에서 남긴 글. 줄 단위로 추가만 하고(feedback.jsonl), 감시기가 설정된 세션에 묶어 전달한다.
function feedbackAdd({ text, id } = {}) {
  return { ok: true, count: addFeedback({ text, id: /^A\d+$/.test(String(id || '')) ? id : '', from: 'plugin' }) };
}
function feedbackList() {
  return readFeedback().slice(-30).reverse().map(f => ({ at: String(f.at || '').slice(11, 16), id: f.id || '', text: f.text, from: f.from }));
}

const methods = {
  'queue.finish': params => finish(params || {}),
  'queue.comment': params => comment(params || {}),
  'queue.go': params => go(params || {}),
  'feedback.add': params => feedbackAdd(params || {}),
  'feedback.list': () => feedbackList(),
  'queue.now': () => queueNow(),
  'queue.list': () => loadQueue().items.map(it => view(it)),
  'queue.focus': params => focus(params || {}),
  'mentions.search': ({ query } = {}) => mentions(query),
};

// 직접 실행될 때만 stdin 을 듣는다(시험은 함수만 import 한다)
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async line => {
    let req; try { req = JSON.parse(line); } catch { return; }
    try {
      const fn = methods[req.method];
      if (!fn) throw new Error('없는 메서드 ' + req.method);
      process.stdout.write(JSON.stringify({ id: req.id, result: await fn(req.params || {}) }) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ id: req.id, error: { message: e.message } }) + '\n');
    }
  });
  // 앱이 죽으면 stdin 이 닫히는 것만이 신호다 — 그때 바로 끝낸다(타이머는 두지 않는다)
  rl.on('close', () => process.exit(0));
  console.error('auth-queue 플러그인 서버 시작');
}
