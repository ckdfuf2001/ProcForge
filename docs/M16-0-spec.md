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

### M16-1 판정 반영 실측 (기준 HEAD `f6276cb`)

```
(Get-PSDrive C).Free; Get-Date -Format o
26369892352
2026-12-01T10:29:32.9927201+09:00
git fetch origin; git rev-parse HEAD origin/master; git status --porcelain
f6276cbc19f1b9f45e79ce99546b43a6371d3956
f6276cbc19f1b9f45e79ce99546b43a6371d3956
```
- `write-check-ok M16-1`. CI `node scripts/ci-jobs.mjs 46552677966`: `run=46552677966 head=f6276cbc19f1 jobs=7 unique=7 success=7 digest=82b97fa92410`, `exit=0`.
- `NodeResultStatus` 원문 `packages/local/src/runner/types.ts:52-62`는 `pass|fail|unverified|skipped|blocked|suspended|needs_reverify|cancelled` 8종. report.json 결과 push는 `packages/local/src/runner/run.ts:550` `results.push(r);`하고 `run.ts:673-688`이 `results`를 그대로 `report.json`에 쓴다. 따라서 화면 상태 8종에는 `skipped`→**건너뜀**이 포함된다.
- `appendRunLog` 줄 형식 원문 `packages/local/src/services/run-log.ts:37` `appendFileSync(runLogPath(procforgeDir, runId), \`${JSON.stringify(full)}\n\`, "utf8");`, 실제 줄 예 `{"seq":1,"at":"2026-11-06T23:13:12.350Z","level":"info","message":"실행 시작: dbg (phase:started)"}` (`F:\pf-tmp\dbg-run\.procforge\runs\22a60da3.../log.ndjson:1`). 호출 지점: `app.ts:3216,3320,3506,3525,3579,4336,4365,4386,4556,4588`, `services/accumulate.ts:164`, `runner/run.ts:1053`, 정의 `services/run-log.ts:23`.
- map/until 반복 id는 `run.ts:1700`과 `:1987`의 `const instanceId = \`${n.id}.${i + 1}\`;`, 결과 employ는 `run.ts:1768` `nodeId: instanceId`. 단 **실제 report.json에는 반복 id 줄이 없다**: `F:\pf-tmp\map-obs\pf-m55-Cr6iJd\.procforge\runs\64a1f361.../report.json:21-30`은 부모 `"nodeId": "1.2"`에 `"failedItems": [1]`, `"detail": "map policy all 실패: 1:c-v"`로 집계된다. 즉 지시의 "report.json에서 반복 id 1줄"은 실측과 맞지 않는다(오지시 가능성 보고). M16-1에서는 §0의 코드 상 id 형식을 로그 줄에 쓴다.

### ProcForge 실측

① computeNodeHash 입력 필드 — `packages/shared/src/schema.ts:426-434` 시그니처 `{goal, args?, constraints, dependsOn, map?, until?, stateWrites?}`, canonical은 `:435-446`에서 `goal·args·constraints·sorted dependsOn` + 정의된 경우에만 `map·until·stateWrites`, `:447`에서 sha256 앞 16 hex. 노드 스키마는 `schema.ts:273-339`. 새 필드를 NodeSchema에 넣어도 canonical에 안 넣으면 **hash는 바뀌지 않는다** (반대로 `computeNodeHash` 입력·canonical에 넣으면 바뀐다). 승인 고정은 `packages/local/src/services/approvals.ts:116,554`가 같은 함수를 재계산에 쓰므로, hash 제외 필드는 재승인 대상이 아니다.

