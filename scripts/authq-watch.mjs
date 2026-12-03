#!/usr/bin/env node
// authq 감시기 — 큐의 「사람대기」 탭을 읽기만 해서 유형별 검사기로 판정하고, 큐 상태를 바꾸고, 레인·사람에게 알린다.
//
// 한 바퀴:
//   1) 큐에서 읽을 줄을 고른다(사람대기 · 만료 · 표시를 뗄 완료확인)
//   2) Aside 공용 잠금을 **한 번** 쥐고(운영자 승인 11-30) 탭마다 짧게 읽는다 — 읽기만, 바퀴 전체 20초 상한(넘으면 남은 탭은 다음 바퀴)
//      제목 🔐 표시 붙이기·떼기만 같은 자리에서 한다(사람이 사이드바에서 고르는 표시라 누르기가 아니다)
//   3) 검사기 판정 → 완료확인(신호 2개↑ · 증거 파일 · 레인에 clim send) / 만료 · 준비 깨짐(레인에 다시 준비) / 그대로
//   4) 사람 알림: 「지금 할 것」(문자 인증번호 건은 한 번에 하나)만 묶어서 inbox — 같은 건 15분 안 재알림 없음 · 밤 23~07시는 마감 6시간 안만
//   5) 잠금을 못 얻거나 Aside 가 응답이 없으면 큐 meta 에 적는다(사람 화면·레인 status 에 그대로 보인다 — 「조용함」과 「못 봄」을 가른다)
//
// 사용: node authq-watch.mjs [--once] [--max-min <분>]
// 시험용 환경변수: AUTHQ_FAKE_SNAPS=<json 파일>(Aside 대신 이 읽기 결과) · AUTHQ_DRY=1(clim 을 부르지 않고 알릴 말만 찍음)
// CAPTCHA·보안문자 자동 입력 금지 — 이 감시기는 그 칸을 읽지도 채우지도 않는다.
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, appendFileSync, mkdirSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, CLI, tellLane, SEND_CMD, INBOX_CMD, runNotify, unseenFeedback, markFeedbackSeen, loadConfig, loadQueue, updateQueue, setState, nowIso, hoursLeft, humanNow, MAX_REFRESH } from './authq-lib.mjs';
import { detect, pathOf } from './authq-detect.mjs';

const args = process.argv.slice(2);
const ONCE = args.includes('--once');
// 기본은 끝없이 돈다 — 시간 상한을 두면 밤새 돌다 아침에 멈춘다(12-01 08:39 600분에서 꺼짐). 필요할 때만 --max-min <분>.
const MAX_MIN = args.includes('--max-min') ? Number(args[args.indexOf('--max-min') + 1]) || Infinity : Infinity;
const DRY = process.env.AUTHQ_DRY === '1';
const LOG = join(ROOT, 'runs', 'authq-watch.log');
const CYCLE_CAP_MS = 20_000, FAST_S = 60, SLOW_S = 180, RENOTIFY_MS = 15 * 60_000;
// Aside 를 여러 에이전트가 같이 쓰면 공용 잠금 도구(AUTHQ_ASIDE_LOCK = aside-lock.mjs 경로)로 줄을 선다. 없으면 잠금 없이 바로 읽는다.
const LOCK = process.env.AUTHQ_ASIDE_LOCK || '';
const LOCK_WHO = process.env.AUTHQ_LOCK_WHO || 'auth-queue';
const KEY = '🔐';
mkdirSync(join(ROOT, 'runs'), { recursive: true }); mkdirSync(join(ROOT, 'cap'), { recursive: true });

const stamp = () => new Date().toTimeString().slice(0, 8);
const log = s => appendFileSync(LOG, `${stamp()} ${s}\n`);
// 화면 글을 파일·로그에 남길 때 개인 정보 가림 — 전화·6자리↑ 숫자·이메일
export const mask = s => String(s || '').replace(/01[016789][-\s]?\d{3,4}[-\s]?\d{4}/g, '<tel>').replace(/\d{6,}/g, m => `<num${m.length}>`).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>');

function tell(lane, msg) {
  log(`알림 → ${lane}: ${msg}`);
  if (DRY) { console.log(`DRY send ${lane}: ${msg}`); return; }
  runNotify(SEND_CMD, lane, msg);
}
function inbox(msg) {
  log(`사람 inbox: ${msg}`);
  if (DRY) { console.log(`DRY inbox: ${msg}`); return; }
  runNotify(INBOX_CMD, msg);
}

