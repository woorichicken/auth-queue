# auth-queue — a human-auth queue for AI agents

**English** · [한국어](#한국어)

Browser agents regularly hit steps only a person can do — CAPTCHA, QR login, phone/PASS verification, a password.
Pinging the human from every agent separately means overlapping requests, late answers, and nobody knowing when a step is done.
`auth-queue` replaces that with **one queue**:

- **Agents** `authq add` a step (with the prepared browser tab), then `authq wait` / get a message when it is done.
- **A watcher** reads the waiting tabs (read-only) and decides *done / expired / broken* from per-type **screen signals — two or more must agree** — then tells the agent that owns the item.
- **The human** sees one table (a web page, or a [CLI Manager](https://github.com/woorichicken/CLI_manager) plugin tab): open the tab, **finish** an item instantly, leave a per-item **comment**, or send **feedback** about the system.

It never solves or types a CAPTCHA. A person always does that.

## Pieces

| Path | What |
|---|---|
| `scripts/authq.mjs` | CLI: `add · ready · go · finish · comment · status · wait · ack · reopen · feedback · config · set · list` |
| `scripts/authq-watch.mjs` | Watcher: reads tabs under one lock per cycle (≤20 s), judges, notifies |
| `scripts/authq-detect.mjs` | Per-type done/expired rules (`qr-kakao · login-pw · recaptcha-start · captcha-next · pass-nice · captcha-submit`) |
| `scripts/authq-lib.mjs` | Queue file (atomic writes), human page (`queue.html`), feedback file |
| `climanager-plugin.json` · `plugin/` | CLI Manager plugin (table view: open · finish · comment · feedback) — optional. The manifest sits at the repository root so CLI Manager can install it from GitHub |
| `SKILL.md` | Agent-skill description (Claude Code etc.) |

## Requirements

- Node.js 22 (no dependencies).
- A browser the watcher can read tabs from. The default reader is the [Aside](https://aside.com) CLI (`aside repl`); swap it by editing `readCode`/`readTabs` in `authq-watch.mjs`.
- Notifications default to CLI Manager's `clim send` / `clim inbox`; set `AUTHQ_SEND_CMD` / `AUTHQ_INBOX_CMD` to use your own command.
- If several agents share the browser, set `AUTHQ_ASIDE_LOCK` to a lock helper; otherwise the watcher reads without a lock.

## Quick start

```bash
git clone https://github.com/woorichicken/auth-queue ~/auth-queue && cd ~/auth-queue
alias authq='node ~/auth-queue/scripts/authq.mjs'          # data lives in ~/.climanager/auth-queue (AUTHQ_DIR to change)
authq add --service "My login" --type login-pw --human "log in" --lane agent-1 --tab <targetId> --ready
node scripts/authq-watch.mjs                               # keep running
authq wait A01                                             # 0 verified · 3 expired · 7 human says "now" · 8 human finished
```

PASS / phone verification windows die within minutes, so `pass-nice` items are *live*: the window is opened only after the human says "now" (`authq go A01`).

## CLI Manager plugin

CLI Manager 1.40 or later: **Settings › Plugins › GitHub** → `woorichicken/auth-queue`. The install dialog pins one commit and shows what the plugin may reach; nothing is kept until you approve.
The plugin only reads the queue (`~/.climanager/auth-queue`) and passes your clicks (open · finish · comment) to `authq`. Run the watcher yourself as above.

## Tests

```bash
node --test scripts/*.test.mjs plugin/server.test.mjs
```

The detector tests use screen reads captured from real sites (values only, no personal data); a few judgments are still synthetic and are marked as such in the tests.

## License

MIT

---

## 한국어

AI 에이전트가 브라우저를 다루다 보면 사람만 할 수 있는 단계(CAPTCHA·QR 로그인·휴대폰/PASS 본인인증·비밀번호)를 만납니다.
에이전트마다 따로 사람을 부르면 요청이 겹치고, 늦고, 끝났는지 아무도 모릅니다. `auth-queue` 는 이를 **큐 하나**로 바꿉니다.

- **에이전트**: `authq add` 로 넣고(준비한 탭 포함) `authq wait` 하거나 끝났다는 메시지를 받습니다.
- **감시기**: 기다리는 탭을 읽기만 해서 유형별 **화면 신호 2개 이상**으로 완료·만료·준비 깨짐을 판정하고 담당 에이전트에 알립니다.
- **사람**: 표 하나(웹 페이지 또는 CLI Manager 플러그인 탭)에서 탭 열기 · **바로 끝내기** · 건마다 **코멘트** · 시스템에 대한 **의견**.

CAPTCHA 는 풀지도 입력하지도 않습니다 — 사람이 합니다. 사용법은 위 영어 표와 `SKILL.md` 를 보세요.

CLI Manager(1.40 이상)에서는 **Settings › Plugins › GitHub** 에 `woorichicken/auth-queue` 를 넣어 설치합니다. 설치 창이 커밋 하나를 고정하고, 승인하기 전에는 아무것도 남기지 않습니다.