② 승인 대기 경로 — `packages/local/src/app/app.ts:4305` `private async driveRun(runId, procedure)`가 `need_generated/need_approval` 분기(`:4334-4343`)에서 로그 후 `this.waitingRuns.add(runId)`(`:4349`). 재개는 `app.ts:4569` `private resumeRunIfWaiting(runId, procedure)` — 디스크 상태 확인(`:4572-4574`), `waitingRuns.delete`(`:4575`), `status:"running"/waiting:undefined` 기록(`:4581-4586`), `driveRun` 재호출(`:4593`). 값/승인 공급은 `app.ts:4881` `runSupply`(need_approval 분기 `:4901-4911`)와 `app.ts:4946` `runApprove`(`:4988`에서 재개). UI는 `app.ts:2759` `uiApprove`(`:2845` 재개), `app.ts:2860` `uiRunApprove`(`:2911` runApprove 위임), 대기 run 조회 `app.ts:2923` `waitingRunBySession`, 해제 `app.ts:4416` `releaseRun`. human 대기에 **곧바로 재사용 가능한 골격**이지만 그대로는 부족하다: 승인은 `approvedNodeIds`·`approvalHash`·`expectedRevision`에 묶여 있고(`:2787,2896`, ui-server `:644-666`) 재개가 `runApprove/runSupply`로 한정돼 있다. 텍스트 피드백을 저장하려면 새 `feedback` 공급 경로와 대기 kinds 확장이 필요하다 (M16-2).

③ execNode 호출부와 기록 지점 — `packages/local/src/runner/run.ts:1064` `async function execNode(...)`. 호출부: 본문 `run.ts:539`(지시의 :537 부근), map `run.ts:1754`(:1721 부근), until `run.ts:2041`(:2008 부근). state 기록: `run.ts:725-745` `writeRunState(...)` (suspend 시), 구현 `packages/local/src/services/run-state.ts:97-100` `writeRunState` → `runStatePath` `run-state.ts:55-56` = `runs/<runId>/state.json`, 원자 기록은 `writeAtomicFile`. log 기록: `run.ts:1053` `appendRunLog(...)` (`recordCancelForced`), 구현 `packages/local/src/services/run-log.ts:23-38` `appendRunLog`의 `appendFileSync` `:37` → `runLogPath` `run-log.ts:18-19` = `runs/<runId>/log.ndjson`. App 측도 `app.ts:4336,4386` 등에서 같은 헬퍼를 쓴다.

④ 노드 종류 판별 필드 — `schema.ts:286` `kind: z.enum(["map","until"]).optional()` (map/until 전용), `schema.ts:283` `tool: ToolWithSchemaSchema.optional()` (MCP 도구 호출), `schema.ts:53-60` ArgSpec `kind:"script"` (스크립트 인자), `schema.ts:293` `sideEffect` (`"external"`이면 승인 게이트), `schema.ts:321-327` `approval` 기록. 실제 승인 판정은 `run.ts:1329-1332` (`mode==="live" && sideEffect==="external" && !approvedNodeIds.includes(n.id)`), 미승인 시 `run.ts:1351-1357` `detail:"need_approval"`. 즉 "script/tool/승인"은 단일 필드가 아니라 `tool` 유무 + args kind + sideEffect + 런타임 승인 집합의 조합이다. 담당자(tool/agent/human)는 이들과 **직교**하는 새 축으로 둔다.

