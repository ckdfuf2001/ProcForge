# M16-0-spec — 할 일 UI 사양 (사양만, 제품 코드 변경 없음)

## §0 단계 0 실측 (파일:행)

### 단계 0 명령 출력 원문 (이 자리에서 실행)

```
(Get-PSDrive C).Free; Get-Date -Format o
26975780864
2026-12-01T10:03:18.6676083+09:00
git fetch origin; git rev-parse HEAD origin/master; git status --porcelain
0a64577427f91360a32976ebee9a056c23bc5c7f
0a64577427f91360a32976ebee9a056c23bc5c7f
```

- C: 여유 26,975,780,864B (약 25.1GiB, 8GB·10GB 모두 이상). HEAD=origin/master=기준 HEAD `0a64577`, `git status --porcelain` 출력 없음. 쓰기 확인: `write-check-ok M16-0` (임시 파일 기록→ 재읽기 MATCH → 삭제).
- CI `node scripts/ci-jobs.mjs 44680859905`: `run=44680859905 head=0a64577427f9 jobs=7 unique=7 success=7 digest=6a44dc9a4809`, `exit=0` (잡 7종 전부 success).

### ProcForge 실측

① computeNodeHash 입력 필드 — `packages/shared/src/schema.ts:426-434` 시그니처 `{goal, args?, constraints, dependsOn, map?, until?, stateWrites?}`, canonical은 `:435-446`에서 `goal·args·constraints·sorted dependsOn` + 정의된 경우에만 `map·until·stateWrites`, `:447`에서 sha256 앞 16 hex. 노드 스키마는 `schema.ts:273-339`. 새 필드를 NodeSchema에 넣어도 canonical에 안 넣으면 **hash는 바뀌지 않는다** (반대로 `computeNodeHash` 입력·canonical에 넣으면 바뀐다). 승인 고정은 `packages/local/src/services/approvals.ts:116,554`가 같은 함수를 재계산에 쓰므로, hash 제외 필드는 재승인 대상이 아니다.

② 승인 대기 경로 — `packages/local/src/app/app.ts:4305` `private async driveRun(runId, procedure)`가 `need_generated/need_approval` 분기(`:4334-4343`)에서 로그 후 `this.waitingRuns.add(runId)`(`:4349`). 재개는 `app.ts:4569` `private resumeRunIfWaiting(runId, procedure)` — 디스크 상태 확인(`:4572-4574`), `waitingRuns.delete`(`:4575`), `status:"running"/waiting:undefined` 기록(`:4581-4586`), `driveRun` 재호출(`:4593`). 값/승인 공급은 `app.ts:4881` `runSupply`(need_approval 분기 `:4901-4911`)와 `app.ts:4946` `runApprove`(`:4988`에서 재개). UI는 `app.ts:2759` `uiApprove`(`:2845` 재개), `app.ts:2860` `uiRunApprove`(`:2911` runApprove 위임), 대기 run 조회 `app.ts:2923` `waitingRunBySession`, 해제 `app.ts:4416` `releaseRun`. human 대기에 **곧바로 재사용 가능한 골격**이지만 그대로는 부족하다: 승인은 `approvedNodeIds`·`approvalHash`·`expectedRevision`에 묶여 있고(`:2787,2896`, ui-server `:644-666`) 재개가 `runApprove/runSupply`로 한정돼 있다. 텍스트 피드백을 저장하려면 새 `feedback` 공급 경로와 대기 kinds 확장이 필요하다 (M16-2).

③ execNode 호출부와 기록 지점 — `packages/local/src/runner/run.ts:1064` `async function execNode(...)`. 호출부: 본문 `run.ts:539`(지시의 :537 부근), map `run.ts:1754`(:1721 부근), until `run.ts:2041`(:2008 부근). state 기록: `run.ts:725-745` `writeRunState(...)` (suspend 시), 구현 `packages/local/src/services/run-state.ts:97-100` `writeRunState` → `runStatePath` `run-state.ts:55-56` = `runs/<runId>/state.json`, 원자 기록은 `writeAtomicFile`. log 기록: `run.ts:1053` `appendRunLog(...)` (`recordCancelForced`), 구현 `packages/local/src/services/run-log.ts:23-38` `appendRunLog`의 `appendFileSync` `:37` → `runLogPath` `run-log.ts:18-19` = `runs/<runId>/log.ndjson`. App 측도 `app.ts:4336,4386` 등에서 같은 헬퍼를 쓴다.