// 탭 찾기 — targetId 로만 잇는다(앞 8자 이상 일치). 주소·도메인으로 대신 찾지 않는다:
//   11-30 nhis 에서 사람이 접수를 마치고 탭이 닫히자, 같은 사이트의 빈 옛 동의 탭을 읽어 「만료」로 잘못 판정했다.
//   탭 id 가 바뀌면(세션 끊김 뒤 새로 엶) 「탭 없음」으로 레인에 돌리고, 레인이 `ready <id> --tab <새 id>` 로 다시 잇는다.
export function findTab(tabs, t) {
  const want = String(t.targetId || '');
  if (want.length < 8) return null;
  return tabs.find(x => String(x.targetId || '').startsWith(want)) || null;
}

// Aside 안에서 돌릴 읽기 코드
function readCode(targets) {
  return `
const targets=${JSON.stringify(targets)}, KEY=${JSON.stringify(KEY)}, CAP=${CYCLE_CAP_MS};
const T0=Date.now(); const T=(p,ms)=>Promise.race([p,new Promise((_,r)=>setTimeout(()=>r(new Error('timeout')),ms))]);
const findTab = ${findTab.toString()};
let tabs; try { tabs = await T(listBrowserTabs(), 8000); } catch(e) { console.log('R '+JSON.stringify({aside:'down',err:e.message})); tabs=null; }
if (tabs) for (const t of targets) {
  if (Date.now()-T0 > CAP) { console.log('R '+JSON.stringify({id:t.id,skipped:true})); continue; }
  const tab = findTab(tabs, t);
  if (!tab) { console.log('R '+JSON.stringify({id:t.id,gone:true})); continue; }
  const o={id:t.id,targetId:tab.targetId,url:tab.url,title:tab.title};
  try {
    const page = await T(attachBrowserTab(tab.targetId),5000);
    o.snap = await T(page.evaluate(async([mark,key])=>{
      const vis=e=>{const b=e.getBoundingClientRect();const s=getComputedStyle(e);return b.width>0&&b.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
      const cnt=w=>[...document.querySelectorAll('a,button,span')].filter(e=>e.children.length===0&&(e.textContent||'').trim()===w&&vis(e)).length;
      const dcnt=w=>[...document.querySelectorAll('a,button')].filter(e=>(e.textContent||'').trim()===w).length;
      const inputs=[...document.querySelectorAll('input,textarea,select')].filter(i=>i.type!=='hidden'&&vis(i)).slice(0,24).map(i=>({n:(i.name||i.id||'').slice(0,30),t:i.tagName==='INPUT'?i.type:i.tagName.toLowerCase(),filled:!!(i.value&&i.type!=='checkbox'&&i.type!=='radio'),ro:!!(i.readOnly||i.disabled)}));
      let file=null; const fi=[...document.querySelectorAll('input[type=file]')].find(i=>i.files&&i.files.length);
      if(fi){const f=fi.files[0];let n=0;try{n=(await f.arrayBuffer()).byteLength;}catch(e){}file={size:f.size,read:n,ok:f.size>0&&n>0};}
      // 🔐 표시: mark 가 글이면 붙이고, '--clear' 면 뗀다(mark-human-tab.sh 와 같은 꼴 「🔐 사유 · 원래 제목」)
      if(mark){const strip=s=>s.startsWith(key)?s.replace(new RegExp('^'+key+' [^·]* · '),''):s;const want=mark==='--clear'?strip(document.title):key+' '+mark.replace(/·/g,'/')+' · '+strip(document.title);if(document.title!==want)document.title=want;}
      return {body:(document.body.innerText||'').slice(0,1800),vis:{로그아웃:cnt('로그아웃'),로그인:cnt('로그인'),마이페이지:cnt('마이페이지')},dom:{로그아웃:dcnt('로그아웃'),로그인:dcnt('로그인')},inputs,file,title:document.title};
    },[t.mark,KEY]),8000);
  } catch(e){ o.err=e.message; }
  console.log('R '+JSON.stringify(o));
}`;
}