⑤ ui-server 라우트 전체 (`packages/local/src/app/ui-server.ts`, `createServer` `:373`) — GET: `/`(`:398-399`), dist 정적(`:410-411`), `/api/store`(`:437`), `/api/sessions`(`:441`), `/api/pairings`(`:445`), `/api/procedures`(`:450`), `/api/procedures/progress`(`:456`), `/api/runs/active`(`:461`), `/api/procedures/similar`(`:465`), `/api/procedures/:name/lessons/refresh`(`:498-499`, POST), `/api/runs/:id`(`:507-508`), `/api/sessions/:sid/latest-run`·`/api/latest-run`(`:516-517`), `/api/sessions/:sid/nodes/:nid`(`:526-527`), `/api/sessions/:sid/nodes/:nid/approval`(`:544-547`), `/api/drafts/:id`(`:558-559`), `/api/guides/:id`(`:564-565`), `/api/sessions/:sid/decomposition-history`(`:570-573`), `/api/sessions/:sid/tree-at`(`:583-584`), `/api/sessions/:sid/nodes/:nid/artifacts/:aid/:index`(`:601-604`), `/api/runs/:id/stream`(`:898-899`), `/api/sessions/:sid/tree`(`:962-963`), `/api/sessions/:sid/event-log`(`:972-973`), `/api/sessions/:sid/events`(`:1007-1008`). POST: `/api/runs`(`:628,632`), `/api/runs/:id/cancel`·`/approve`(`:629,638-676`), `/api/sessions/:sid/nodes/:nid/approve`(`:678-705`), `/api/sessions/:sid/nodes/:nid/why`(`:707-710`), `/api/sessions/:sid/(preview-edit|advise-and-signal|edit-args|edit-node)`(`:735-747`), `/api/guides`(`:814`), `/api/guides/:id/(advance|cancel)`(`:831-832`), `/api/drafts`(`:860`), `/api/drafts/:id/apply`(`:881-882`). 토큰 검사 `:418`, Host/Origin `:431-433`. 현재 **GET /api/runs 목록은 없다** (GET은 `/api/runs/active`와 `/api/runs/:id`만) — §4의 `GET /api/runs?procedure=`는 신규다.
- RunPanel 상태(`packages/ui/src/RunPanel.tsx`): `procedures` `:35`, `procName` `:36`, `paramValues` `:37`, `runId` `:38`(+`runIdRef` `:41`, `procRef` `:42`), `active` `:52`, `info` `:53`, `log` `:54`, `live` `:55`, `error` `:58`, `busy` `:59`, `approval` `:60`. 실행 중 목록 폴링 `setInterval(refreshActive, 5000)` `:169-174`. 로그는 SSE `subscribeRunLog` `:122-133`. 현재 상태 문자열을 그대로 노출한다(`:296` `상태 {info.status}`, `:391` `r.status`) — `ready` 글자가 화면에 나올 수 있으므로 M16-4에서 8가지 라벨로 바꾼다.

⑥ 버전 — `packages/ui/package.json:18` react `^19.3.1`, `:19` react-dom `^19.3.1`, `:27` vite `^7.1.0`, `:25` `@vitejs/plugin-react ^4.7.0`, `:26` typescript `^5.6.2`. MCP 도구는 `packages/local/src/server.ts:58-80` `TOOL_NAMES` 21개 (이 개수 유지).

### opencode-webui 실측 (별도 clone, 읽기만: `C:\Users\oh\Documents\Default Project\opencode-webui`)

① `frontend/package.json:45` react `^19.1.1`, `:46` react-dom `^19.1.1`, `:80` vite `^7.1.7`, `:51` react-router-dom `^7.9.4`, `:69` `@vitejs/plugin-react ^5.0.4`. ProcForge와 major는 같다(React 19 / Vite 7), 마이너는 다르다 — 컴포넌트는 양쪽 교집합 API만 쓴다(가정, §5).

② 라우트 등록: `frontend/src/App.tsx:122-124` `BrowserRouter`, `:145-153` `<Routes>` 7개(`/`, `/search`, `/expose`, `/repos/:id`, `/repos/:id/sessions/:sessionId`, `/session/:sessionId`, `/edit/*`). 메뉴/헤더 버튼: `frontend/src/pages/Repos.tsx:28-74`(Workspace·Commands·Permissions·Settings), `frontend/src/components/navigation/NavigationTree.tsx:131-143`, 플로팅 메뉴 `frontend/src/components/html/HtmlViewerMenu.tsx:22,181-186`. ProcForge 메뉴는 `App.tsx:145-153`에 1개 라우트 추가 + `Repos.tsx:31-71`에 버튼 1개로 붙인다(M16-7, 이 저장소에서는 변경 없음).

③ 백엔드 Hono 등록: `backend/src/index.ts:150` `const app = new Hono()`, 라우트 마운트 `:314-345` (`app.route('/api/...')` 32개). `/api/procforge/*` 프록시를 이 목록에 1개 추가하면 된다(M16-7).