④ 노드 종류 판별 필드 — `schema.ts:286` `kind: z.enum(["map","until"]).optional()` (map/until 전용), `schema.ts:283` `tool: ToolWithSchemaSchema.optional()` (MCP 도구 호출), `schema.ts:53-60` ArgSpec `kind:"script"` (스크립트 인자), `schema.ts:293` `sideEffect` (`"external"`이면 승인 게이트), `schema.ts:321-327` `approval` 기록. 실제 승인 판정은 `run.ts:1329-1332` (`mode==="live" && sideEffect==="external" && !approvedNodeIds.includes(n.id)`), 미승인 시 `run.ts:1351-1357` `detail:"need_approval"`. 즉 "script/tool/승인"은 단일 필드가 아니라 `tool` 유무 + args kind + sideEffect + 런타임 승인 집합의 조합이다. 담당자(tool/agent/human)는 이들과 **직교**하는 새 축으로 둔다.

⑤ ui-server 라우트 전체 (`packages/local/src/app/ui-server.ts`, `createServer` `:373`) — GET: `/`(`:398-399`), dist 정적(`:410-411`), `/api/store`(`:437`), `/api/sessions`(`:441`), `/api/pairings`(`:445`), `/api/procedures`(`:450`), `/api/procedures/progress`(`:456`), `/api/runs/active`(`:461`), `/api/procedures/similar`(`:465`), `/api/procedures/:name/lessons/refresh`(`:498-499`, POST), `/api/runs/:id`(`:507-508`), `/api/sessions/:sid/latest-run`·`/api/latest-run`(`:516-517`), `/api/sessions/:sid/nodes/:nid`(`:526-527`), `/api/sessions/:sid/nodes/:nid/approval`(`:544-547`), `/api/drafts/:id`(`:558-559`), `/api/guides/:id`(`:564-565`), `/api/sessions/:sid/decomposition-history`(`:570-573`), `/api/sessions/:sid/tree-at`(`:583-584`), `/api/sessions/:sid/nodes/:nid/artifacts/:aid/:index`(`:601-604`), `/api/runs/:id/stream`(`:898-899`), `/api/sessions/:sid/tree`(`:962-963`), `/api/sessions/:sid/event-log`(`:972-973`), `/api/sessions/:sid/events`(`:1007-1008`). POST: `/api/runs`(`:628,632`), `/api/runs/:id/cancel`·`/approve`(`:629,638-676`), `/api/sessions/:sid/nodes/:nid/approve`(`:678-705`), `/api/sessions/:sid/nodes/:nid/why`(`:707-710`), `/api/sessions/:sid/(preview-edit|advise-and-signal|edit-args|edit-node)`(`:735-747`), `/api/guides`(`:814`), `/api/guides/:id/(advance|cancel)`(`:831-832`), `/api/drafts`(`:860`), `/api/drafts/:id/apply`(`:881-882`). 토큰 검사 `:418`, Host/Origin `:431-433`. 현재 **GET /api/runs 목록은 없다** (GET은 `/api/runs/active`와 `/api/runs/:id`만) — §4의 `GET /api/runs?procedure=`는 신규다.
- RunPanel 상태(`packages/ui/src/RunPanel.tsx`): `procedures` `:35`, `procName` `:36`, `paramValues` `:37`, `runId` `:38`(+`runIdRef` `:41`, `procRef` `:42`), `active` `:52`, `info` `:53`, `log` `:54`, `live` `:55`, `error` `:58`, `busy` `:59`, `approval` `:60`. 실행 중 목록 폴링 `setInterval(refreshActive, 5000)` `:169-174`. 로그는 SSE `subscribeRunLog` `:122-133`. 현재 상태 문자열을 그대로 노출한다(`:296` `상태 {info.status}`, `:391` `r.status`) — `ready` 글자가 화면에 나올 수 있으므로 M16-4에서 7가지 라벨로 바꾼다.

⑥ 버전 — `packages/ui/package.json:18` react `^19.3.1`, `:19` react-dom `^19.3.1`, `:27` vite `^7.1.0`, `:25` `@vitejs/plugin-react ^4.7.0`, `:26` typescript `^5.6.2`. MCP 도구는 `packages/local/src/server.ts:58-80` `TOOL_NAMES` 21개 (이 개수 유지).

