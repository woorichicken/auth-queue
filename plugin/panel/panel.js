// 인증 큐 패널 — 표 하나. 데이터는 window.climanager.call(...) 로만 받는다(이 플러그인 서버만 부를 수 있다).
// 글은 모두 textContent / value 로 넣는다 — 큐 글(서비스 이름·메모)은 레인이 쓴 것이라 HTML 로 해석하지 않는다.
const POLL_MS = 5000;
const $ = id => document.getElementById(id);
const DONE = ['returned', 'abandoned'];
const STATE_ORDER = { waiting_human: 0, expired: 1, suspected: 2, preparing: 3, verified: 4, returned: 5, abandoned: 6 };
const call = (m, p) => window.climanager.call(m, p);
// 앱이 예전 판 서버를 아직 돌리면(코드 고친 뒤 Restart 전) 새 기능이 어긋난다 — 예: 예전 서버는 끝내기에 코멘트를 요구한다(11-30 「끝내기가 안 넘어감」)
let serverStale = false;
const STALE_MSG = '서버가 예전 판입니다 — Settings › Plugins 에서 「인증 큐」 줄 Restart';

function left(h) {
  if (h === null || h === undefined) return '';
  if (h < 0) return '마감 지남';
  if (h < 24) return `${Math.floor(h)}시간 ${Math.round((h % 1) * 60)}분 남음`;
  return `${Math.floor(h / 24)}일 남음`;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
// 동작 결과를 보이는 한 줄 — 표 아래 고정
const toast = el('div', 'toast');

function btn(label, onClick, title) {
  const b = el('button', 'focus', label);
  if (title) b.title = title;
  b.addEventListener('click', async () => {
    b.disabled = true; toast.textContent = '';
    try { const r = await onClick(); if (r) toast.textContent = r; refresh(true); }
    catch (e) { toast.textContent = e.message; b.disabled = false; }
  });
  return b;
}

// 행의 동작 — 「열기」(그 인증 탭을 앞으로) · 시간제면 「지금」 · 「끝내기」(바로 끝, 확인 창 없음)
function actions(it) {
  const box = el('div', 'acts');
  if (DONE.includes(it.state)) return box;
  if (it.live && !it.goAt) box.append(btn('시작', async () => { await call('queue.go', { id: it.id }); return `${it.id} 시작 — 에이전트가 창을 열고 보안문자 앞까지 채웁니다. 「준비됨」이 뜨면 들어가서 인증하세요`; }, 'PASS·휴대폰 인증은 몇 분 안에 꺼져서, 할 준비가 되면 눌러 주세요 — 그때 에이전트가 창을 열고 채웁니다'));
  if (it.live && it.goAt) box.append(el('span', 'tag', `알렸음 ${it.goAt}`));
  const open = btn('열기', async () => { await call('queue.focus', { id: it.id }); return `${it.id} Aside 에서 열었음`; }, it.canFocus ? '그 인증 탭을 앞으로' : '아직 열린 탭이 없음(감시기가 읽은 뒤에 열립니다)');
  open.disabled = !it.canFocus; box.append(open);
  box.append(btn('끝내기', async () => { await call('queue.finish', serverStale ? { id: it.id, comment: '끝냄' } : { id: it.id }); return `${it.id} 끝냈음 — 에이전트에게 알림`; }, '이미 됐거나 안 해도 될 때 — 바로 끝나고 담당 에이전트에게 알립니다'));
  return box;
}

// 코멘트 — 건마다 붙이는 메모. 의견(아래 「의견 남기기」)과는 별개고, 적는다고 끝나지 않는다. 입력을 떠날 때·Enter 로 저장.
function commentCell(it) {
  const td = el('td', 'cm');
  const input = el('input'); input.type = 'text'; input.maxLength = 500; input.value = it.humanComment || ''; input.placeholder = '메모';
  input.dataset.orig = input.value;
  const save = async () => {
    if (input.value === input.dataset.orig) return;
    try { await call('queue.comment', { id: it.id, text: input.value }); input.dataset.orig = input.value; toast.textContent = `${it.id} 코멘트 저장`; }
    catch (e) { toast.textContent = /없는 메서드/.test(e.message) ? STALE_MSG : e.message; }
  };
  input.addEventListener('change', save);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
  td.append(input);
  return td;
}

function renderTable(all) {
  const inc = $('incDone').checked;
  const rows = (all || []).filter(it => inc || !DONE.includes(it.state))
    .sort((a, b) => (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9) || (a.hoursLeft ?? 1e9) - (b.hoursLeft ?? 1e9));
  const body = document.querySelector('#tbl tbody');
  if (!rows.length) { const tr = el('tr'); tr.append(Object.assign(el('td', 'empty', '지금 할 줄 없음'), { colSpan: 10 })); body.replaceChildren(tr); return; }
  body.replaceChildren(...rows.map(it => {
    const tr = el('tr', DONE.includes(it.state) ? 'dim' : '');
    const rest = it.readyLeftMin;
    const state = it.stateLabel + (it.live && rest !== null && rest !== undefined ? (rest > 0 ? ` · 남은 약 ${rest}분` : ' · 창이 꺼졌을 수 있음') : '') + (it.live && it.state === 'returned' ? ' · 시간제' : '') + (it.finishedBy === 'human' ? ' · 사람이 끝냄' : '');
    [it.id, it.service, it.authTag, it.human, `${it.deadline} ${left(it.hoursLeft)}`.trim(), state, it.lane, it.checkedAt].forEach((t, i) => {
      const td = el('td', i === 5 ? 'st st-' + it.state : '', i === 2 ? '' : t);
      if (i === 2) td.append(el('span', 'badge b-' + String(t).replace(/[^A-Za-z]/g, '').toLowerCase(), t));   // NICE · PASS · KMC · 카카오 …
      // 서비스 칸 아래에 그 인증 탭의 이름(사이드바 제목)을 보인다 — 같은 주소 탭이 여럿이어도 어느 탭인지 알 수 있게
      if (i === 1 && it.tabTitle && !DONE.includes(it.state)) td.append(el('div', 'tabname', it.tabTitle.slice(0, 70)));
      if (i === 3 && it.autoNote) td.append(el('div', 'autonote', it.autoNote));   // 자동 채움이 안 됐을 때 이유와 로그 위치
      tr.append(td);
    });
    tr.append(commentCell(it));
    const act = el('td'); act.append(actions(it)); tr.append(act);
    return tr;
  }));
}

// 표 안 입력칸에 커서가 있으면(코멘트를 적는 중) 다시 그리지 않는다 — 적던 글이 사라지지 않게
async function refresh(force = false) {
  const a = document.activeElement;
  const typing = a && a.tagName === 'INPUT' && a.closest && a.closest('#tbl');
  if (typing && !force) return;
  try {
    const [q, all] = await Promise.all([call('queue.now'), call('queue.list')]);
    q.meta = q.meta || {}; q.now = q.now || [];
    const stale = serverStale = (q.serverVersion || 0) < 7;   // 서버가 예전 판 — Settings › Plugins 에서 이 줄 Restart
    $('count').textContent = `지금 할 것 ${q.now.length}건`;
    const m = $('meta');
    m.textContent = `감시 마지막 읽기 ${q.meta.lastRead}${q.meta.lastReadFail ? ' · ⚠ ' + q.meta.lastReadFail : ''}${stale ? ' · ⚠ 서버가 예전 판입니다 — Settings › Plugins 에서 이 줄 Restart' : ''}`;
    m.classList.toggle('warn', !!q.meta.lastReadFail || stale);
    renderTable(all);
    $('fbCount').textContent = q.feedbackCount ? `(${q.feedbackCount}건 남김)` : '';
    syncTargets((all || []).filter(it => !DONE.includes(it.state)));
    document.body.dataset.loaded = String((all || []).length);
  } catch (e) {
    $('meta').textContent = '큐를 못 읽음: ' + e.message; $('meta').classList.add('warn');
  }
}

// ---- 의견 — 기본으로 열려 있다(건별 코멘트와는 별개). 대상(전체·큐 줄)을 고르고 남기면 feedback.jsonl 에 한 줄 추가된다.
function syncTargets(items) {
  const sel = $('fbTarget'), keep = sel.value, want = items.map(i => i.id + i.service).join('|');
  if (sel.dataset.sig === want) return; sel.dataset.sig = want;
  sel.replaceChildren(new Option('전체', ''), ...items.map(i => new Option(`${i.id} ${i.service}`, i.id)));
  sel.value = keep;
}
async function loadFeedback() {
  try {
    const list = await call('feedback.list');
    $('fbList').replaceChildren(...list.slice(0, 8).map(f => el('li', '', `${f.at} ${f.id ? '[' + f.id + '] ' : ''}${f.text}`)));
  } catch (e) { /* 목록은 없어도 된다 */ }
}
$('fbSend').addEventListener('click', async () => {
  const text = $('fbText').value.trim(); if (!text) { $('fbMsg').textContent = '글을 적어 주세요'; return; }
  $('fbSend').disabled = true;
  try { await call('feedback.add', { text, id: $('fbTarget').value }); $('fbText').value = ''; $('fbMsg').textContent = '남겼습니다'; loadFeedback(); }
  catch (e) { $('fbMsg').textContent = '못 남김: ' + e.message; }
  finally { $('fbSend').disabled = false; }
});

document.querySelector('.tw').after(toast);
$('incDone').addEventListener('change', () => refresh(true));
refresh(true); loadFeedback();
setInterval(refresh, POLL_MS);
