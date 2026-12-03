// authq-fill 시험 — 개인 값은 모두 가짜. 실제 Aside·실제 NICE 는 건드리지 않는다(그 단계는 첫 실사례에서 확인).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadProfile, planNice, buildNiceCode, birth6, maskVal, parseResult } from './authq-fill.mjs';

const FAKE = new Map([['성명', '가짜이름'], ['휴대폰', '010-0000-1234'], ['생년월일', '900102 (1990-01-02, 만 36세)'], ['주민번호 뒤 첫 자리', '1']]);

test('생년월일 여러 꼴에서 6자리를 뽑는다', () => {
  assert.equal(birth6('900102'), '900102'); assert.equal(birth6('19900102'), '900102');
  assert.equal(birth6('900102 (1990-01-02, 만 36세)'), '900102'); assert.equal(birth6('1990-01-02'), '900102'); assert.equal(birth6('모름'), '');
});

test('계획 — 값이 모두 있으면 준비됨, 빠지면 이유를 낸다 · 통신사 기본 SK', () => {
  const p = planNice(FAKE); assert.equal(p.ready, true); assert.equal(p.values.carrier, 'SK'); assert.equal(p.values.phone, '01000001234');
  const bad = planNice(new Map([['성명', '가짜이름']])); assert.equal(bad.ready, false); assert.ok(bad.problems.length >= 3);
  assert.equal(planNice(FAKE, { carrier: 'kt' }).values.carrier, 'KT');
  assert.equal(planNice(FAKE, { carrier: '알뜰' }).ready, false);                                   // 알뜰폰은 아직 지원 안 함
});

test('가린 꼴 — 값이 그대로 나오지 않는다', () => {
  assert.doesNotMatch(maskVal('성명', '가짜이름'), /짜이름/); assert.equal(maskVal('휴대폰', '010-0000-1234'), '010-****-**34'); assert.equal(maskVal('주민번호 뒤 첫 자리', '1'), '*(가림)');
});

test('만든 코드 — 문법이 맞고, 보안문자 칸에는 쓰지 않는다(읽기만)', () => {
  const code = buildNiceCode(planNice(FAKE).values, 'ABCDEF12');
  const dir = mkdtempSync(join(tmpdir(), 'authq-fill-')); const f = join(dir, 'c.mjs'); writeFileSync(f, code);
  assert.equal(spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' }).status, 0);
  // captchaAnswer 는 있는지 읽는 곳 하나뿐 — fill·pressSequentially·click 대상이 아니다
  const uses = code.split('\n').filter(l => /captchaAnswer/.test(l));
  assert.ok(uses.length >= 1 && uses.every(l => !/\.fill\(|pressSequentially|\.click\(|\.type\(/.test(l)), uses.join('\n'));
  assert.doesNotMatch(code, /locator\([^)]*captcha[^)]*\)\.(fill|pressSequentially|click)/i);
  assert.match(code, /#telcom/);                                                                     // 통신사 단계가 있다
});

test('프로필 읽기 — 마크다운 표와 JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'authq-prof-'));
  const md = join(dir, 'p.md'); writeFileSync(md, '| 칸 | 값 |\n|---|---|\n| 성명 | 가짜이름 |\n| 휴대폰 | 010-0000-1234 |\n');
  assert.equal(loadProfile(md).get('성명'), '가짜이름');
  const js = join(dir, 'p.json'); writeFileSync(js, JSON.stringify({ 성명: '가짜이름' })); assert.equal(loadProfile(js).get('성명'), '가짜이름');
  assert.equal(loadProfile(join(dir, 'none.md')).size, 0);
});

test('결과 해석 — 줄이 없으면 이유를 구분', () => {
  assert.deepEqual(parseResult('FILL_RESULT {"name":true}'), { name: true });
  assert.equal(parseResult("Could not connect to Aside at 127.0.0.1:21420").error, 'Aside 응답 없음');
  assert.equal(parseResult('').error, '읽기 결과 없음');
});

test('CLI — 프로필 없이는 거부 · --dry 는 가린 꼴만 보이고 Aside 를 안 부른다 · KMC 는 지원 안 함', () => {
  const dir = mkdtempSync(join(tmpdir(), 'authq-fillcli-'));
  const env = { ...process.env, AUTHQ_DIR: dir, AUTHQ_DRY: '1', PATH: '/nonexistent', HOME: dir };
  const q = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL('./authq.mjs', import.meta.url)), ...a], { encoding: 'utf8', env });
  q('add', '--service', 'PASS 건', '--type', 'pass-nice', '--no-parent-check', '--human', 'PASS', '--lane', 'oooo5555', '--tab', 'ABCDEF1234');
  assert.equal(q('fill', 'A01').status, 64);
  const pf = join(dir, 'p.json'); writeFileSync(pf, JSON.stringify({ 성명: '가짜이름', 휴대폰: '010-0000-1234', 생년월일: '900102', '주민번호 뒤 첫 자리': '1' }));
  const dry = q('fill', 'A01', '--profile', pf, '--dry');
  assert.equal(dry.status, 0); assert.match(dry.stdout, /통신사 SK/); assert.doesNotMatch(dry.stdout + dry.stderr, /가짜이름|01000001234|900102/);
  writeFileSync(pf, JSON.stringify({ 성명: '가짜이름' })); assert.equal(q('fill', 'A01', '--profile', pf, '--dry').status, 3);
});
