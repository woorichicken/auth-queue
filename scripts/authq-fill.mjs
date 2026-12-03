#!/usr/bin/env node
// authq-fill — PASS·휴대폰 인증 창(NICE)에 내 정보를 보안문자 칸 **앞까지** 채운다. 보안문자·인증번호·「다음」은 사람(또는 인증번호는 별도 도구)이 한다.
//
// 왜 스크립트인가: 11-30 까지는 담당 에이전트가 그때그때 일회용 코드로 채워서 창이 만료될 때마다 다시 짰다(통신사·약관·이름·생년·번호 — 매번 2~3분).
// 여기 한 곳에 올려 같은 순서·같은 되읽기 검사를 쓴다. 순서는 11-28~11-30 실제 NICE 화면에서 돌려 본 것이다(통신사 → 문자 인증 → 약관 → 이름 → 생년·성별 첫 자리 → 번호).
//
// 사용: authq fill <id> --profile <신청서 정보 파일> [--carrier SK|KT|LG] [--dry] [--ready]
//   --profile  「| 칸 | 값 |」 마크다운 표 또는 JSON({"성명":…}). 칸 이름: 성명 · 휴대폰 · 생년월일 · 주민번호 뒤 첫 자리 · (선택) 통신사.
//              기본 경로가 없다 — 개인 정보 파일을 이 도구가 스스로 열지 않는다. 호출하는 쪽이 경로를 준다(AUTHQ_PROFILE 환경변수도 된다).
//   --dry      Aside 를 부르지 않고 「무엇을 넣나·준비됐나」만 가린 꼴로 보여 준다.
//   --ready    다 채워지고 보안문자 칸이 보이면 큐 줄을 「사람대기」로 올린다(authq ready 와 같음).
// 값은 화면·로그·출력에 가린 꼴로만 나온다. 코드 파일은 0600 으로 만들었다가 바로 지운다.
// CAPTCHA·보안문자 자동 입력 금지 — 이 스크립트는 보안문자 칸을 읽기만 한다(있는지 확인).
import { readFileSync, writeFileSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadQueue, updateQueue, setState, CLI } from './authq-lib.mjs';

// ---------- 신청서 정보 ----------
export function loadProfile(file) {
  const map = new Map();
  if (!file || !existsSync(file)) return map;
  const text = readFileSync(file, 'utf8');
  if (text.trimStart().startsWith('{')) { for (const [k, v] of Object.entries(JSON.parse(text))) if (v) map.set(k, String(v)); return map; }
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) continue;
    const c = line.trim().replace(/^\||\|$/g, '').split('|').map(x => x.trim());
    if (c.length < 2 || /^-+$/.test(c[1].replace(/[:\s]/g, '')) || c[0] === '칸') continue;
    if (c[1]) map.set(c[0], c[1]);
  }
  return map;
}

// 가린 꼴 — 길이와 앞 한 글자만. 값 자체는 어디에도 찍지 않는다.
export const maskVal = (key, v) => !v ? '(없음)' : /주민|성별/.test(key) ? '*(가림)' : /휴대폰|전화/.test(key) ? `${v.replace(/\D/g, '').slice(0, 3)}-****-**${v.replace(/\D/g, '').slice(-2)}` : `${[...v][0]}${'*'.repeat(Math.max(1, Math.min(6, [...v].length - 1)))}(${[...v].length}자)`;

// 생년월일 칸은 「900102」·「19900102」·「900102 (1990-01-02, …)」 같은 여러 꼴로 적혀 있다 — YYYY-MM-DD 가 보이면 그것을 먼저 쓴다
export function birth6(raw) {
  const s = String(raw || '');
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[1].slice(2) + iso[2] + iso[3];
  const d = s.replace(/\D/g, '');
  if (d.length === 6) return d;
  if (d.length === 8) return d.slice(2);
  const lead6 = s.trim().match(/^(\d{6})(?!\d)/);
  return lead6 ? lead6[1] : '';
}

