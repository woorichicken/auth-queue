// 인증 큐 공용 모듈 — 큐 정본(queue.json) 읽기·쓰기, 상태 이름, 사람용 화면(QUEUE.md·queue.html) 만들기.
// 왜 JSON 하나가 정본인가: 여러 레인이 표(QUEUE.md)를 직접 고치면 같은 순간에 서로 덮는다(11-30 실측: A06·A09 를 레인이 고침).
//   그래서 쓰기는 모두 authq CLI 를 거치고, 짧은 파일 잠금 + 임시 파일 → rename 으로 원자적으로 바꾼다. QUEUE.md·queue.html 은 그 결과물일 뿐이다.
import { readFileSync, writeFileSync, appendFileSync, renameSync, openSync, closeSync, unlinkSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

// 큐 자료는 스킬 밖 한 곳 — 여러 레인(이벤트·공모전…)이 같은 큐를 본다. 시험·다른 큐는 AUTHQ_DIR 로 바꾼다.
export const ROOT = process.env.AUTHQ_DIR || join(homedir(), '.climanager', 'auth-queue');
// 레인에게 보여 줄 명령 — 심링크 경로라 스킬 원본이 옮겨도 그대로다
export const CLI = process.env.AUTHQ_CLI || 'authq'; // ~/.local/bin/authq (없으면 node ~/.claude/skills/auth-queue/scripts/authq.mjs)
export const QUEUE_FILE = join(ROOT, 'queue', 'queue.json');
const LOCK_FILE = QUEUE_FILE + '.lock';
const LOCK_STALE_MS = 15_000; // 큐 파일 잠금은 몇 ms 만 쥔다 — 15초 넘게 남아 있으면 죽은 프로세스가 남긴 것

// 상태 — 기계 이름과 사람에게 보일 이름
export const STATES = {
  preparing: '준비중',      // 레인·인증 레인이 탭을 사람 단계 바로 앞까지 채우는 중
  waiting_human: '사람대기', // 🔐 탭이 준비됐고 사람이 해야 함
  expired: '만료',          // 검사기가 만료 신호를 봄 → 다시 준비 필요
  verified: '완료확인',      // 검사기가 완료 신호 2개 이상을 봄 → 레인이 이어 가면 됨
  suspected: '완료의심',     // 완료 신호 1개를 본 뒤 탭이 닫힘 — 끝났을 수 있어 레인이 사이트에서 직접 확인(11-30 nhis)
  returned: '돌려줌',        // 레인이 「받음」(ack) 함 — 끝
  abandoned: '포기',         // 마감 지남·새로고침 5회 초과·사람 결정
};
export const OPEN_STATES = ['preparing', 'waiting_human', 'expired'];
export const MAX_REFRESH = 5;

// ---------- 레인·사람에게 말 걸기 ----------
// AUTHQ_DRY=1 이면 clim 을 부르지 않고 찍기만 한다(시험).
// 알림 명령은 바꿀 수 있다 — 기본은 CLI Manager 의 `clim send <세션> <글>`. 다른 도구면 AUTHQ_SEND_CMD="mycmd send" (뒤에 <레인> <글> 이 붙는다).
// 명령이 없으면(ENOENT) 알림만 건너뛴다 — 큐 상태는 이미 바뀌었다.
export const SEND_CMD = (process.env.AUTHQ_SEND_CMD || 'clim send').split(' ');
export const INBOX_CMD = (process.env.AUTHQ_INBOX_CMD || 'clim inbox login').split(' ');
export function runNotify(cmd, ...args) {
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { encoding: 'utf8', timeout: 30_000 });
  return !r.error;
}
export function tellLane(lane, msg) {
  if (process.env.AUTHQ_DRY === '1') { console.log(`DRY send ${lane}: ${msg}`); return; }
  runNotify(SEND_CMD, lane, msg);
}

