// 유형별 검사기 — 탭 한 장의 읽기 결과(snap)를 보고 완료 신호·만료 신호를 센다.
// 왜 기계가 세나: 사람 「했어」를 기다리면 늦고(사람이 말 안 할 때가 많다) 에이전트가 깨어나 판정하면 Aside 잠금 줄에서 몇 분 밀린다.
//   그래서 화면 글·주소·보이는 단추로 판정 규칙을 고정하고, **완료는 신호 2개 이상**일 때만 인정한다(하나만 맞으면 오판이 잦다).
// snap = { url, title, body(보이는 글 앞부분), vis:{로그아웃,로그인,마이페이지}, inputs:[{n,t,filled,ro}], file:{size,read,ok}|null, gone, err }
// item = 큐 한 줄(type · baselinePath · doneText · expireText …)

const pathOf = u => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u || ''; } };
const re = s => (s ? new RegExp(s, 'i') : null);
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
// 인증 창이 처음 본 그 회사 화면에 머물러 있나 — 기준 주소가 있으면 같은 호스트, 없으면 아는 인증 회사 호스트
const CERT_HOSTS = /(^|\.)(nice\.checkplus\.co\.kr|checkplus\.co\.kr|kmcert\.com|mobile-ok\.com|niceid\.co\.kr|passauth\.co\.kr|pass\.sktelecom\.com)$/i;
function certHostOk(snap, item) {
  const h = hostOf(snap.url);
  if (CERT_HOSTS.test(h)) return true;                                        // 아는 인증 회사 화면
  return !!item.baselinePath && h === item.baselinePath.split('/')[0];       // 모르는 회사면 처음 본 인증 창과 같은 호스트일 때만
}

// 모든 유형에 공통인 「준비가 깨졌다」 신호 — 사람에게 넘기기 전·감시 중 둘 다 본다
export function brokenSignals(snap) {
  const out = [];
  if (snap.gone) out.push('탭 없음');
  const b = snap.body || '';
  if (/페이지가 존재하지 않습니다|페이지를 찾을 수 없|404 Not Found|HTTP Status 500|Internal Server Error/i.test(b + ' ' + (snap.title || ''))) out.push('오류 페이지');
  if (snap.file && !snap.file.ok) out.push(`첨부 죽음(size=${snap.file.size},read=${snap.file.read})`);
  return out;
}