const CARRIER_ID = { SK: 'telcomSK', KT: 'telcomKT', LG: 'telcomLG' };   // 세 단추 모두 11-30 열린 NICE 메뉴 화면에서 읽어 확인(visible). SK 는 실제 클릭까지 해 본 흐름
export function planNice(profile, opts = {}) {
  const carrier = String(opts.carrier || profile.get('통신사') || 'SK').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  const v = {
    name: profile.get('성명') || '', phone: (profile.get('휴대폰') || '').replace(/\D/g, ''),
    birth6: birth6(profile.get('생년월일')), rrn1: (profile.get('주민번호 뒤 첫 자리') || '').replace(/\D/g, '').slice(0, 1), carrier,
  };
  const problems = [];
  if (!v.name) problems.push('성명 없음'); if (v.phone.length < 10) problems.push('휴대폰 형식을 모름');
  if (v.birth6.length !== 6) problems.push('생년월일 꼴을 모름'); if (v.rrn1.length !== 1) problems.push('주민번호 뒤 첫 자리 없음');
  if (!CARRIER_ID[carrier]) problems.push('통신사는 SK·KT·LG 중 하나(알뜰폰은 아직 지원 안 함)');
  return { values: v, problems, ready: problems.length === 0 };
}

// ---------- NICE 창에서 돌릴 코드 (aside repl) ----------
// 한 번 돌리면 화면 단계(통신사 → 이름 → 생년·번호)를 읽어 지금 단계부터 이어 간다 — 중간에 멈춘 창에서 다시 불러도 같은 결과.
export function buildNiceCode(v, tabId) {
  return `
const V = ${JSON.stringify(v)}, TAB = ${JSON.stringify(tabId)};
const sl = ms => new Promise(r => setTimeout(r, ms));
const vis = s => page.evaluate(q => { const e = document.querySelector(q); return !!(e && (e.offsetWidth || e.offsetHeight)); }, s);
const tabs = await listBrowserTabs();
const tab = tabs.find(t => t.targetId.startsWith(TAB));
if (!tab) { console.log('FILL_RESULT ' + JSON.stringify({ error: '탭 없음' })); }
else {
  await attachBrowserTab(tab.targetId);
  await page.evaluate(() => { window.alert = () => {}; window.confirm = () => true; });
  const steps = [];
  // ① 통신사 → 문자(SMS) 인증 → 약관 → 시작 (메뉴 화면일 때만)
  if (await vis('#telcom' + V.carrier)) {
    await page.locator('#telcom' + V.carrier).click(); await sl(2500); steps.push('carrier');
    const sms = await page.evaluate(() => { const el = [...document.querySelectorAll('button')].filter(e => /^문자\\(SMS\\) 인증/.test((e.innerText || '').trim()) && (e.offsetWidth || e.offsetHeight)).pop(); if (!el) return false; el.setAttribute('data-authq', 'sms'); return true; });
    if (sms) { await page.locator('[data-authq=sms]').first().click(); await sl(2000); steps.push('sms'); }
    if (await vis('label[for=mobileCertAgree]')) { await page.locator('label[for=mobileCertAgree]').click(); await sl(1200); steps.push('agree'); }
    if (await vis('#btnMobileCertStart')) { await page.locator('#btnMobileCertStart').click(); await sl(2500); steps.push('start'); }
  }
  // ② 이름 → 다음
  if (await vis('input[name=userName]') && !(await vis('input[name=myNum1]'))) {
    await page.locator('input[name=userName]').fill(V.name);
    if (await vis('#btnSubmit')) { await page.locator('#btnSubmit').click(); await sl(2200); steps.push('name'); }
  }
  // ③ 생년 6자리 · 성별 첫 자리 · 휴대폰 번호 — 사람처럼 한 글자씩(칸이 입력 이벤트로만 반응한다)
  if (await vis('input[name=myNum1]')) {
    await page.locator('input[name=myNum1]').pressSequentially(V.birth6, { delay: 50 });
    await page.locator('input[name=myNum2]').pressSequentially(V.rrn1, { delay: 50 }); await sl(1200);
    await page.locator('input[name=mobileNo]').pressSequentially(V.phone, { delay: 40 }); await sl(1200); steps.push('personal');
  }
  // 되읽기 — 값은 안 찍고 맞는지만. 보안문자 칸은 있는지만 본다(읽기 전용).
  const chk = await page.evaluate(([nm, b, r, h]) => { const g = n => { const e = document.querySelector('input[name=' + n + ']'); return e ? e.value : null; };
    return { name: g('userName') === nm, birth: g('myNum1') === b, rrn1: g('myNum2') === r, phone: g('mobileNo') === h,
      captchaVisible: !!(document.querySelector('input[name=captchaAnswer]') && document.querySelector('input[name=captchaAnswer]').offsetWidth), title: document.title.slice(0, 40) }; }, [V.name, V.birth6, V.rrn1, V.phone]);
  console.log('FILL_RESULT ' + JSON.stringify({ steps, ...chk }));
}`;
}

