#!/usr/bin/env node
// authq — 사람 인증 큐 CLI. 에이전트(레인)는 여기에 넣고, 여기서 상태를 확인한다. 사람은 queue/queue.html 을 본다.
//
//   (경로: node ~/.claude/skills/auth-queue/scripts/authq.mjs · 큐 자료 ~/.climanager/auth-queue · 바꾸려면 AUTHQ_DIR)
//   넣기   node authq.mjs add --service "공공데이터포털 가입" --type captcha-next --human "보안문자 입력 → 다음" \
//                 --lane lane-b --tab <targetId> [--url-prefix https://www.kmcert.com/] [--deadline "2026-12-01 12:00"] \
//                 [--otp] [--no-refresh] [--parent <사이트 탭 id>] [--done-text '정규식'] [--expire-text '정규식'] [--mark "🔐 제목에 붙일 글"] [--ready]
//   (인증 창이 따로 뜨는 유형 — pass-nice·captcha-next — 은 --parent <그 창을 연 사이트 탭 id> 를 같이 주면, 창이 성공해서 닫혀도 사이트 화면이 넘어갔는지로 완료를 판정한다)
//   준비끝 node authq.mjs ready <id> [--parent <id>]          # 사람 단계 바로 앞까지 채웠다 → 감시가 먼저 준비 검사(탭·오류 페이지·첨부) 후 사람대기
//   확인   node authq.mjs status <id> [--json]
//   기다림 node authq.mjs wait <id> [--timeout 900]   # 0 완료확인 · 3 만료/준비 깨짐(다시 준비) · 4 포기 · 5 시간 초과 · 6 완료 의심(사이트에서 직접 확인) · 7 사람이 지금 한다(--live: 창을 열고 ready)
//   받음   node authq.mjs ack <id>             # 레인이 이어받았다 → 돌려줌(끝)
//   끝냄   node authq.mjs finish <id> ["<코멘트>"]   # 사람이 이 건을 바로 끝낸다(이미 됐음·안 해도 됨 …) — 코멘트는 선택 · 레인에 알리고 wait 는 종료 8
//   코멘트 node authq.mjs comment <id> "<글>"          # 이 건에 붙이는 사람 메모(의견 feedback 과 별개 — 끝내지 않는다 · 빈 글이면 지움)
//   채움   node authq.mjs fill <id> --profile <신청서 정보> [--carrier SK|KT|LG] [--dry] [--ready]   # PASS(NICE) 창을 보안문자 앞까지 채움 — 보안문자·인증번호·다음은 사람
//   바로   node authq.mjs go <id>           # 사람이 「지금 한다」 — 시간제(--live) 줄의 레인에게 창을 열라고 알림(wait 종료 7)
//   의견   node authq.mjs feedback [text…] [--id A09] [--all] [--peek]   # 글이 있으면 남기고, 없으면 새 의견을 보여 준다
//   설정   node authq.mjs config feedback-to <세션 id8>   # 새 의견을 이 세션에 자동으로 전달
//          node authq.mjs config profile <신청서 정보 경로> · config auto-fill on|off   # 「시작」을 누르면 감시기가 NICE 창을 찾아 자동으로 채운다(profile 이 있어야 켜짐 · 실패는 runs/autofill.log)
//   다시   node authq.mjs reopen <id> [--ready] [--tab <새 id>] [--done-text …] [--expire-text …] [--note "…"]   # 인증 뒤 세션이 끝났다 → 같은 줄을 다시 사람에게(기록·횟수 이어감)
//   바꿈   node authq.mjs set <id> --state <상태> [--note "…"]   # 상태: preparing waiting_human expired verified returned abandoned
//          node authq.mjs set <id> --lane <세션 id8> [--tell] [--state …]   # 레인을 넘길 때 — 알림·wait 대상이 새 레인으로(상태는 그대로 · 기록에 「레인 바꿈」) · --tell 이면 새 레인에 한 줄 알림
//   목록   node authq.mjs list [--all]
// 완료의심(suspected) 줄은 ack(끝났음) 또는 reopen(안 끝났음)으로 닫는다.
// 유형: qr-kakao · login-pw · recaptcha-start · captcha-next · pass-nice · captcha-submit · (그 밖 이름 = doneText 로만 판정)
// CAPTCHA·보안문자는 사람이 넣는다 — 이 도구와 감시기는 읽기만 하고 그 칸을 건드리지 않는다.
import { spawnSync } from 'node:child_process';
import { updateQueue, loadQueue, nextId, setState, nowIso, hhmm, STATES, OPEN_STATES, QUEUE_FILE, CLI, tellLane, addFeedback, unseenFeedback, markFeedbackSeen, loadConfig, saveConfig } from './authq-lib.mjs';
import { TYPE_NAMES } from './authq-detect.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const flag = n => rest.includes('--' + n);
const opt = n => { const i = rest.indexOf('--' + n); return i >= 0 && rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : undefined; };
const arg0 = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
const die = (msg, code = 64) => { console.error(msg); process.exit(code); };
const who = process.env.AUTHQ_WHO || opt('by') || 'lane';