function readTabs(targets) {
  if (process.env.AUTHQ_FAKE_SNAPS) return { ok: true, rows: JSON.parse(readFileSync(process.env.AUTHQ_FAKE_SNAPS, 'utf8')) };
  const f = join(tmpdir(), `authq-read-${process.pid}.js`); writeFileSync(f, readCode(targets));
  // 잠금은 1분까지만 기다린다 — 그보다 오래 걸리면 이번 바퀴는 「못 봄」으로 적고 다음 바퀴에 다시 선다
  const useLock = !!LOCK && existsSync(LOCK);
  const cmd = useLock ? ['node', [LOCK, 'run', '--who', LOCK_WHO, '--wait', '1', '--', 'aside', 'repl', '--file', f]] : ['aside', ['repl', '--file', f]];
  const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8', timeout: 180_000, env: { ...process.env, ASIDE_WHO: LOCK_WHO } });
  try { unlinkSync(f); } catch {}
  const out = (r.stdout || '') + (r.stderr || '');
  const rows = out.split('\n').filter(l => l.startsWith('R ')).map(l => { try { return JSON.parse(l.slice(2)); } catch { return null; } }).filter(Boolean);
  if (r.status === 75 || /잠금 대기 시간 초과/.test(out)) return { ok: false, why: '잠금 대기(다른 레인이 Aside 를 쥐고 있음)' };
  if (rows.some(x => x.aside === 'down') || (!rows.length && /CDP|timeout|Could not connect/i.test(out))) return { ok: false, why: 'Aside 응답 없음(CDP 타임아웃) — 앱 확인 필요' };
  if (!rows.length) return { ok: false, why: '읽기 실패: ' + mask(out).slice(0, 120).replace(/\n/g, ' ') };
  return { ok: true, rows };
}

function evidence(it, row, res) {
  const f = join(ROOT, 'cap', `${it.id}-done.txt`);
  writeFileSync(f, `${it.id} ${it.service} 완료확인 ${nowIso()}\n탭 ${row.targetId} · ${mask(row.url)}\n신호: ${res.done.join(' + ')}\n화면 앞부분(가림):\n${mask(row.snap?.body || '').slice(0, 700)}\n`);
  return f;
}

// 🔐 표시는 큐 id 로 시작한다 — 같은 사이트 탭이 여럿이어도 사람이 사이드바에서 「A18」 로 찾는다(11-30 A18 「어느 탭인지 못 찾았다」).
// 끝난 건(완료확인·돌려줌·포기)은 표시를 뗀다 — 남은 🔐 가 다른 건의 탭과 헷갈리지 않게.
const FINISHED = ['verified', 'returned', 'abandoned'];
export function markFor(it) {
  if (FINISHED.includes(it.state)) return '--clear';
  const base = String(it.mark || it.service || '').replace(new RegExp('^' + it.id + '\\s+'), '');
  return `${it.id} ${base}`.trim();
}

// NICE·KMC·PASS 인증 창(자식)은 성공하면 스스로 닫힌다 — 「탭 없음」을 준비 깨짐으로 읽으면 성공을 실패로 알린다(11-30 칼리스).
// 자식 창이 사라지면 부모 탭(그 사이트)이 다음 단계로 갔는지 먼저 본다: 갔으면 완료확인 · 그대로면 만료 · 모르면 완료의심(레인이 사이트에서 확인).
export const WINDOW_TYPES = ['pass-nice', 'captcha-next'];
export function childGoneVerdict(it, parentRow) {
  const base = it.parent?.baselinePath;
  if (!it.parent?.targetId) return { verdict: 'suspected', done: [], expired: [], reason: '부모 탭이 등록되지 않음(add/ready 때 --parent <targetId>)' };
  if (!base) return { verdict: 'suspected', done: [], expired: [], reason: '부모 화면의 기준 주소를 못 봤음' };
  if (!parentRow || parentRow.gone || parentRow.err || !parentRow.url) return { verdict: 'suspected', done: [], expired: [], reason: '부모 탭을 읽지 못함' };
  const title = parentRow.snap?.title || parentRow.title || '';
  if (pathOf(parentRow.url) !== base) return { verdict: 'verified', done: ['인증 창 닫힘', '부모 화면이 다음 단계로 넘어감'], expired: [] };
  if (it.parent.baselineTitle && title && title !== it.parent.baselineTitle) return { verdict: 'suspected', done: [], expired: [], reason: '같은 주소에서 부모 화면 제목만 바뀜' };
  return { verdict: 'expired', done: [], expired: ['인증 창이 닫혔는데 부모 화면은 그대로'] };
}