④ agent 목록 API **있음**: `backend/src/routes/registry.ts:363-389` `GET /api/registry` (`?directory=`·type 목록), `:391-409` `GET /api/registry/:type` (`type=agent` 허용 목록 `:396`). 파일 명칭은 `registry.ts:98-105`(복수 `agents/<name>.md`, 단수 `agent/<name>.md` 모두 인식)와 `:153`(`agents/${clean}.md`), `backend/src/services/run-version.ts:32-33,47-48`도 동일 경로를 본다. agent 어댑터(M16-6)는 이 API로 이름 목록을 받는다.

## §1 화면

- 상단 바: 작업(절차서) 선택, `[실행]`/`[취소]`, 진행률 막대(`done/leaves`, `%`), 실행 중인 run 전환(최대 3개, `MAX_CONCURRENT_RUNS` 재사용). run 전환은 현재 `activeRuns` 목록을 그대로 쓴다.
- 왼쪽 "작업" 탭: 다시 쓰는 작업(절차서) 목록, 마지막 결과, 재승인 필요 표시. 재승인 필요는 `computeNodeHash` 재계산 불일치로 판정하고, hash 제외 담당자 변경은 표시하지 않는다(§2).
- 왼쪽 "이력" 탭: 과거 run 목록. 클릭하면 그 run의 `state.json` + `log.ndjson`에서 재구성한 그때의 할 일 상태를 읽기 전용으로 보여준다(재실행 없음). **M16 이전 run처럼 log에 `node_*` 줄이 없으면 `report.json`의 `results`로 대신 보여준다.**
- 오른쪽 할 일 패널: 노드 = 할 일. 줄마다 담당(tool/agent/human), 상태 색, 경과 시간, 진행 1줄, 멈춤 의심 경고. 경과 시간은 `node_start` 시각에서 계산하고 `node_end`가 없으면 진행 중으로 표시한다.
- 할 일 상태 **8가지**와 화면 라벨: `ready`→**대기**, `running`→**실행 중**, `pass`→**통과**, `fail`→**실패**, `cancelled`→**취소**, `waiting`(사람 대기)→**사람 대기**, `stalled`(멈춤 의심)→**멈춤 의심**, `skipped`→**건너뜀**. `skipped`는 `NodeResultStatus`(§0)에 원래 있던 값이다. `ready`라는 글자는 화면·ARIA·title 어디에도 노출하지 않는다(내부 값은 유지).
- `멈춤 의심`의 일반 판정 기준(임계 시간 등)은 M16-5로 미룬다. 이번 API의 `stalled`는 **기록 끊김**(실행 중이 아닌데 `node_start`만 있고 끝 줄이 없는 경우)에만 쓰고, 이유를 `기록 끊김`으로 붙인다.
- 모바일 배치: 상단 바 → 왼쪽 탭(작업/이력) → 오른쪽 할 일 패널 순으로 **세로로 쌓는다**. 가로 스크롤·고정 폭 금지. CSS는 컴포넌트 범위로 한정하고 전역 CSS는 쓰지 않는다(§5).
- 실시간 갱신은 폴링이 기본이다(SSE는 기존 run log에만 유지, 새 화면은 폴링).

## §2 담당자 모델

