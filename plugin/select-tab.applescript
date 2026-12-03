-- 인증 탭을 앞으로 가져온다. 같은 주소 탭이 여럿이면(NICE 같은 인증 회사 화면은 주소가 같다) 제목(🔐 서비스 …)으로 좁힌다.
-- 인자: <주소> [제목] — 제목은 통째로 같거나(감시기가 읽은 제목), 비어 있지 않은 앞 40자가 같으면 맞는 것으로 본다.
-- 끝까지 하나로 안 좁혀지면 엉뚱한 탭을 앞으로 가져오지 않고 개수를 알리며 멈춘다.
on run argv
  if (count of argv) < 1 then error "Pass the tab URL (and optionally its title)"
  set targetURL to item 1 of argv
  set hint to ""
  if (count of argv) ≥ 2 then set hint to item 2 of argv
  tell application id "at.studio.AsideBrowser"
    set byUrl to {}
    repeat with browserWindow in windows
      set tabNumber to 0
      repeat with browserTab in tabs of browserWindow
        set tabNumber to tabNumber + 1
        if URL of browserTab is targetURL then set end of byUrl to {browserWindow, tabNumber, title of browserTab}
      end repeat
    end repeat
    set picked to byUrl
    if (count of byUrl) > 1 and hint is not "" then
      set prefix to text 1 thru (min(40, length of hint)) of hint
      set narrowed to {}
      repeat with c in byUrl
        set t to item 3 of c
        if t is hint or t starts with prefix then set end of narrowed to c
      end repeat
      set picked to narrowed
    end if
    if (count of picked) is not 1 then error "Expected one matching tab; found " & (count of picked) & " of " & (count of byUrl) & " with the same URL"
    set candidate to item 1 of picked
    set browserWindow to item 1 of candidate
    set active tab index of browserWindow to item 2 of candidate
    set index of browserWindow to 1
    set minimized of browserWindow to false
    activate
    return URL of active tab of browserWindow
  end tell
end run

on min(a, b)
  if a < b then return a
  return b
end min