export function cycle(now = new Date()) {
  const q0 = loadQueue();
  // 읽을 줄: 사람대기 · 만료(사람이 다시 했을 수 있음) · 표시를 떼야 하는 완료확인
  const targets = q0.items.filter(it => ['waiting_human', 'expired'].includes(it.state) || (FINISHED.includes(it.state) && !it.markCleared && (it.tab?.targetId || '').length >= 8))
    .map(it => ({ id: it.id, targetId: it.tab?.targetId || '', urlPrefix: it.tab?.urlPrefix || '', mark: markFor(it) }));
  // 인증 창(자식)을 쓰는 줄은 부모 탭도 같이 읽는다 — 표시(🔐)는 붙이지 않고 읽기만
  for (const it of q0.items) if (['waiting_human', 'expired'].includes(it.state) && (it.parent?.targetId || '').length >= 8) targets.push({ id: it.id + '#parent', targetId: it.parent.targetId, urlPrefix: '', mark: '' });
  const notes = [];
  if (targets.length) {
    const read = readTabs(targets);
    updateQueue(q => {
      if (!read.ok) { q.meta.lastReadFail = read.why; log('⚠ ' + read.why); return; }
      q.meta.lastRead = nowIso(); q.meta.lastReadFail = '';
      const parents = new Map(read.rows.filter(r => String(r.id).endsWith('#parent')).map(r => [String(r.id).replace('#parent', ''), r]));
      for (const row of read.rows) {
        if (String(row.id).endsWith('#parent')) continue;
        const it = q.items.find(x => x.id === row.id); if (!it || row.skipped) continue;
        if (FINISHED.includes(it.state)) { it.markCleared = true; continue; } // 표시를 뗐거나 탭이 이미 없다 — 더 안 본다
        if (!['waiting_human', 'expired'].includes(it.state)) continue; // 읽는 동안 레인이 ack·set 했음
        if (row.targetId && (it.tab.targetId || '').length < row.targetId.length && row.targetId.startsWith(it.tab.targetId)) it.tab.targetId = row.targetId; // 앞 8자로 넣은 id 를 전체 id 로
        if (row.url && !it.tab.urlPrefix) it.tab.urlPrefix = new URL(row.url).origin + '/';
        if (row.url) { it.tab.lastUrl = row.url; it.tab.lastTitle = (row.snap?.title || row.title || '').slice(0, 80); } // 플러그인 「탭 앞으로」가 Aside 잠금 없이 탭을 고르게
        const snap = { ...(row.snap || {}), url: row.url, gone: row.gone, err: row.err };
        if (!it.baselinePath && row.url) it.baselinePath = pathOf(row.url); // 사람대기로 처음 본 주소 = 기준
        let res = detect(snap, it);
        // 부모 탭 — 자식 창이 떠 있는 동안 처음 본 주소를 기준으로 삼는다
        const parentRow = parents.get(it.id);
        if (it.parent && !row.gone && parentRow && !parentRow.gone && parentRow.url && !it.parent.baselinePath) { it.parent.baselinePath = pathOf(parentRow.url); it.parent.baselineTitle = (parentRow.snap?.title || parentRow.title || '').slice(0, 60); }
        let evRow = row;
        if (row.gone && WINDOW_TYPES.includes(it.type)) {
          const g = childGoneVerdict(it, parentRow);
          res = { verdict: g.verdict, done: g.done, expired: g.expired, broken: [], reason: g.reason };
          if (g.verdict === 'verified') evRow = { ...(parentRow || {}), targetId: it.tab.targetId || '' };
        }
        it.prevCaptchaFilled = (row.snap?.inputs || []).some(i => /captcha|secur|보안|answer|kcaptcha|chkcode/i.test(i.n) && i.filled);
        if (it.signals?.done?.length) it.lastDone = it.signals.done; else if (!row.gone) it.lastDone = [];
        it.checkedAt = nowIso(); it.signals = row.gone && res.verdict !== 'verified' ? { ...(it.signals || {}), broken: res.broken } : { done: res.done, expired: res.expired, broken: res.broken };
        log(`${it.id} ${res.verdict} · 완료[${res.done.join(',')}] 만료[${res.expired.join(',')}] 깨짐[${res.broken.join(',')}] · ${mask(row.url || '').slice(0, 60)}`);
        if (res.verdict === 'verified') {
          const f = evidence(it, evRow, res);
          setState(it, 'verified', '신호 ' + res.done.join(' + '), 'watch'); it.note = '';
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} 인증 확인 · 탭 ${(evRow.targetId || '').slice(0, 8)} · 신호 ${res.done.join(' + ')} · 증거 ${f} — 이어서 진행하고 받으면 \`${CLI} ack ${it.id}\``));
        } else if (res.verdict === 'suspected' && !row.gone && res.reason) {
          // 한 화면에서 완료와 만료 신호가 같이 뜸 — 레인/사람이 사이트에서 확인
          setState(it, 'suspected', res.reason, 'watch'); it.note = `완료 의심 — ${res.reason}`;
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} 완료 의심 — ${res.reason}. 사이트에서 실제로 됐는지 직접 확인하고 됐으면 \`${CLI} ack ${it.id}\`, 아니면 \`${CLI} reopen ${it.id}\`(다시 하기 전에 꼭 확인 — 중복 제출 위험)`));
        } else if (res.verdict === 'suspected') {
          setState(it, 'suspected', `인증 창이 닫힘 — ${res.reason}`, 'watch'); it.note = `완료 의심 — 인증 창이 닫혔다(${res.reason})`;
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} 완료 의심 — 인증 창이 닫혔는데 ${res.reason}. NICE·KMC 창은 성공하면 스스로 닫힌다 — 사이트에서 가입·접수가 됐는지 직접 확인하고 됐으면 \`${CLI} ack ${it.id}\`, 아니면 \`${CLI} reopen ${it.id}\`(다시 채우기 전에 꼭 확인 — 중복 제출 위험)`));
        } else if (res.verdict === 'gone' && (it.signals?.done?.length || it.lastDone?.length)) {
          const seen = (it.lastDone || it.signals.done).join(' + ');
          setState(it, 'suspected', `완료 신호(${seen}) 뒤 탭 닫힘`, 'watch'); it.note = `완료 의심 — 완료 신호(${seen}) 뒤 탭 닫힘`;
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} 완료 의심 — 완료 신호(${seen})를 본 뒤 탭이 닫혔다. 사이트에서 끝났는지 직접 확인하고 끝났으면 \`${CLI} ack ${it.id}\`, 아니면 \`${CLI} reopen ${it.id}\`. 다시 채우기 전에 꼭 확인(중복 제출 위험)`));
        } else if (res.verdict === 'broken' || res.verdict === 'gone') {
          const why = res.verdict === 'gone' ? '탭 없음' : res.broken.join(' · ');
          setState(it, 'preparing', '준비 깨짐: ' + why, 'watch'); it.note = '준비 깨짐: ' + why;
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} 준비 깨짐(${why}) — 사람에게서 내렸음. 다시 준비하고 \`${CLI} ready ${it.id}\``));
        } else if (res.verdict === 'expired' && it.state !== 'expired') {
          it.refreshCount = (it.refreshCount || 0) + 1;
          const give = it.refreshCount > MAX_REFRESH;
          const why = res.expired.join(' · ');
          setState(it, give ? 'abandoned' : 'expired', `만료(${why}) ${it.refreshCount}회${give ? ' — 포기 후보' : ''}`, 'watch');
          it.note = it.noRefresh ? `만료(${why}) · 새로고침 금지 — 원래 레인이 다시 채움` : `만료(${why})`;
          notes.push(() => tell(it.lane, `[authq] ${it.id} ${it.service} ${give ? `새로고침 ${MAX_REFRESH}회 넘음 — 포기 후보, 운영자와 정할 것` : `만료(${why}) — 다시 준비하고 \`${CLI} ready ${it.id}\``}`));
        } else if (res.verdict === 'waiting' && it.state === 'expired') {
          setState(it, 'waiting_human', '만료 화면에서 돌아옴', 'watch'); it.note = '';
        }
      }
    });
  }
  // 읽을 탭이 없는 바퀴도 「감시가 살아 있다」는 표시를 남긴다 — 안 그러면 큐 화면의 「마지막 읽기」가 몇 시간 전에 멈춰 감시가 죽은 것처럼 보인다(11-30 20:0x)
  if (!targets.length) updateQueue(q => { q.meta.lastRead = nowIso(); q.meta.lastReadFail = ''; q.meta.idle = true; });
  else updateQueue(q => { q.meta.idle = false; });
  // 사람 알림 — 지금 할 것만, 묶어서
  updateQueue(q => {
    const { now: todo } = humanNow(q, now);
    const h = now.getHours(), quiet = h >= 23 || h < 7;
    const due = todo.filter(it => {
      if (quiet && hoursLeft(it, now) > 6) return false;
      const last = it.notifiedAt ? new Date(it.notifiedAt).getTime() : 0;
      if (!last) return true;
      if (now - last < RENOTIFY_MS) return false;
      return hoursLeft(it, now) < 3 && !it.urgentNotified; // 마감 3시간 안은 한 번 더
    });
    if (due.length) {
      due.forEach(it => {
        if (it.otp && !it.notifiedAt) { const lane = it.lane, id = it.id, svc = it.service; notes.unshift(() => tell(lane, `[authq] ${id} 시작 — ${svc} 를 지금 사람에게 요청함(문자 인증번호가 곧 올 수 있음)`)); }
        if (it.notifiedAt) it.urgentNotified = true; it.notifiedAt = now.toISOString();
      });
      const first = due.slice().sort((a, b) => hoursLeft(a, now) - hoursLeft(b, now))[0];
      const msg = `인증 ${todo.length}건 — 가장 급한 것: ${first.service} 「${first.human}」(${first.deadline || '마감 없음'}) · 큐 화면 ${ROOT}/queue/queue.html · Aside 🔐 탭`;
      notes.push(() => inbox(msg));
    }
  });
  // 사람이 플러그인·CLI 로 남긴 새 의견 — 설정된 세션(feedbackTo)에 한 번 묶어 전달하고 읽음으로 표시
  try {
    const to = loadConfig().feedbackTo, { fresh, total } = unseenFeedback();
    if (to && fresh.length) {
      // 누가 남겼는지 그대로 적는다 — 플러그인(plugin)만 사람 의견이고, 그 밖은 터미널 명령으로 남긴 글이다(11-30 레인 글을 「사람이 남김」으로 잘못 전한 일)
      const who = f => f.from === 'plugin' ? '사람(플러그인)' : `CLI ${f.from || ''}`.trim(); // CLI 는 레인도 사람도 칠 수 있어 「레인」이라 단정하지 않는다
      const body = fresh.slice(0, 10).map(f => `- (${who(f)}) ${f.id ? '[' + f.id + '] ' : ''}${mask(f.text).slice(0, 300)}`).join('\n');
      notes.push(() => tell(to, `[authq 피드백] 새 의견 ${fresh.length}건\n${body}`));
      markFeedbackSeen(total);
    }
  } catch (e) { log('피드백 전달 실패: ' + e.message); }
  notes.forEach(fn => fn());
  return loadQueue();
}


// ================= 자동 시작 — 사람이 「시작」(go)을 누르면 감시기가 창을 찾아 채운다 =================
// 사람 결정(12-01): 「자동시작은 하는 걸로, 오류(정상 작동 X)면 로그 등 남도록」. 켜는 조건은 둘 — 신청서 정보 경로(`authq config profile <경로>`)가 지정돼 있고
// 사람이 그 건에 「시작」을 눌렀을 때(goAt). 미리 열거나 채우지 않는다. 한 번에 한 건만 — 두 창이 동시에 열리면 앞 창이 먼저 꺼진다.
// 실패하면 막지 않고 **남긴다**: runs/autofill.log(시각·단계·이유·가린 출력) + 큐 줄 메모(autoNote — 표에 보임) + 3번째 실패 때 담당 에이전트에 알림.
const FILL_SCRIPT = fileURLToPath(new URL('./authq-fill.mjs', import.meta.url));
const AUTOFILL_LOG = join(ROOT, 'runs', 'autofill.log');
const AUTO_MAX_TRIES = 3, AUTO_WAIT_TAB_MS = 90_000, WINDOW_ALIVE_MS = 6 * 60_000;
const alog = s => { appendFileSync(AUTOFILL_LOG, `${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${s}\n`); log('자동채움 ' + s); };
const FILL_EXIT = { 2: '이 창 종류는 아직 지원 안 함', 3: '신청서 정보가 모자람(성명·휴대폰·생년월일·성별 자리)', 4: 'Aside 응답 없음·창을 못 읽음', 5: '입력 뒤 되읽기가 달라 사람에게 안 넘김', 64: '인자 오류' };
const FATAL_EXIT = [2, 3, 64];   // 다시 해도 같다 — 시도를 소모하지 않고 이 건의 자동을 끈다

export function pickAutoFill(q, cfg) {
  if (!cfg.profile || cfg.autoFill === false) return null;
  const live = q.items.filter(it => it.live);
  // 앞 건의 창이 아직 살아 있으면(준비됨 6분 안) 기다린다 — 동시에 채우면 앞 창이 먼저 꺼진다
  if (live.some(it => it.state === 'waiting_human' && it.readyAt && Date.now() - new Date(it.readyAt) < WINDOW_ALIVE_MS)) return { hold: '앞 건이 인증 중(준비됨)' };
  const item = live.filter(it => it.state === 'preparing' && it.goAt && it.type === 'pass-nice' && !it.autoDone && !it.autoOff && (it.autoTries || 0) < AUTO_MAX_TRIES)
    .sort((a, b) => new Date(a.goAt) - new Date(b.goAt))[0];
  return item ? { item } : null;
}

// 열려 있는 NICE 창 후보 — Aside 의 탭 목록(읽기만)
export function findNiceTabs() {
  if (process.env.AUTHQ_FAKE_TABS) return JSON.parse(process.env.AUTHQ_FAKE_TABS);
  if (process.env.AUTHQ_FAKE_SNAPS) return [];
  const f = join(tmpdir(), `authq-tabs-${process.pid}.js`);
  writeFileSync(f, "const t = await listBrowserTabs(); for (const x of t) if (/nice\\.checkplus\\.co\\.kr/.test(x.url || '')) console.log('R ' + JSON.stringify({ targetId: x.targetId, url: x.url, title: (x.title || '').slice(0, 60) }));");
  try {
    const useLock = !!LOCK && existsSync(LOCK);
    const cmd = useLock ? ['node', [LOCK, 'run', '--who', LOCK_WHO, '--wait', '2', '--', 'aside', 'repl', '--file', f]] : ['aside', ['repl', '--file', f]];
    const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ASIDE_WHO: LOCK_WHO } });
    return ((r.stdout || '') + (r.stderr || '')).split('\n').filter(l => l.startsWith('R ')).map(l => { try { return JSON.parse(l.slice(2)); } catch { return null; } }).filter(Boolean);
  } finally { try { unlinkSync(f); } catch {} }
}
const realRunFill = (id, profile) => { const r = spawnSync(process.execPath, [FILL_SCRIPT, id, '--profile', profile, '--ready'], { encoding: 'utf8', timeout: 280_000, env: process.env }); return { status: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const realRunOpen = it => { const r = spawnSync('sh', ['-c', it.openCmd], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, AUTHQ_ID: it.id, AUTHQ_PARENT: it.parent?.targetId || '' } }); return { ok: r.status === 0, why: `종료 ${r.status}`, out: (r.stdout || '') + (r.stderr || '') }; };

// 한 건을 돌린다. 반환: null(할 일 없음) · {hold} · {wait} · {ok:true,id} · {ok:false,id,reason}
export function autoStart(deps = {}) {
  const d = { findTabs: findNiceTabs, runFill: realRunFill, runOpen: realRunOpen, now: () => Date.now(), ...deps };
  const cfg = loadConfig(), q = loadQueue();
  const pick = pickAutoFill(q, cfg);
  if (!pick) return null;
  if (pick.hold) return { hold: pick.hold };
  const it = pick.item, id = it.id;
  const fail = (reason, out = '', fatal = false) => {
    let tries = 0, lane = it.lane, tail = mask(String(out)).replace(/\s+/g, ' ').slice(-300);
    updateQueue(qq => { const x = qq.items.find(y => y.id === id); tries = x.autoTries || 0; if (fatal) { x.autoOff = true; } if (tries >= AUTO_MAX_TRIES) x.autoOff = true;
      x.autoNote = `자동 채움 실패(${fatal ? '재시도 안 함' : tries + '/' + AUTO_MAX_TRIES}): ${reason} — 로그 ${AUTOFILL_LOG}`; });
    alog(`${id} 실패 ${fatal ? '(치명)' : `${tries}/${AUTO_MAX_TRIES}`}: ${reason}${tail ? ' · 출력: ' + tail : ''}`);
    if (fatal || tries >= AUTO_MAX_TRIES) tellLane(lane, `[authq] ${id} 자동 채움이 안 됩니다 — ${reason}. 로그 ${AUTOFILL_LOG} · 수동으로: NICE 창에서 \`${CLI} fill ${id} --profile <신청서 정보> --ready\` 또는 직접 채우고 \`${CLI} ready ${id}\``);
    return { ok: false, id, reason };
  };
  // ① 창을 여는 명령(있으면 한 번)
  if (it.openCmd && !it.openedAt) {
    const r = d.runOpen(it);
    alog(`${id} 창 열기 명령 ${r.ok ? '실행' : '실패(' + r.why + ')'}`);
    if (!r.ok) { updateQueue(qq => { const x = qq.items.find(y => y.id === id); x.autoTries = (x.autoTries || 0) + 1; }); return fail('창 열기 명령 실패: ' + r.why, r.out); }
    updateQueue(qq => { qq.items.find(y => y.id === id).openedAt = nowIso(); });
  }
  // ② NICE 창 찾기 — 다른 건이 이미 쓰는 창은 뺀다. 아직 안 떴으면 90초까지는 시도를 쓰지 않고 기다린다
  const claimed = new Set(q.items.filter(x => x.id !== id && !['returned', 'abandoned'].includes(x.state)).map(x => (x.tab?.targetId || '').slice(0, 8)).filter(Boolean));
  const own = (it.tab?.targetId || '').length >= 8 ? it.tab.targetId : '';
  const tabs = d.findTabs();
  let tabId = own && tabs.some(t => t.targetId.startsWith(own)) ? own : '';
  if (!tabId) {
    const cand = tabs.filter(t => !claimed.has(t.targetId.slice(0, 8)));
    if (cand.length === 1) tabId = cand[0].targetId;
    else if (cand.length > 1) { updateQueue(qq => { qq.items.find(y => y.id === id).autoTries = (qq.items.find(y => y.id === id).autoTries || 0) + 1; }); return fail(`NICE 창이 ${cand.length}개라 어느 것인지 모름 — authq set ${id} --tab <targetId> 로 알려 주세요`); }
    else if (d.now() - new Date(it.goAt) < AUTO_WAIT_TAB_MS) return { wait: 'NICE 창이 뜨기를 기다림' };
    else { updateQueue(qq => { qq.items.find(y => y.id === id).autoTries = (qq.items.find(y => y.id === id).autoTries || 0) + 1; }); return fail('NICE 창을 90초 안에 못 찾음(창을 여는 단계가 안 됐을 수 있음)'); }
  }
  updateQueue(qq => { const x = qq.items.find(y => y.id === id); x.tab.targetId = tabId; x.autoTries = (x.autoTries || 0) + 1; x.autoStartedAt = nowIso(); });
  alog(`${id} 시작 — 시도 ${(it.autoTries || 0) + 1}/${AUTO_MAX_TRIES} · 창 ${tabId.slice(0, 8)}`);
  // ③ 채우기(보안문자 앞까지) — authq fill --ready 가 맞으면 사람대기로 올린다
  const r = d.runFill(id, cfg.profile);
  if (r.status !== 0) return fail(FILL_EXIT[r.status] || `채우기 종료 ${r.status}`, r.out, FATAL_EXIT.includes(r.status));
  const after = loadQueue().items.find(y => y.id === id);
  if (after.state !== 'waiting_human') return fail('채움은 끝났지만 「준비됨」으로 올라가지 않음(보안문자 칸이 안 보임 등)', r.out);
  updateQueue(qq => { const x = qq.items.find(y => y.id === id); x.autoDone = true; x.autoNote = ''; });
  alog(`${id} 성공 — 보안문자 앞까지 채움 · 준비됨`);
  return { ok: true, id };
}

