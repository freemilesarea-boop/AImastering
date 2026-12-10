# whats-new — 버전 간 변경점 안내서 (PDF)

`기능북`(scripts/feature-book)이 **앱 전체**를 훑는다면, 이것은 **한 버전에서
달라진 것**만 담습니다: 새 기능 · 편의기능 · 고친 것, 그리고 각각을 어떻게
쓰는지.

```
pnpm dev                                        # 또는 scripts/app-smoke/boot.sh
node scripts/whats-new/shots.mjs  <dir> 9333     # 실행 중인 앱을 찍는다
node scripts/whats-new/build.mjs  <dir> out.pdf  # HTML 로 엮어 PDF 로 찍는다
```

## 두 가지를 알고 쓰십시오

**한글 폰트가 없으면 모든 글자가 네모로 나옵니다.** 컨테이너를 새로 만들면
가장 먼저 사라지는 것이 이것입니다.

```
apt-get install -y fonts-noto-cjk && fc-cache -f
```

**쪽번호는 PDF 에서 읽습니다.** 브라우저에서 `getBoundingClientRect().top`
을 한 쪽 높이로 나누면 **화면 흐름**을 재게 되고, 거기에는 `break-before:
page` 가 없습니다. 강제 개행마다 실제 문서가 밀려서, 6쪽에 인쇄된 절을
목차가 3쪽이라고 가리켰습니다. 숫자가 줄지어 올라가니 맞아 보였습니다.
그래서 `build.mjs` 는 한 번 찍고 → `pdftotext` 로 쪽을 읽고 → 그 숫자로 다시
찍습니다. `poppler-utils` 가 필요합니다.

## 사진에 대한 규칙 하나

`shots.mjs` 는 셔터 전에 **앱이 실제로 어느 화면에 있는지 읽어서** 기록합니다.
`setPage` 는 거절할 수 있고, 스토어의 필드는 `page` 가 아니라 `currentPage`
입니다. 확인하지 않는 캡처는 **엉뚱한 화면에 맞는 캡션**을 달고 완벽해
보입니다 — 기능북이 그렇게 세 장을 내보낸 뒤에 알았습니다.

설정에 실패한 장면은 `shots.json` 에 `missing` 으로 남고, 안내서는 그 절을
**사진 없이** 인쇄합니다. 다른 화면을 빌려 쓰지 않습니다.

그리고 장면마다 화면을 비우고 시작합니다. 앱은 스크립트 실행 사이에도 살아
있어서, 앞서 열어 둔 메뉴가 다음 장면 위에 찍힌 적이 있습니다.

## PDF 는 저장소에 넣지 않습니다

3MB 쯤 되고 언제든 다시 만들 수 있으며, 다시 만드는 쪽이 저장해 두는 쪽보다
항상 맞습니다.