- **판정 확정**: 저장 위치는 (b) `procedures/<name>/assignees.json` `{ "<nodeId>": { "kind": "tool|agent|human", "name"?: string } }` 하나로 한다. procedure.json은 바이트 단위로 그대로이므로 hash·승인·재녹화에 영향 0(§0①). 노드 삭제 시 항목 정리 규칙만 필요하다. (a) node 필드 안은 채택하지 않는다.
- 기본값: 담당자 파일이 없거나 항목이 없으면 전부 `tool`로 간주한다. 기존 절차서는 아무것도 바꾸지 않아도 현 동작(script/MCP 도구)이 유지된다. `agent`는 이름만 저장하고 실제 호출은 M16-6 어댑터(opencode serve)가 담당하며, 이전 배치에서는 인터페이스만 둔다.
- human 허용 조건: human 할 일은 **다른 노드가 참조하지 않는 노드**(`dependsOn`에도, `$ref` 대상에도 아닌 노드)이면서 **map/until 바깥**에 있는 노드로만 허용한다. 조건을 어기면 검증 오류를 낸다(이유: tool이 실행되지 않으면 하류의 `$1.1.raw` 같은 참조가 깨진다).
- human 대기/제출 흐름: 노드가 human이면 `driveRun`이 `need_approval`과 같은 방식으로 멈춘다(§0②의 `waitingRuns` + `resumeRunIfWaiting` 골격 재사용). 대기 kinds에 `need_human_feedback`를 추가하고, 화면 입력 영역에서 통과/반려/텍스트 피드백을 받는다. 제출은 `POST /api/runs/:id/nodes/:nodeId/feedback`으로 저장한 뒤 `resumeRunIfWaiting` 경로로 재개한다.
- **반려는 취소가 아니다**: 사람이 반려하면 그 할 일을 `fail`로 기록하고 `detail`에 `사람 반려: <text>`를 넣는다. 그 결과 run은 `failed`가 된다. M13의 `cancelled`는 "사용자가 중단" 전용이므로 재사용하지 않는다.
- 피드백 성격 할 일 전환: UI에서 클릭 한 번으로 `tool ↔ human`을 토글한다. **변경은 실행 시작 때만 받는다**: `POST /api/runs` 본문의 `assigneeOverrides`로 받아 시작 시 `runs/<id>/assignees.json`에 **1회만** 쓴다. 실행 도중에는 바꿀 수 없고, `POST …/nodes/:nodeId/assignee` 라우트는 두지 않는다. "작업에 저장"은 `PUT /api/procedures/:name/assignees`로 별도 파일에 기록한다. 두 값이 충돌하면 시작 시 받은 override가 우선이고 화면에 "이번 실행만" 배지를 표시한다. state.json에는 override를 쓰지 않는다(§3의 경합 회피와 일관).

### M16-2 설계 판정

- **human 판정 위치**: `execNodeInner`의 `need_approval` 게이트(`run.ts:1405-1409`) **앞**에 둔다. human은 도구를 호출하지 않으므로 `approvalHash` 승인 대상에서 면제하고, `sideEffect`·`approvedNodeIds` 게이트를 타지 않는다.
- **need_human 대기**: 피드백 파일 `runs/<id>/feedback/<nodeId>.json`이 없으면 `detail:"need_human"`으로 suspend하고 `node_wait`의 reason을 `need_human`으로 쓴다. `driveRun`의 `need_generated/need_approval` 분기(app.ts:4539-4554)를 `need_human`까지 확장해 같은 `waitingRuns`/`resumeRunIfWaiting` 골격을 쓴다.
- **피드백**: 파일이 있으면 `verdict:"pass"` → 그 노드 `pass`(출력 `{verdict,text}`), `verdict:"reject"` → 그 노드 `fail`(`detail:"사람 반려: <text>"`)이고 run은 `failed`. M13의 `cancelled`는 사용자 중단 전용이므로 재사용하지 않는다.
- **agent 거부**: 담당자가 `agent`인 노드가 있으면 run 시작 시 `bad_request "agent 담당은 아직 지원하지 않음(M16-6)"`. 이름은 저장하되 호출은 M16-6 어댑터가 담당한다.
- **대기 중 취소**: `markCancelled`(app.ts:4727)가 상태를 `cancelled`로 굳힐 때, 그 할 일에 `node_end{status:"cancelled"}`를 남겨 `node_start`와 짝을 맞춘다.
- **중복·상한**: 같은 노드 피드백 중복 제출은 `conflict`, 대기 중이 아닌 노드 제출도 `conflict`. 동시 실행 상한 `MAX_CONCURRENT_RUNS=3`은 human 대기 run에도 그대로 적용한다.
- **저장 검증 재사용**: `validateAssigneeOverrides`(app.ts:3426)를 `PUT /api/procedures/:name/assignees`에서도 그대로 호출한다(노드 존재·agent name 1~64·human 제한). 저장 후 다시 읽어 일치 확인.

## §3 실시간 기록 (확정)