### opencode-webui 실측 (별도 clone, 읽기만: `C:\Users\oh\Documents\Default Project\opencode-webui`)

① `frontend/package.json:45` react `^19.1.1`, `:46` react-dom `^19.1.1`, `:80` vite `^7.1.7`, `:51` react-router-dom `^7.9.4`, `:69` `@vitejs/plugin-react ^5.0.4`. ProcForge와 major는 같다(React 19 / Vite 7), 마이너는 다르다 — 컴포넌트는 양쪽 교집합 API만 쓴다(가정, §5).

② 라우트 등록: `frontend/src/App.tsx:122-124` `BrowserRouter`, `:145-153` `<Routes>` 7개(`/`, `/search`, `/expose`, `/repos/:id`, `/repos/:id/sessions/:sessionId`, `/session/:sessionId`, `/edit/*`). 메뉴/헤더 버튼: `frontend/src/pages/Repos.tsx:28-74`(Workspace·Commands·Permissions·Settings), `frontend/src/components/navigation/NavigationTree.tsx:131-143`, 플로팅 메뉴 `frontend/src/components/html/HtmlViewerMenu.tsx:22,181-186`. ProcForge 메뉴는 `App.tsx:145-153`에 1개 라우트 추가 + `Repos.tsx:31-71`에 버튼 1개로 붙인다(M16-7, 이 저장소에서는 변경 없음).

③ 백엔드 Hono 등록: `backend/src/index.ts:150` `const app = new Hono()`, 라우트 마운트 `:314-345` (`app.route('/api/...')` 32개). `/api/procforge/*` 프록시를 이 목록에 1개 추가하면 된다(M16-7).

④ agent 목록 API **있음**: `backend/src/routes/registry.ts:363-389` `GET /api/registry` (`?directory=`·type 목록), `:391-409` `GET /api/registry/:type` (`type=agent` 허용 목록 `:396`). 파일 명칭은 `registry.ts:98-105`(복수 `agents/<name>.md`, 단수 `agent/<name>.md` 모두 인식)와 `:153`(`agents/${clean}.md`), `backend/src/services/run-version.ts:32-33,47-48`도 동일 경로를 본다. agent 어댑터(M16-6)는 이 API로 이름 목록을 받는다.

## §1 화면

- 상단 바: 작업(절차서) 선택, `[실행]`/`[취소]`, 진행률 막대(`done/leaves`, `%`), 실행 중인 run 전환(최대 3개, `MAX_CONCURRENT_RUNS` 재사용). run 전환은 현재 `activeRuns` 목록을 그대로 쓴다.
- 왼쪽 "작업" 탭: 다시 쓰는 작업(절차서) 목록, 마지막 결과, 재승인 필요 표시. 재승인 필요는 `computeNodeHash` 재계산 불일치로 판정하고, hash 제외 담당자 변경은 표시하지 않는다(§2).
- 왼쪽 "이력" 탭: 과거 run 목록. 클릭하면 그 run의 `state.json` + `log.ndjson`에서 재구성한 그때의 할 일 상태를 읽기 전용으로 보여준다(재실행 없음).
- 오른쪽 할 일 패널: 노드 = 할 일. 줄마다 담당(tool/agent/human), 상태 색, 경과 시간, 진행 1줄, 멈춤 의심 경고. 경과 시간은 `node_start` 시각에서 계산하고 `node_end`가 없으면 진행 중으로 표시한다.
- 할 일 상태 7가지와 화면 라벨: `ready`→**대기**, `running`→**실행 중**, `pass`→**통과**, `fail`→**실패**, `cancelled`→**취소**, `waiting`(사람 대기)→**사람 대기**, `stalled`(멈춤 의심)→**멈춤 의심**. `ready`라는 글자는 화면·ARIA·title 어디에도 노출하지 않는다(내부 값은 유지).
- 모바일 배치: 상단 바 → 왼쪽 탭(작업/이력) → 오른쪽 할 일 패널 순으로 **세로로 쌓는다**. 가로 스크롤·고정 폭 금지. CSS는 컴포넌트 범위로 한정하고 전역 CSS는 쓰지 않는다(§5).
- 실시간 갱신은 폴링이 기본이다(SSE는 기존 run log에만 유지, 새 화면은 폴링).

## §2 담당자 모델