const TYPES = {
  // 카톡 QR 로그인 — 폰으로 스캔하면 대상 사이트로 돌아가 로그인 상태가 된다(농기평 11-30 실측)
  'qr-kakao': snap => ({
    done: [
      !/kauth\.kakao\.com|accounts\.kakao\.com/.test(snap.url || '') && '카카오 화면 벗어남',
      snap.vis?.로그아웃 > 0 && '로그아웃 보임',
      snap.vis?.로그인 === 0 && '로그인 단추 숨음',
      snap.dom?.로그아웃 > 0 && snap.dom?.로그인 === 0 && '로그아웃만 문서에 있음',
      /\d{1,2}:\d{2}\s*연장/.test(snap.body || '') && '세션 타이머',
    ],
    expired: [/남은 시간\s*0?0\s*:\s*00|0분\s*0?0초|QR코드가 만료|유효시간이 (지났|만료)/.test(snap.body || '') && 'QR 시간 끝'],
  }),
  // 네이버·카카오 비밀번호 로그인 — 사람이 비밀번호를 넣고 나면 대상 사이트가 로그인 상태
  'login-pw': snap => ({
    done: [
      !/nid\.naver\.com|accounts\.kakao\.com|kauth\.kakao\.com|\/log(i)?n|logn|login/i.test(snap.url || '') && '로그인 화면 벗어남',
      snap.vis?.로그아웃 > 0 && '로그아웃 보임',
      snap.vis?.마이페이지 > 0 && '마이페이지 보임',
      snap.dom?.로그아웃 > 0 && snap.dom?.로그인 === 0 && '로그아웃만 문서에 있음',
      snap.vis?.로그인 === 0 && '로그인 단추 숨음',
    ],
    expired: [/세션이 만료|다시 로그인/.test(snap.body || '') && '세션 만료'],
  }),
  // 설문 시작 앞 reCAPTCHA(KICJ surveys.kr) — 통과하면 문항 쪽(SQ1.asp)으로 넘어간다
  'recaptcha-start': snap => ({
    done: [
      /\/(SQ|Q)\d+[A-Z]?\.asp/i.test(snap.url || '') && '문항 쪽 주소',
      /\b\d{1,3}%/.test(snap.body || '') && '진행률 보임',
      (snap.inputs || []).some(i => i.t === 'radio' || i.t === 'checkbox' || i.t === 'textarea') && '문항 칸 보임',
    ],
    expired: [
      /URLError/i.test(snap.url || '') && 'URLError 주소',
      /정상적인 경로로 참여하지 않으셨습니다/.test(snap.body || '') && '경로 오류 문구',
    ],
  }),
  // NICE·KMC 보안문자 → 다음 — 사람이 보안문자를 넣고 「다음」을 누르면 인증번호 입력 단계가 된다.
  //   여기서 끝이다: 인증번호(문자)는 원래 레인이 별도 도구로 읽는다(3분 만료라 즉시 돌려줘야 함).
  'captcha-next': (snap, item) => {
    const b = snap.body || '';
    const inputs = snap.inputs || [];
    const captchaField = inputs.some(i => /captcha|secur|보안/i.test(i.n));
    // 인증번호를 넣을 칸 — 이름이 인증번호 칸이거나, 화면에 「인증번호」가 있고 빈 글 칸이 있다
    const otpField = inputs.some(i => /otp|auth.?(no|num|code)|cert.?(no|num|code)|sms.?(no|num|code)|인증/i.test(i.n) && !i.filled)
      || (/인증번호/.test(b) && inputs.some(i => /^(text|tel|number|password)$/.test(i.t) && !i.filled && !/captcha|secur|보안|search|keyword/i.test(i.n)));
    return {
      done: [
        !/보안문자/.test(b) && !captchaField && '보안문자 칸 사라짐',
        otpField && '인증번호 입력 칸',
        /(인증번호를?\s*(발송|전송)|문자를?\s*(발송|보냈))/.test(b) && '문자 발송 문구',
      ],
      expired: [
        /시간이?\s*초과|입력\s*시간이?\s*지났|만료되었습니다/.test(b) && '시간 초과',
        (/kmcisErr|\/error\//i.test(snap.url || '') || /요청 정보가 유효하지 않|유효하지 않은 (요청|접근)|잘못된 접근|세션이 (만료|종료)/.test(b)) && '인증 창 오류·세션 만료',
      ],
      // 인증 회사 화면에 머문 채 인증번호 칸이 떠야 한다 — 가입 사이트의 다음 단계 화면도 「인증번호」 글이 있다(11-30 A09 오탐: data.go.kr 4단계)
      require: certHostOk(snap, item) && otpField,
    };
  },
  // 사람은 보안문자 칸에 넣기만 하고, 누르기는 레인이 하는 경우 — 값은 읽지 않고 「채워졌나」만 본다.
  //   한 번 채워진 것만으로는 타자 중일 수 있어, 두 바퀴 연속 채워져 있어야 완료(prevCaptchaFilled 는 감시기가 넘긴다).
  'captcha-fill': (snap, item) => {
    const f = (snap.inputs || []).find(i => /captcha|secur|보안|answer|kcaptcha|chkcode/i.test(i.n));
    return {
      done: [f && f.filled && '보안문자 칸 채워짐', f && f.filled && item.prevCaptchaFilled && '두 바퀴 연속 채워짐'],
      expired: [/시간이?\s*초과|보안문자가 (틀|일치하지)/.test(snap.body || '') && '시간 초과·불일치'],
    };
  },
  // PASS·NICE 본인인증 창(가입 폼 쪽 탭을 본다) — 인증 창이 닫히고 폼에 이름·생년이 채워지거나 다음 단계로
  'pass-nice': (snap, item) => ({
    done: [
      item.baselinePath && pathOf(snap.url) !== item.baselinePath && '다음 단계 주소',
      (snap.inputs || []).some(i => /name|nm|birth|성명|이름/i.test(i.n) && i.filled && i.ro) && '이름·생년 채워짐(읽기 전용)',
      /본인인증(이|을)? ?완료|인증(이)? 완료되었|인증되었습니다/.test(snap.body || '') && '인증 완료 문구',
    ],
    expired: [/시간이?\s*초과|인증(이)? 실패/.test(snap.body || '') && '시간 초과·실패'],
  }),
  // 보안문자 → 「접수하기」가 곧 제출(nhis) — 사람이 누른다. 첨부 생존은 brokenSignals 가 본다.
  'captcha-submit': (snap, item) => ({
    done: [
      /접수\s*(가\s*)?(완료|되었|됐)|정상(적으)?로 접수|제출(이)? 완료/.test(snap.body || '') && '접수 완료 문구',
      item.baselinePath && pathOf(snap.url) !== item.baselinePath && !/agree/i.test(snap.url || '') && '완료 쪽 주소',
    ],
    // 새로고침되면 칸이 비고 동의 쪽으로 돌아간다 — 이 레인이 다시 채우지 않고 원래 레인에 알린다
    expired: [/agree/i.test(snap.url || '') && '동의 쪽으로 돌아감(칸 비었음)'],
  }),
};

// 유형이 모르는 사이트면 큐 줄의 doneText·expireText(정규식 글)로만 판정 — 완료는 글 + 주소 바뀜 2개
const GENERIC = (snap, item) => ({
  done: [
    re(item.doneText)?.test(snap.body || '') && '완료 문구',
    item.baselinePath && pathOf(snap.url) !== item.baselinePath && '주소 바뀜',
  ],
  expired: [re(item.expireText)?.test(snap.body || '') && '만료 문구'],
});

export const TYPE_NAMES = Object.keys(TYPES);
export const MIN_DONE_SIGNALS = 2;
const WEAK_DONE = new Set(['로그인 단추 숨음', '보안문자 칸 사라짐', '로그인 화면 벗어남', '카카오 화면 벗어남', '인증 창 닫힘']);
// 「있다」고 말하는 신호 — 로그인류 완료에는 이 중 하나가 꼭 있어야 한다
const POSITIVE = new Set(['로그아웃 보임', '마이페이지 보임', '세션 타이머', '로그아웃만 문서에 있음']);

export function detect(snap, item) {
  const broken = brokenSignals(snap);
  if (snap.gone || snap.err) return { verdict: snap.gone ? 'gone' : 'unread', done: [], expired: [], broken };
  const fn = TYPES[item.type] || GENERIC;
  const r = fn(snap, item);
  // 큐 줄에 사이트 전용 문구가 있으면 유형 신호에 더한다(유형 규칙을 사이트마다 고치지 않으려고)
  if (TYPES[item.type]) {
    if (item.doneText && re(item.doneText).test(snap.body || '')) r.done.push('완료 문구');
    if (item.expireText && re(item.expireText).test(snap.body || '')) r.expired.push('만료 문구');
  }
  const done = r.done.filter(Boolean), expired = r.expired.filter(Boolean);
  const needsPositive = item.type === 'login-pw' || item.type === 'qr-kakao';
  const positive = done.some(s => POSITIVE.has(s));
  const enough = done.length >= MIN_DONE_SIGNALS && (!needsPositive || positive) && (r.require === undefined || r.require);
  // 완료 신호와 만료 신호가 같이 뜨면 어느 쪽도 믿지 않는다 — 만료로 뒤집으면 성공한 건을 다시 하게 한다(A11 nhis 접수 성공 · A21 QR 화면에 「로그인」 단추가 없어 「단추 숨음」이 늘 참)
  // 단, 「로그인 단추 숨음」·「보안문자 칸 사라짐」·「…화면 벗어남」은 QR·오류 화면에서도 늘 참이라 완료 신호로 세지 않는다 — 센 신호(로그아웃 보임·접수 완료·인증번호 칸 …)가 있을 때만 충돌이다.
  const conflict = expired.length > 0 && done.some(sig => !WEAK_DONE.has(sig));
  // 제출형(captcha-submit)은 만료 신호 단독도 만료로 단정하지 않는다 — 「동의 쪽으로 돌아감」은 실패에서도, 접수 직후 복귀에서도 나온다. 만료로 읽고 다시 채우면 중복 접수가 된다(A11 nhis: 같은 작품 2건).
  const submitExpiry = item.type === 'captcha-submit' && expired.length > 0 && !conflict;
  const verdict = broken.length ? 'broken' : (conflict || submitExpiry) ? 'suspected' : expired.length ? 'expired' : enough ? 'verified' : 'waiting';
  return { verdict, done, expired, broken, ...(conflict ? { reason: `완료 신호(${done.join(', ')})와 만료 신호(${expired.join(', ')})가 같이 뜸` } : submitExpiry ? { reason: `제출형 — 「${expired.join(', ')}」 단독은 실패와 접수 직후 복귀를 구분 못 함(다시 채우면 중복 접수)` } : {}) };
}

export { pathOf };