// 직접 실행할 때만 돈다(시험은 cycle 을 불러 쓴다)
const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  // 같은 큐에 감시기가 둘이면 같은 알림이 두 번 가고 서로 상태를 덮는다 — pid 파일로 하나만
  const PID = join(ROOT, 'runs', 'watch.pid');
  if (!ONCE && existsSync(PID)) {
    const old = Number(readFileSync(PID, 'utf8'));
    let alive = false; try { process.kill(old, 0); alive = true; } catch {}
    if (alive && old !== process.pid) { console.error(`감시기가 이미 돈다(pid ${old}) — 끝내려면 kill ${old}`); process.exit(3); }
  }
  if (!ONCE) writeFileSync(PID, String(process.pid));
  const t0 = Date.now();
  log(`감시 시작 pid ${process.pid}`);
  for (;;) {
    const q = cycle();
    try { const a = autoStart(); if (a?.hold) log('자동채움 대기 — ' + a.hold); else if (a?.wait) log('자동채움 대기 — ' + a.wait); }
    catch (e) { alog('자동 시작 처리 중 오류(감시는 계속): ' + String(e.stack || e.message).split('\n').slice(0, 3).join(' | ')); }
    if (ONCE) break;
    if ((Date.now() - t0) / 60_000 > MAX_MIN) { log('감시 끝(시간)'); break; }
    const fast = q.items.some(it => it.state === 'waiting_human' && (it.otp || /qr|captcha-next|pass/.test(it.type) || hoursLeft(it) < 24));
    spawnSync('sleep', [String(fast ? FAST_S : SLOW_S)]);
  }
}