- 저장 위치 2안:
  - (a) `procedure.json` 노드 필드 `assignee` 추가. §0① 실측상 `computeNodeHash` canonical에 없으므로 **hash 불변·재승인 불필요**. 단 노드 스키마(`schema.ts:273`)와 import/export 경로를 함께 고쳐야 하고, 절차서 파일 자체가 바뀐다.
  - (b) `procedures/<name>/assignees.json` 별도 파일 `{ "<nodeId>": { "kind": "tool|agent|human", "name"?: string } }`. procedure.json은 바이트 단위로 그대로이므로 hash·승인·재녹화에 영향 0. 노드 삭제 시 항목 정리 규칙만 필요하다.
  - 권장: **(b)**. 하위 호환(파일 없음=전부 tool)이 자명하고, §0③의 hash 재계산 지점을 건드리지 않는다.
- 기본값: 담당자 정보가 없으면 전부 `tool`로 간주한다. 기존 절차서는 아무것도 바꾸지 않아도 현 동작(script/MCP 도구)이 유지된다. `agent`는 이름만 저장하고 실제 호출은 M16-6 어댑터(opencode serve)가 담당하며, 이전 배치에서는 인터페이스만 둔다.
- human 대기/제출 흐름: 노드가 human이면 `driveRun`이 `need_approval`과 같은 방식으로 멈춘다(§0②의 `waitingRuns` + 재개 골격 재사용). 단 대기 kinds에 `need_human_feedback`를 추가하고, 화면 입력 영역에서 통과/반려/텍스트 피드백을 받는다. 제출은 새 `POST /api/runs/:id/nodes/:nodeId/feedback`으로 저장한 뒤 `resumeRunIfWaiting` 경로로 재개한다. 반려는 기존 `runApprove(approved:false)`처럼 run을 `cancelled`로 끝낸다. 피드백 텍스트는 `state.json`의 노드별 항목에 남기고, rerun 시 참조할 수 있게 한다.
- 피드백 성격 할 일 전환: UI에서 클릭 한 번으로 `tool ↔ human`을 토글한다. 토글은 기본적으로 **이번 실행만** 적용하고, "작업에 저장"을 명시했을 때만 (b)의 `assignees.json`에 기록한다.
- "이번 실행만 바꾸기"와 "작업에 저장" 구분:
  - 이번 실행만: `runs/<runId>/state.json` 안의 `assigneeOverrides`에 기록. 재실행·이력에는 영향 없음. hash/승인 불변.
  - 작업에 저장: `procedures/<name>/assignees.json`에 기록. 다음 실행부터 기본 적용. hash/승인 불변(§0①).
  - 두 값이 충돌하면 실행 중 override가 우선이고, 화면에 "이번 실행만" 배지를 표시한다.

## §3 실시간 기록 2안

- (a) `log.ndjson`에 `node_start`/`node_end` 줄 추가. §0③의 `appendRunLog`(`run-log.ts:23-38`)만 재사용하면 되고 state 스키마·원자 쓰기 경로(`run-state.ts:97-100`)를 건드리지 않는다. append 전용이라 동시 쓰기·재시작에 강하고, 경과 시간·멈춤 감지에 적합하다. 단 GET 시 줄을 파싱해야 하고, 이력 재구성 시 시작/종료 짝을 맞춰야 한다.
- (b) `state.json`에 `current` 필드(노드별 startedAt/status) 추가. 한 파일에서 바로 읽어 GET이 단순하다. 단 상태 변경마다 전체 파일을 원자 재기록해야 해서 쓰기 빈도가 높고, §0③의 suspend/취소 기록과 경합 창이 생긴다.
- 권장: **(a)**. 로그를 원본으로 두고 `GET /api/runs/:id/nodes`가 파싱해 뷰를 만든다. `state.json`은 기존 역할(승인·suspend·최종 결과)만 유지한다. (b)는 캐시로만 둘 수는 있으나 원본으로 쓰지 않는다.

## §4 API 계약 초안 (이 배치는 초안만)