// ---------- 피드백 — 사람이 플러그인·화면에서 남긴 의견(queue.json 과 따로, 줄 단위 추가만) ----------
// 왜 따로: queue.json 은 여러 레인이 쓰는 정본이라 덮이면 안 되고, 의견은 쓰는 쪽(플러그인 서버)이 하나라 파일 한 줄 추가면 충분하다.
export const FEEDBACK_FILE = join(ROOT, 'feedback.jsonl');
const FEEDBACK_SEEN = join(ROOT, 'feedback.seen');
const CONFIG_FILE = join(ROOT, 'config.json');
export const FEEDBACK_MAX_CHARS = 2000;
export function addFeedback({ text, id = '', from = 'cli' }) {
  const t = String(text || '').trim().slice(0, FEEDBACK_MAX_CHARS);
  if (!t) throw new Error('의견 글이 비어 있음');
  mkdirSync(ROOT, { recursive: true });
  appendFileSync(FEEDBACK_FILE, JSON.stringify({ at: nowIso(), id: String(id || '').slice(0, 20), text: t, from }) + '\n');
  return readFeedback().length;
}
export function readFeedback() {
  if (!existsSync(FEEDBACK_FILE)) return [];
  return readFileSync(FEEDBACK_FILE, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
export function unseenFeedback() {
  const seen = existsSync(FEEDBACK_SEEN) ? Number(readFileSync(FEEDBACK_SEEN, 'utf8')) || 0 : 0;
  const all = readFeedback();
  return { all, fresh: all.slice(seen), total: all.length };
}
export function markFeedbackSeen(n) { mkdirSync(ROOT, { recursive: true }); writeFileSync(FEEDBACK_SEEN, String(n)); }
export function loadConfig() { try { return JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; } }
export function saveConfig(c) { mkdirSync(ROOT, { recursive: true }); writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2)); }

// ---------- 인증 종류 태그 — NICE 인지 PASS 인지 KMC 인지 한눈에 ----------
// 탭 주소(감시기가 마지막으로 읽은 것)가 가장 정확하다. 주소를 모르면 유형으로 짐작한다.
export function authTag(it) {
  const url = String(it.tab?.lastUrl || it.tab?.urlPrefix || '');
  if (/checkplus\.co\.kr|niceid\.co\.kr|nice\.checkplus/i.test(url)) return 'NICE';
  if (/kmcert\.com|kmcis/i.test(url)) return 'KMC';
  if (/passauth|pass\.sktelecom|pass\.kt\.com|passapp|\bpass\.[a-z]+\./i.test(url) || /PASS/.test(it.tab?.lastTitle || '')) return 'PASS';
  if (/kauth\.kakao|accounts\.kakao/i.test(url)) return '카카오';
  if (/nid\.naver/i.test(url)) return '네이버';
  return { 'pass-nice': '본인인증', 'captcha-next': '보안문자', 'captcha-submit': '보안문자·제출', 'qr-kakao': '카카오 QR', 'login-pw': '로그인', 'recaptcha-start': 'reCAPTCHA' }[it.type] || it.type || '';
}

export function nowIso() { return new Date().toISOString(); }
export function hhmm(iso) { return iso ? new Date(iso).toTimeString().slice(0, 5) : '-'; }

function withFileLock(fn) {
  mkdirSync(dirname(QUEUE_FILE), { recursive: true });
  const started = Date.now();
  for (;;) {
    try { const fd = openSync(LOCK_FILE, 'wx'); closeSync(fd); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) unlinkSync(LOCK_FILE); } catch {}
      if (Date.now() - started > 10_000) throw new Error('큐 파일 잠금을 10초 안에 못 얻음: ' + LOCK_FILE);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { try { unlinkSync(LOCK_FILE); } catch {} }
}

export function loadQueue() {
  if (!existsSync(QUEUE_FILE)) return { meta: {}, items: [] };
  return JSON.parse(readFileSync(QUEUE_FILE, 'utf8'));
}

function saveQueue(q) {
  const tmp = QUEUE_FILE + '.tmp-' + process.pid;
  writeFileSync(tmp, JSON.stringify(q, null, 2));
  renameSync(tmp, QUEUE_FILE);
}

// 큐를 읽고 → 바꾸고 → 저장을 잠금 안에서 한 번에. mutate 가 돌려준 값을 그대로 돌려준다.
export function updateQueue(mutate) {
  return withFileLock(() => {
    const q = loadQueue();
    const out = mutate(q);
    q.meta.updatedAt = nowIso();
    saveQueue(q);
    renderAll(q);
    return out;
  });
}

export function nextId(q) {
  const n = q.items.reduce((m, it) => Math.max(m, Number(String(it.id).replace(/\D/g, '')) || 0), 0);
  return 'A' + String(n + 1).padStart(2, '0');
}

export function setState(item, state, note, by = 'authq') {
  if (!STATES[state]) throw new Error('모르는 상태: ' + state);
  item.state = state;
  item.updatedAt = nowIso();
  (item.history ||= []).push({ at: item.updatedAt, state, note: note || '', by });
}