// ---------- 실행 ----------
const LOCK = process.env.AUTHQ_ASIDE_LOCK || '';
const LOCK_WHO = process.env.AUTHQ_LOCK_WHO || 'auth-queue';
function runAside(code) {
  const f = join(tmpdir(), `authq-fill-${process.pid}.js`);
  writeFileSync(f, code, { mode: 0o600 });                       // 개인 값이 든 코드 — 0600, 바로 지운다
  try {
    const useLock = !!LOCK && existsSync(LOCK);
    const cmd = useLock ? ['node', [LOCK, 'run', '--who', LOCK_WHO, '--wait', '3', '--', 'aside', 'repl', '--file', f]] : ['aside', ['repl', '--file', f]];
    const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, ASIDE_WHO: LOCK_WHO } });
    return (r.stdout || '') + (r.stderr || '');
  } finally { try { unlinkSync(f); } catch {} }
}

export function parseResult(out) {
  const line = String(out).split('\n').find(l => l.startsWith('FILL_RESULT '));
  if (line) { try { return JSON.parse(line.slice(12)); } catch {} }
  return { error: /Could not connect|CDP|timeout/i.test(out) ? 'Aside 응답 없음' : '읽기 결과 없음' };
}

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const id = args[0]; if (!id || id.startsWith('--')) { console.error('사용: authq fill <id> --profile <파일> [--carrier SK|KT|LG] [--dry] [--ready]'); process.exit(64); }
  const q = loadQueue(); const it = q.items.find(x => x.id === id); if (!it) { console.error('큐에 없는 id: ' + id); process.exit(2); }
  const file = opt('profile') || process.env.AUTHQ_PROFILE;
  if (!file) { console.error('신청서 정보 파일을 --profile 로 주세요(이 도구는 개인 정보 파일을 스스로 찾아 열지 않는다)'); process.exit(64); }
  const url = it.tab?.lastUrl || '';
  const provider = /kmcert\.com/.test(url) ? 'kmc' : 'nice';       // 주소를 모르면 NICE(가장 흔한 창)로 본다
  if (provider === 'kmc') { console.error('KMC 창 채우기는 아직 실화면 자료가 없어 지원하지 않는다 — 첫 사례에서 칸 이름을 읽어 더한다'); process.exit(2); }
  const plan = planNice(loadProfile(file), { carrier: opt('carrier') });
  console.log(`${id} NICE 채우기 계획 — 통신사 ${plan.values.carrier} · 이름 ${maskVal('성명', plan.values.name)} · 번호 ${maskVal('휴대폰', plan.values.phone)} · 생년 ${plan.values.birth6.length === 6 ? '6자리 OK' : '꼴 모름'} · 성별 자리 ${plan.values.rrn1 ? 'OK' : '없음'}`);
  if (!plan.ready) { console.error('준비 안 됨: ' + plan.problems.join(' · ')); process.exit(3); }
  if (args.includes('--dry')) { console.log('(--dry — Aside 를 부르지 않았다)'); process.exit(0); }
  if (!it.tab?.targetId) { console.error('큐 줄에 탭 id 가 없다 — authq set ' + id + ' --tab <targetId>'); process.exit(64); }
  const res = parseResult(runAside(buildNiceCode(plan.values, it.tab.targetId)));
  if (res.error) { console.error('못 채움: ' + res.error); process.exit(4); }
  const allOk = res.name && res.birth && res.rrn1 && res.phone;
  console.log(`되읽기: 이름 ${res.name ? 'OK' : '다름'} · 생년 ${res.birth ? 'OK' : '다름'} · 성별 ${res.rrn1 ? 'OK' : '다름'} · 번호 ${res.phone ? 'OK' : '다름'} · 보안문자 칸 ${res.captchaVisible ? '보임' : '안 보임'} · 단계 ${(res.steps || []).join('→') || '이미 입력 단계'}`);
  if (allOk && res.captchaVisible && args.includes('--ready')) { updateQueue(qq => { const x = qq.items.find(y => y.id === id); if (x.goAt) { x.lastGoAt = x.goAt; delete x.goAt; } x.readyAt = new Date().toISOString(); setState(x, 'waiting_human', '채움 끝 — 보안문자 앞까지(authq fill)', 'fill'); }); console.log(id + ' 사람대기로 올림'); }
  else if (!allOk) { console.error('일부 칸이 다르다 — 사람에게 넘기지 않는다(창이 바뀌었을 수 있음)'); process.exit(5); }
  else if (!res.captchaVisible) console.log(`보안문자 칸이 안 보인다 — 아직 그 단계가 아니면 다시 \`${CLI} fill ${id}\`, 이미 다음 화면이면 ready 는 직접`);
}