- **판정 확정**: (a) `log.ndjson`의 `node_start`/`node_end` 줄로 한다. §0③의 `appendRunLog`(`run-log.ts:23-38`)만 재사용하고 state 스키마·원자 쓰기 경로(`run-state.ts:97-100`)는 건드리지 않는다. (b) `state.json`의 `current` 안은 채택하지 않는다 — 실행 중 override까지 state에 쓰면 suspend/취소 기록과 같은 경합 창이 생기기 때문이다.
- 줄 형식: `node_start {nodeId, at}`, `node_end {nodeId, status, at, durationMs}`, `node_wait {nodeId, reason:"need_approval"}` (기존 줄 형식 `{"seq","at","level","message"}` 유지). map/until은 반복 id `${<부모 id>}.${i+1}` 단위로 기록한다(§0).
- 승인 대기로 멈추면 `node_wait`를 남기고, 재개하면 `node_start`를 **새로** 쓴다. pass/fail/skipped/cancelled/timeout/grace 강제 종료 등 모든 종료 경로에서 `node_start`에 짝이 맞는 `node_end`를 남긴다.
- **불변 조건**: 이 기록이 들어가도 `report.json`과 `events.ndjson`은 바이트 단위로 같아야 한다(테스트에서는 `durationMs`만 정규화해서 비교).
- `GET /api/runs/:id/nodes`가 로그를 파싱해 뷰를 만든다. 로그에 `node_*` 줄이 없는 M16 이전 run은 `report.json`의 `results`로 대신 구성한다. `state.json`은 기존 역할(승인·suspend·최종 결과)만 유지한다.

## §4 API 계약 초안 (이 배치는 초안만)

- `GET /api/procedures` — 기존(`ui-server.ts:450`) 재사용. 응답 행에 `lastResult`, `needsReapproval` 추가(담당자 변경은 제외).
- `GET /api/runs?procedure=<name>&limit=<n>&before=<runId>` — 신규. 과거 run 목록(이력 탭). `limit` 기본 50·상한 200, `before`로 페이지를 넘기고 **최신 순**이다. run 폴더는 삭제하지 않는다. `runId`, `status`, `startedAt`, `endedAt`, `summary` 반환.
- `GET /api/runs/:id/nodes` — 신규. §3의 로그에서 노드별 `{nodeId, status(8종 중 내부값), assignee, startedAt, endedAt, progressLine, stalled, reason}` 배열 반환. `stalled`는 기록 끊김에만 true이고 `reason:"기록 끊김"`. `ready` 문자열은 계약에 포함하되 화면 라벨은 §1 매핑을 쓴다.
- `POST /api/runs/:id/nodes/:nodeId/feedback` — 신규. `{decision:"pass"|"reject", text?:string, expectedRevision:number}` 입력. 저장 후 재개. `reject`는 그 노드를 `fail`(`사람 반려: <text>`)로 기록하고 run을 `failed`로 끝낸다. `expectedRevision` 불일치 409는 기존 UI 쓰기 규칙(`ui-server.ts:743-745`) 재사용.
- `PUT /api/procedures/:name/assignees` — 신규. `{nodeId: {kind, name?}}` 전체 교체. "작업에 저장" 전용. "이번 실행만"은 실행 시작 시 `POST /api/runs` 본문의 `assigneeOverrides`로 받아 `runs/<id>/assignees.json`에 1회 기록한다. 실행 도중 변경 라우트(`POST …/nodes/:nodeId/assignee`)는 **삭제**.
- 기존 `POST /api/runs`(실행), `POST /api/runs/:id/cancel`, `GET /api/runs/active`는 그대로 재사용한다. MCP 도구는 `server.ts:58-80`의 21개를 유지하고 새 도구를 만들지 않는다. 신규 env도 만들지 않는다.

## §5 webui 통합 조건 (M16-5 / M16-7)