- `GET /api/procedures` — 기존(`ui-server.ts:450`) 재사용. 응답 행에 `lastResult`, `needsReapproval` 추가(담당자 변경은 제외).
- `GET /api/runs?procedure=<name>` — 신규. 과거 run 목록(이력 탭). `runId`, `status`, `startedAt`, `endedAt`, `summary` 반환.
- `GET /api/runs/:id/nodes` — 신규. §3(a)의 로그에서 노드별 `{nodeId, status(7종 중 내부값), assignee, startedAt, endedAt, progressLine, stalled}` 배열 반환. `ready` 문자열은 계약에 포함하되 화면 라벨은 §1 매핑을 쓴다.
- `POST /api/runs/:id/nodes/:nodeId/feedback` — 신규. `{decision:"pass"|"reject", text?:string, expectedRevision:number}` 입력. 저장 후 재개. `expectedRevision` 불일치 409는 기존 UI 쓰기 규칙(`ui-server.ts:743-745`) 재사용.
- `PUT /api/procedures/:name/assignees` — 신규. `{nodeId: {kind, name?}}` 전체 교체. "작업에 저장" 전용. "이번 실행만"은 `POST /api/runs/:id/nodes/:nodeId/assignee`로 override.
- 기존 `POST /api/runs`(실행), `POST /api/runs/:id/cancel`, `GET /api/runs/active`는 그대로 재사용한다. MCP 도구는 `server.ts:58-80`의 21개를 유지하고 새 도구를 만들지 않는다. 신규 env도 만들지 않는다.

## §5 webui 통합 조건 (M16-5 / M16-7)

- 화면 컴포넌트는 `apiBase` prop을 받는다. 단독 실행이면 `/api`, webui 안이면 `/api/procforge`. 절대 URL(호스트·스킴 포함)은 금지하고 모든 요청을 `apiBase` + 상대 경로로 만든다.
- webui 백엔드(Hono `backend/src/index.ts:150,314-345`)가 `/api/procforge/*`를 ProcForge ui-server로 전달하는 프록시를 추가한다(M16-7, webui 저장소 배치). 인증 헤더(`x-procforge-token`) 전달 규칙은 계약 테스트로 고정한다.
- 전역 CSS 금지. 스타일은 컴포넌트 범위(모듈 CSS 또는 범위 선택자)로 한정하고, 색·간격은 CSS 변수로 받는다. 모바일에서는 세로로 쌓는다(§1).
- React 버전: ProcForge `^19.3.1`, webui `^19.1.1` — 둘 다 React 19이므로 19.0 기준 API만 쓴다(§0⑥ / webui ①). Vite도 7 계열로 같다.
- 실시간 갱신은 폴링이 기본(권장 2~5초). 기존 `subscribeRunLog` SSE는 run log 화면에만 둔다.
- API 계약 문서 + 계약 테스트(응답 키·상태 라벨 7종·`apiBase` 조합·프록시 헤더)로 고정한다. 테스트는 §0의 기존 경로를 깨지 않아야 한다.

## §6 범위 밖 (각 1줄)

- 타임아웃 경로 grace 구현은 M15-0 사양만 있고 보류이며, 이 배치에서 제품 코드를 바꾸지 않는다.
- agent 실제 호출(opencode serve 어댑터)은 M16-6으로 미루고, 이 배치에서는 인터페이스와 이름 선택만 정의한다.
- webui 저장소의 프록시·메뉴 변경은 M16-7 배치에서 수행한다(이 저장소에서는 읽기만).
- Basic auth 1.18.18 미검증은 별도 건으로 둔다.
- 신규 env 및 MCP 도구 21개 변경은 판정자 승인 없이 하지 않는다.
- 기존 절차서(`procedures/**/procedure.json`) 내용 변경과 재승인은 하지 않는다.
- SSE 기반 실시간 전환과 이력 무한 보관은 하지 않는다(폴링·보존 개수는 판정 대기).
- `pf-*` 잔재, `opencode*`, `node-compile-cache` 정리는 이 배치 범위가 아니다.

## §7 판정 요청 (최대 3개)

1. 담당자 저장 위치는 권장안 (b) `procedures/<name>/assignees.json`으로 할지, (a) procedure.json 노드 필드(hash 제외)로 할지 확정해 주세요. (이번 실행만 override를 state.json에 두는 안도 함께 판정 바랍니다.)
2. 실시간 기록은 권장안 (a) `log.ndjson`의 `node_start`/`node_end` 줄로 할지, (b) `state.json`의 `current` 필드로 할지 확정해 주세요.
3. 이력 탭의 보존 개수를 몇 건으로 할지 정해 주세요(제안: 절차서당 최근 50건, run 디렉터리는 현행대로 유지).