// 마감 문자열(「2026-12-01 12:00」·「12-04 18:00」·「11-30」)을 Date 로 — 못 읽으면 null
export function parseDeadline(s) {
  if (!s) return null;
  const m = String(s).match(/(?:(\d{4})-)?(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const y = Number(m[1] || new Date().getFullYear());
  const d = new Date(y, Number(m[2]) - 1, Number(m[3]), m[4] ? Number(m[4]) : 23, m[5] ? Number(m[5]) : 59);
  return isNaN(d) ? null : d;
}

export function hoursLeft(item, now = new Date()) {
  const d = parseDeadline(item.deadline);
  return d ? (d - now) / 3_600_000 : Infinity;
}

// 시간제(live) 인증 — PASS·휴대폰 인증 창은 몇 분 안에 꺼진다. 미리 열어 두지 않고 사람이 「지금」이라고 하면(authq go) 레인이 그때 연다.
export function liveWaiting(q) { return q.items.filter(it => it.live && it.state === 'preparing'); }

// 사람에게 「지금 할 것」 — 문자 인증번호가 오는 건(otp)은 번호가 섞이지 않게 한 번에 하나만(마감 빠른 순 첫 건).
export function humanNow(q, now = new Date()) {
  const waiting = q.items.filter(it => it.state === 'waiting_human').sort((a, b) => hoursLeft(a, now) - hoursLeft(b, now));
  const otpBusy = q.items.some(it => it.otp && (it.state === 'verified' || it.state === 'suspected')); // 앞 건 번호를 레인이 아직 읽는 중
  const now1 = [], later = [];
  let otpTaken = otpBusy;
  for (const it of waiting) {
    if (!it.otp) { now1.push(it); continue; }
    if (!otpTaken) { now1.push(it); otpTaken = true; } else later.push(it);
  }
  return { now: now1, later };
}

// ---------- 사람용 화면 ----------
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function renderMarkdown(q) {
  const rows = q.items.map(it => `| ${it.id} | ${it.service} | ${it.human} (${it.type}) | ${it.deadline || '-'} | ${it.tab?.url ? it.tab.url.replace(/^https?:\/\//, '').slice(0, 40) : '-'} · ${it.tab?.targetId?.slice(0, 8) || '탭 없음'} | ${it.lane} | ${(it.signals?.done || []).join(' + ') || it.doneHint || '-'} | ${STATES[it.state]}${it.note ? ' — ' + it.note : ''} | ${it.refreshCount || 0} | ${hhmm(it.checkedAt)} |`);
  const m = q.meta || {};
  return `# 인증 큐 (자동 생성 — 손으로 고치지 않는다 · 정본 queue/queue.json · 바꾸기는 \`${CLI}\`)
갱신 ${hhmm(m.updatedAt)} · 감시 마지막 읽기 ${hhmm(m.lastRead)}${m.idle ? '(읽을 탭 없음)' : ''}${m.lastReadFail ? ' · ⚠ ' + m.lastReadFail : ''}

| id | 서비스 | 사람이 할 것(유형) | 마감 | 주소·targetId | 돌려줄 레인 | 완료 판정 신호 | 상태 | 새로고침 | 마지막 확인 |
|---|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}
`;
}

export function renderHtml(q, now = new Date()) {
  const { now: todo, later } = humanNow(q, now);
  const m = q.meta || {};
  const left = it => { const h = hoursLeft(it, now); return h === Infinity ? '' : h < 0 ? '마감 지남' : h < 24 ? `${Math.floor(h)}시간 ${Math.round((h % 1) * 60)}분 남음` : `${Math.floor(h / 24)}일 남음`; };
  const card = (it, strong) => `<li class="card${strong ? ' now' : ''}"><div class="top"><b>${esc(it.id)} · ${esc(it.service)}</b><span class="dl">${esc(it.deadline || '')} ${esc(left(it))}</span></div>
<div class="do">${esc(it.human)}</div><div class="sub">이미 됐거나 안 해도 되면: <code>authq finish ${esc(it.id)}</code> · Aside 사이드바에서 🔐 로 시작하는 「${esc(it.mark || it.service)}」 탭${it.otp ? ' · 문자 인증번호는 에이전트가 읽음' : ''}${it.noRefresh ? ' · <b>새로고침 금지</b>' : ''}</div></li>`;
  const doneList = q.items.filter(it => !OPEN_STATES.includes(it.state)).slice(-12).reverse()
    .map(it => `<li>${esc(it.id)} ${esc(it.service)} — ${esc(STATES[it.state])} ${esc(hhmm(it.updatedAt))}${it.humanComment ? ' · 사람 코멘트: ' + esc(it.humanComment) : it.signals?.done?.length ? ' · ' + esc(it.signals.done.join(' + ')) : ''}</li>`).join('');
  const order = { waiting_human: 0, expired: 1, suspected: 2, preparing: 3, verified: 4, returned: 5, abandoned: 6 };
  const tableRows = q.items.slice().sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || hoursLeft(a, now) - hoursLeft(b, now))
    .map(it => `<tr${['returned', 'abandoned'].includes(it.state) ? ' class="dim"' : ''}><td>${esc(it.id)}</td><td>${esc(it.service)}</td><td><span class="badge">${esc(authTag(it))}</span></td><td>${esc(it.human)}</td><td>${esc(it.deadline || '')}</td><td><b>${esc(STATES[it.state])}${it.live ? ' · 시간제' : ''}</b></td><td>${esc(it.lane)}</td><td>${esc(hhmm(it.checkedAt))}</td><td>${esc(it.humanComment ? '사람: ' + it.humanComment : it.note || '')}</td></tr>`).join('');
  const live = liveWaiting(q);
  const prep = q.items.filter(it => !it.live && (it.state === 'preparing' || it.state === 'expired' || it.state === 'suspected'))
    .map(it => `<li>${esc(it.id)} ${esc(it.service)} — ${esc(STATES[it.state])}${it.note ? ' · ' + esc(it.note) : ''}</li>`).join('');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="20"><title>인증 큐</title><style>
:root{--bg:#f7f7f5;--fg:#1d1d1b;--mute:#6b6b66;--line:#e2e2dc;--accent:#c2410c;--card:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#eceae4;--mute:#9a9890;--line:#2e2d2a;--accent:#fb923c;--card:#1f1e1c}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,system-ui,"Apple SD Gothic Neo",sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 18px 60px}h1{font-size:20px;margin:0 0 4px}.meta{color:var(--mute);font-size:13px;margin-bottom:22px}
h2{font-size:14px;color:var(--mute);margin:26px 0 8px;font-weight:600}ul{list-style:none;padding:0;margin:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}.card.now{border-color:var(--accent);border-width:2px}
.top{display:flex;justify-content:space-between;gap:12px}.dl{color:var(--accent);font-size:13px;white-space:nowrap}.do{margin-top:4px;font-size:16px}.sub{color:var(--mute);font-size:13px;margin-top:2px}
.small li{color:var(--mute);font-size:13px;padding:3px 0;border-bottom:1px solid var(--line)}code{font-size:12px}.badge{font-size:11px;border:1px solid var(--line);border-radius:99px;padding:0 7px;white-space:nowrap}h2 small{font-weight:400}.tw{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border-bottom:1px solid var(--line);padding:5px 6px;text-align:left;vertical-align:top}th{color:var(--mute);white-space:nowrap}tr.dim td{color:var(--mute)}details summary{margin-top:24px;color:var(--mute);cursor:pointer}.warn{color:var(--accent)}
</style></head><body><main>
<h1>인증 큐 — 지금 할 것 ${todo.length}건</h1>
<div class="meta">20초마다 새로고침 · 감시 마지막 읽기 ${esc(hhmm(m.lastRead))}${m.lastReadFail ? ` <span class="warn">· ${esc(m.lastReadFail)}</span>` : ''} · 하고 나면 따로 말하지 않아도 화면 신호로 확인해 해당 에이전트에게 넘깁니다</div>
<h2>지금 할 것</h2><ul>${todo.map(it => card(it, true)).join('') || '<li class="sub">없음</li>'}</ul>
${later.length ? `<h2>다음 (문자 인증번호가 섞이지 않게 앞 건이 끝나면 올라옵니다)</h2><ul>${later.map(it => card(it, false)).join('')}</ul>` : ''}
${live.length ? `<h2>시간제 인증 — 하실 때 「지금」이라고 말해 주세요 <small>(창은 그때 열어요 · 몇 분 안에 꺼지는 인증이라서)</small></h2><ul>${live.map(it => `<li class="card"><div class="top"><b>${esc(it.id)} · ${esc(it.service)}</b><span class="dl">${esc(it.deadline || '')} ${esc(left(it))}</span></div><div class="do">${esc(it.human)}</div><div class="sub">터미널: <code>authq go ${esc(it.id)}</code> · 또는 인증 플러그인의 「지금 할게요」 · 또는 운영자 대화에 「${esc(it.id)} 지금」</div></li>`).join('')}</ul>` : ''}
${prep ? `<h2>에이전트가 준비 중</h2><ul class="small">${prep}</ul>` : ''}
${doneList ? `<h2>끝난 것</h2><ul class="small">${doneList}</ul>` : ''}
<details open><summary>전체 표 <small>(열린 것 먼저 · 마감 빠른 순)</small></summary><div class="tw"><table><thead><tr><th>id</th><th>서비스</th><th>인증</th><th>할 일</th><th>마감</th><th>상태</th><th>레인</th><th>확인</th><th>메모·코멘트</th></tr></thead><tbody>${tableRows}</tbody></table></div></details>
</main></body></html>`;
}

export function renderAll(q) {
  writeFileSync(join(ROOT, 'QUEUE.md'), renderMarkdown(q));
  mkdirSync(join(ROOT, 'queue'), { recursive: true });
  writeFileSync(join(ROOT, 'queue', 'queue.html'), renderHtml(q));
}