- 화면 컴포넌트는 `apiBase` prop을 받는다. 단독 실행이면 `/api`, webui 안이면 `/api/procforge`. 절대 URL(호스트·스킴 포함)은 금지하고 모든 요청을 `apiBase` + 상대 경로로 만든다.
- webui 백엔드(Hono `backend/src/index.ts:150,314-345`)가 `/api/procforge/*`를 ProcForge ui-server로 전달하는 프록시를 추가한다(M16-7, webui 저장소 배치). 인증 헤더(`x-procforge-token`) 전달 규칙은 계약 테스트로 고정한다.
- 전역 CSS 금지. 스타일은 컴포넌트 범위(모듈 CSS 또는 범위 선택자)로 한정하고, 색·간격은 CSS 변수로 받는다. 모바일에서는 세로로 쌓는다(§1).
- React 버전: ProcForge `^19.3.1`, webui `^19.1.1` — 둘 다 React 19이므로 19.0 기준 API만 쓴다(§0⑥ / webui ①). Vite도 7 계열로 같다.
- 실시간 갱신은 폴링이 기본(권장 2~5초). 기존 `subscribeRunLog` SSE는 run log 화면에만 둔다.
- API 계약 문서 + 계약 테스트(응답 키·상태 라벨 8종·`apiBase` 조합·프록시 헤더)로 고정한다. 테스트는 §0의 기존 경로를 깨지 않아야 한다.

## §6 범위 밖 (각 1줄)

- 타임아웃 경로 grace 구현은 M15-0 사양만 있고 보류이며, 이 배치에서 제품 코드를 바꾸지 않는다.
- agent 실제 호출(opencode serve 어댑터)은 M16-6으로 미루고, 이 배치에서는 인터페이스와 이름 선택만 정의한다.
- webui 저장소의 프록시·메뉴 변경은 M16-7 배치에서 수행한다(이 저장소에서는 읽기만).
- Basic auth 1.18.18 미검증은 별도 건으로 둔다.
- 신규 env 및 MCP 도구 21개 변경은 판정자 승인 없이 하지 않는다.
- 기존 절차서(`procedures/**/procedure.json`) 내용 변경과 재승인은 하지 않는다.
- SSE 기반 실시간 전환은 하지 않는다(폴링 기본). 이력은 run 폴더를 삭제하지 않고 목록을 `limit` 기본 50·상한 200과 `before` 커서로 페이지 넘긴다.
- `pf-*` 잔재, `opencode*`, `node-compile-cache` 정리는 이 배치 범위가 아니다.

## §7 판정 확정

1. **담당자 저장 위치**: (b) `procedures/<name>/assignees.json`으로 확정. "이번 실행만"은 state.json에 두지 않고 `POST /api/runs` 본문의 `assigneeOverrides`로 받아 시작 시 `runs/<id>/assignees.json`에 1회만 쓴다. 실행 도중 변경 불가, `POST …/nodes/:nodeId/assignee` 라우트는 삭제.
2. **실시간 기록**: (a) `log.ndjson`의 `node_start`/`node_end`로 확정. 승인 대기 멈춤은 `node_wait`, 재개는 새 `node_start`. `report.json`·`events.ndjson`은 바이트 단위 불변(durationMs만 정규화 비교).
3. **이력 보존**: run 폴더는 삭제하지 않는다. 목록은 `?limit=`(기본 50, 상한 200)와 `&before=<runId>`로 페이지를 넘기고 최신 순으로 보여준다.

### 판정 추가 사항 (M16-1 반영)

- 화면 상태는 8가지(`skipped`→건너뜀 추가).
- human 할 일은 다른 노드가 참조하지 않고 map/until 바깥인 노드로만 허용, 위반 시 검증 오류.
- human 반려는 `cancelled`가 아니라 그 노드 `fail`(`사람 반려: <text>`), run은 `failed`.
- 실행 기록이 끊긴 run(실행 중이 아닌데 `node_start`만 있음)은 `멈춤 의심`, 이유 `기록 끊김`.
- M16 이전 run은 log에 `node_*` 줄이 없으므로 `report.json`의 `results`로 대신 표시.
- `멈춤 의심`의 일반 판정 기준은 M16-5로 미룬다. 이번 API의 `stalled`는 기록 끊김 판정에만 쓴다.