function find(q, id) { const it = q.items.find(x => x.id === id); if (!it) die('큐에 없는 id: ' + id, 2); return it; }
function line(it) { return `${it.id} · ${STATES[it.state]} · ${it.service} · ${it.human} · 마감 ${it.deadline || '-'} · 레인 ${it.lane} · 탭 ${it.tab?.targetId?.slice(0, 8) || '-'} · 확인 ${hhmm(it.checkedAt)}${it.signals?.done?.length ? ' · 신호 ' + it.signals.done.join('+') : ''}${it.note ? ' · ' + it.note : ''}${it.autoNote ? ' · ' + it.autoNote : ''}`; }

switch (cmd) {
  case 'add': {
    const service = opt('service'), type = opt('type'), human = opt('human'), lane = opt('lane');
    if (!service || !type || !human || !lane) die('add 에는 --service --type --human --lane 이 필요하다');
    // captcha-fill(사람은 넣기만, 누르기는 레인)은 꺼 둔다 — 운영자 결정 11-30: 보안 검증 단계는 「다음/접수」까지 사람 손에 통째로 둔다.
    //   사람 쪽 비용은 키 한 번이고, 이 규칙이 흐려지는 쪽이 더 비싸다. 사람이 뒤집으면 이 줄을 지운다.
    // 사람 확정 12-01: 성공하면 스스로 닫히는 인증 창(pass-nice·captcha-next)은 「닫힘」이 실패가 아니라 성공 후보다 — 부모(사이트) 탭 id 없이는 판정할 수 없어 등록을 거부한다.
    //   (--no-parent-check 는 시험·옛 줄 옮기기용 탈출구 — 쓰면 감시기가 닫힘을 모두 「완료의심」으로 돌린다)
    if (['pass-nice', 'captcha-next'].includes(type) && !opt('parent') && !flag('no-parent-check')) die(`${type} 은 --parent <인증 창을 연 사이트 탭 id> 가 필요하다 — NICE·KMC 창은 성공하면 스스로 닫혀서 부모 사이트 화면이 넘어갔는지로 판정한다(11-30 칼리스 오탐). 사이트 탭 id 는 Aside 탭 목록에서 찾는다`);
    if (type === 'captcha-fill') die('captcha-fill 은 꺼 둠(운영자 11-30) — 보안문자 뒤 「다음/접수」도 사람이 누른다. captcha-next 나 captcha-submit 을 쓴다');
    if (!TYPE_NAMES.includes(type) && !opt('done-text')) die(`모르는 유형 ${type} — 유형 ${TYPE_NAMES.join('·')} 중 하나이거나 --done-text 로 완료 문구를 줘야 한다`);
    const id = updateQueue(q => {
      const it = {
        id: nextId(q), service, type, human, lane, deadline: opt('deadline') || '',
        tab: { targetId: opt('tab') || '', urlPrefix: opt('url-prefix') || '' },
        otp: flag('otp'), noRefresh: flag('no-refresh'), live: flag('live') || (type === 'pass-nice' && !flag('no-live')), doneText: opt('done-text') || '', expireText: opt('expire-text') || '',
        mark: opt('mark') || `${service} ${human} ${opt('deadline') || ''}`.trim(), refreshCount: 0, createdAt: nowIso(), by: who,
        ...(opt('parent') ? { parent: { targetId: opt('parent'), baselinePath: '' } } : {}),
        ...(opt('open-cmd') ? { openCmd: opt('open-cmd') } : {}),
      };
      // 시간제(live)는 창을 미리 열어 두지 않는다 — 사람이 「지금」(go) 한 뒤에야 레인이 열고 ready
      const startReady = flag('ready') && !it.live;
      setState(it, startReady ? 'waiting_human' : 'preparing', it.live ? '등록(시간제 — 사람이 지금이라고 하면 창을 엶)' : '등록', who);
      q.items.push(it);
      return it.id;
    });
    console.log(`${id} 등록 · 확인: ${CLI} status ${id} · 기다리기: ${CLI} wait ${id}`);
    break;
  }
  case 'ready': {
    const id = arg0 || die('ready <id>');
    { const cur = find(loadQueue(), id);
      if (['pass-nice', 'captcha-next'].includes(cur.type) && !opt('parent') && !cur.parent?.targetId && !flag('no-parent-check')) die(`${cur.type} 은 부모 사이트 탭 id 가 필요하다 — \`${CLI} ready ${id} --parent <탭 id>\` (NICE·KMC 창은 성공하면 스스로 닫혀 부모 화면으로 판정한다)`); }
    updateQueue(q => {
      const it = find(q, id); if (opt('tab')) it.tab.targetId = opt('tab'); it.baselinePath = '';
      if (opt('parent')) it.parent = { targetId: opt('parent'), baselinePath: '' }; else if (it.parent) it.parent.baselinePath = '';
      // 「지금」(go)은 창을 여는 한 번의 신호다 — ready 로 쓰였으니 지운다. 안 지우면 나중에 다시 준비중이 됐을 때 wait 가 옛 신호로 바로 7 을 낸다(11-30 A15)
      if (it.goAt) { it.lastGoAt = it.goAt; delete it.goAt; }
      it.readyAt = nowIso();                                                       // 시간제 창의 남은 시간을 세는 기준
      setState(it, 'waiting_human', '준비 끝 — 감시가 준비 검사 뒤 사람에게', who);
    });
    if (!find(loadQueue(), id).tab?.targetId) console.error(`⚠ ${id} 에 탭 id 가 없다 — 감시도 「열기」도 못 한다. \`${CLI} ready ${id} --tab <targetId>\` 로 탭을 알려 주세요`);
    console.log(id + ' 사람대기로 · 감시 다음 바퀴에 준비 검사');
    break;
  }
  case 'status': {
    const it = find(loadQueue(), arg0 || die('status <id>'));
    console.log(flag('json') ? JSON.stringify(it, null, 2) : line(it));
    process.exit(it.finishedBy === 'human' && it.state === 'returned' ? 8 : it.state === 'verified' || it.state === 'returned' ? 0 : it.state === 'abandoned' ? 4 : it.state === 'expired' ? 3 : it.state === 'suspected' ? 6 : 1);
  }
  case 'wait': {
    const id = arg0 || die('wait <id>');
    const until = Date.now() + Number(opt('timeout') || 900) * 1000;
    let last = '';
    for (;;) {
      const it = find(loadQueue(), id);
      const l = line(it); if (l !== last) { console.log(new Date().toTimeString().slice(0, 8) + ' ' + l); last = l; }
      if (it.finishedBy === 'human' && it.state === 'returned') process.exit(8);   // 사람이 끝냄 — 인증 성공이 아닐 수 있어 0 과 구분한다
      if (it.state === 'verified' || it.state === 'returned') process.exit(0);
      if (it.state === 'expired' || (it.state === 'preparing' && it.note && /깨짐|탭 없음|오류/.test(it.note))) process.exit(3);
      if (it.state === 'abandoned') process.exit(4);
      if (it.live && it.goAt && it.state === 'preparing') process.exit(7);
      if (it.state === 'suspected') process.exit(6);
      if (Date.now() > until) process.exit(5);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  case 'fill': {
    const r = spawnSync(process.execPath, [new URL('./authq-fill.mjs', import.meta.url).pathname, ...rest], { stdio: 'inherit', env: process.env });
    process.exit(r.status ?? 1);
  }
  case 'go': {
    // 사람이 「지금 한다」 — PASS·문자 인증처럼 몇 분 안에 꺼지는 인증은 이때 레인이 창을 열고 ready 한다
    const id = arg0 || die('go <id>');
    let lane = '';
    updateQueue(q => { const it = find(q, id); lane = it.lane; it.goAt = nowIso(); it.note = '사람이 지금 한다고 함 — 창을 열고 ready'; if (it.state !== 'preparing') it.note += `(지금 상태 ${STATES[it.state]})`; setState(it, it.state, it.note, who); });
    const auto = !!loadConfig().profile && loadConfig().autoFill !== false;
    if (auto) { tellLane(lane, `[authq] ${id} 사람이 「시작」함 — 자동 채움이 켜져 있다: 인증 창(NICE)만 열면(또는 줄에 --open-cmd 가 있으면 감시기가 연다) 감시기가 찾아 보안문자 앞까지 채우고 「준비됨」으로 올린다. 실패하면 runs/autofill.log 에 남고 3번째에 알린다`); console.log(id + ' 레인에 알림(자동 채움 켜짐): ' + lane); break; }
    tellLane(lane, `[authq] ${id} 사람이 지금 한다고 함 — 창을 지금 열고(PASS·문자 인증은 몇 분 안에 꺼짐) NICE 창이 뜨면 \`${CLI} fill ${id} --profile <신청서 정보> --ready\`(보안문자 앞까지 채움) — 아니면 직접 채우고 \`${CLI} ready ${id}\` 하세요`);
    console.log(id + ' 레인에 알림: ' + lane);
    break;
  }
  case 'feedback': {
    const text = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--id'].includes(rest[i - 1]))).join(' ').trim();
    if (text) { const n = addFeedback({ text, id: opt('id') || '', from: process.env.AUTHQ_WHO || opt('by') || 'cli' }); console.log(`의견 ${n}번째로 남김`); break; }
    const { all, fresh, total } = unseenFeedback();
    const show = flag('all') ? all : fresh;
    show.forEach(f => console.log(`${(f.at || '').slice(11, 16)} ${f.id ? '[' + f.id + '] ' : ''}${f.text}  (${f.from})`));
    if (!show.length) console.log(flag('all') ? '의견 없음' : '새 의견 없음');
    if (!flag('peek') && !flag('all')) markFeedbackSeen(total);
    break;
  }
  case 'config': {
    const cfg = loadConfig();
    if (arg0 === 'feedback-to' && rest[1]) { saveConfig({ ...cfg, feedbackTo: rest[1] }); console.log('새 의견 전달 대상: ' + rest[1]); }
    else if (arg0 === 'profile' && rest[1]) { saveConfig({ ...cfg, profile: rest[1] }); console.log('신청서 정보 경로를 저장함(파일은 열지 않았다) — 「시작」을 누르면 감시기가 자동으로 채운다. 끄려면 config auto-fill off'); }
    else if (arg0 === 'auto-fill' && ['on', 'off'].includes(rest[1])) { saveConfig({ ...cfg, autoFill: rest[1] === 'on' }); console.log('자동 채움 ' + rest[1]); }
    else if (arg0 === 'show') console.log(JSON.stringify({ ...cfg, profile: cfg.profile ? '(경로 저장됨)' : undefined }, null, 2));
    else die('config feedback-to <세션 id8> | profile <경로> | auto-fill on|off | show');
    break;
  }
  case 'finish': {
    // (끝내기 확인 한 번은 사람 답이 없는 미정 — 12-01 A20 이 12초 만에 닫힌 사고 근거. 정해지면 이 자리에 --yes 를 둔다)
    // 사람이 이 건을 바로 끝낸다 — 「이미 됐음」「안 해도 됨」처럼 레인이 모르는 사정. 코멘트는 선택이다.
    // 코멘트는 이 건의 메모(humanComment)로만 남고 의견(feedback)과는 별개다. 큐 정본은 이 명령만 쓴다.
    const id = arg0 || die('finish <id> ["<코멘트>"]');
    const given = rest.filter((a, i) => i > 0 && !a.startsWith('--')).join(' ').trim().slice(0, 500);
    let lane = '', service = '', comment = '';
    updateQueue(q => {
      const it = find(q, id); lane = it.lane; service = it.service;
      if (given) it.humanComment = given; comment = it.humanComment || '';
      it.finishedBy = 'human'; it.note = '사람이 끝냄' + (comment ? ': ' + comment : '');
      setState(it, 'returned', it.note, 'human');
    });
    tellLane(lane, `[authq] ${id} ${service} 사람이 끝냄${comment ? ' — 「' + comment.slice(0, 200) + '」' : ''} — 더 기다리지 않아도 됨(\`authq wait\` 종료 8). 인증이 실제로 됐는지는 이어서 하는 일에서 확인`);
    console.log(id + ' 끝냄(레인에 알림)');
    break;
  }
  case 'comment': {
    const id = arg0 || die('comment <id> "<글>"');
    const text = rest.filter((a, i) => i > 0 && !a.startsWith('--')).join(' ').trim().slice(0, 500);
    updateQueue(q => { const it = find(q, id); it.humanComment = text; (it.history ||= []).push({ at: nowIso(), state: it.state, note: text ? '사람 코멘트: ' + text : '사람 코멘트 지움', by: 'human' }); });
    console.log(id + (text ? ' 코멘트 저장' : ' 코멘트 지움'));
    break;
  }
  case 'ack': {
    const id = arg0 || die('ack <id>');
    updateQueue(q => { const it = find(q, id); setState(it, 'returned', opt('note') || '레인이 받음', who); });
    console.log(id + ' 돌려줌(끝)');
    break;
  }
  case 'reopen': {
    // 사람이 인증했어도 사이트 세션은 나중에 끝난다(로그인 풀림·인증 창 만료). 새 줄을 만들지 않고 같은 줄을 되살린다 —
    // 몇 번째 인증인지(reopenCount)와 앞 기록이 남아야 「이 사이트는 세션이 짧다」를 알 수 있다.
    const id = arg0 || die('reopen <id>');
    updateQueue(q => {
      const it = find(q, id);
      if (opt('tab')) it.tab.targetId = opt('tab');
      if (opt('parent')) it.parent = { targetId: opt('parent'), baselinePath: '' }; else if (it.parent) it.parent.baselinePath = '';
      for (const k of ['done-text', 'expire-text']) if (opt(k) !== undefined) it[k === 'done-text' ? 'doneText' : 'expireText'] = opt(k);
      it.reopenCount = (it.reopenCount || 0) + 1; it.baselinePath = ''; it.markCleared = false; it.signals = {};
      if (it.goAt) { it.lastGoAt = it.goAt; delete it.goAt; }                      // 옛 「지금」 신호는 새 준비에 넘기지 않는다 — 시간제는 사람이 다시 「지금」을 눌러야 한다
      delete it.notifiedAt; delete it.urgentNotified;
      it.note = opt('note') || `세션 끝남 — ${it.reopenCount}번째 다시 인증`;
      setState(it, flag('ready') ? 'waiting_human' : 'preparing', it.note, who);
    });
    console.log(id + ' 다시 넣음' + (flag('ready') ? '(사람대기)' : '(준비중 — 다 채우면 ready)'));
    break;
  }
  case 'set': {
    // --lane: 레인을 넘길 때. 상태는 안 줘도 된다
    const id = arg0 || die('set <id> --state … | --lane <세션 id8>'); const st = opt('state'); const lane = opt('lane');
    if (st === undefined && lane === undefined) die('set 은 --state 나 --lane 중 하나가 필요');
    if (st !== undefined && !STATES[st]) die('상태는 ' + Object.keys(STATES).join(' · '));
    if (flag('lane') && !/^[A-Za-z0-9_-]{4,64}$/.test(lane ?? '')) die('--lane 은 세션 id(예: lane-b)');
    let fromLane = null;
    updateQueue(q => { const it = find(q, id);
      if (lane !== undefined && lane !== it.lane) { fromLane = it.lane; it.lane = lane; it.updatedAt = nowIso(); (it.history ||= []).push({ at: it.updatedAt, state: it.state, note: `레인 바꿈 ${fromLane} → ${lane}`, by: who }); }
      if (st === undefined) { if (opt('note') !== undefined) it.note = opt('note'); return; }
      if (opt('tab')) it.tab.targetId = opt('tab'); if (opt('parent')) it.parent = { targetId: opt('parent'), baselinePath: '' }; if (opt('open-cmd') !== undefined) it.openCmd = opt('open-cmd'); if (opt('retry-auto') !== undefined || flag('retry-auto')) { it.autoTries = 0; delete it.autoOff; delete it.autoNote; delete it.autoDone; } for (const k of ['done-text', 'expire-text']) if (opt(k) !== undefined) it[k === 'done-text' ? 'doneText' : 'expireText'] = opt(k); if (opt('note') !== undefined) it.note = opt('note'); setState(it, st, opt('note'), who); });
    if (lane !== undefined) console.log(id + (fromLane ? ` 레인 ${fromLane} → ${lane}` : ` 레인 그대로(${lane})`));
    if (fromLane && flag('tell')) tellLane(lane, `[authq] ${id} 를 이 세션이 이어받음(전 레인 ${fromLane}) — authq status ${id} · authq wait ${id}`);
    if (st !== undefined) console.log(id + ' → ' + STATES[st]);
    break;
  }
  case 'list': {
    const q = loadQueue();
    const items = flag('all') ? q.items : q.items.filter(it => OPEN_STATES.includes(it.state) || it.state === 'verified');
    console.log(`큐 ${QUEUE_FILE} · 감시 마지막 읽기 ${hhmm(q.meta?.lastRead)}${q.meta?.lastReadFail ? ' · ⚠ ' + q.meta.lastReadFail : ''}`);
    items.forEach(it => console.log(line(it)));
    break;
  }
  default:
    die('사용: authq add|ready|go|fill|finish|comment|status|wait|ack|reopen|feedback|config|set|list — 파일 머리 주석 참고');
}
