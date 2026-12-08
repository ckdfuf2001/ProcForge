# ProcForge UI API 계약 (M16)

모든 요청은 `apiBase` 기준 상대 경로로 호출한다. 단독 실행은 `/api`, webui 내부는 `/api/procforge`.

인증: 토큰 없음. Host/Origin 검사(불일치 `403`)와 `127.0.0.1` 바인딩만 유지한다. 쓰기는 `content-type: application/json`. 옛 주소의 `#t=`는 무시한다.

오류 코드: `bad_request`(형식/값), `conflict`(중복·비대기·limit/before), `not_found`(없는 run/절차서). PfError는 텍스트에 코드 접두를 붙인다.

## 실행

- `POST /api/runs`
  - 요청 `{ procedure: string, params?: Record<string,string>, assigneeOverrides?: Record<string,{kind:"tool"|"agent"|"human",name?:string}> }`
  - 응답 `{ runId, sessionId, procedure, params }`
  - 오류: 미등록 절차서/잘못된 override → `bad_request`, 동시 실행 상한·중복 → `conflict`
- `POST /api/runs/:runId/cancel` → `{ cancelled: true }`
- `GET /api/runs/active` → `{ procedure, runId, status, waiting }[]`
- `GET /api/runs?procedure=<name>&limit=<1..200>&before=<runId>`
  - 응답 `{ runs: [{ runId, procedure, status, startedAt, endedAt, summary? }] }`, 최신 순
  - 오류: `limit` 범위/정수 아님 → `bad_request`, 없는 `before` → `bad_request`
- `GET /api/runs/:runId` → `{ runId, status, procedure, sessionId, params, results, summary?, waiting, suspended }`

## 할 일

- `GET /api/runs/:runId/nodes`
  - 응답 `{ runId, nodes: RunNodeView[], summary: { leaves, done, percent } }`
  - `RunNodeView`: `nodeId, status, assignee{kind,name?}, goal, parentId?, kind("map"|"until"|"group"|"leaf"), isLeaf, orphan, startedAt?, endedAt?, durationMs?, detail?, output?{text,sessionId}, approvalHash?, revision?, stalled, reason?, iteration?, iterations?`
  - 절차서의 모든 노드를 포함하며 시작 전은 `status:"ready"`. 기록만 있고 현재 절차서에 없는 노드는 `orphan:true`, `goal:"(현재 절차서에 없음)"`.
  - `summary.percent`는 leaf 기준 정수 0~100, leaf가 없으면 `null`.
  - 오류: 없는 run → `not_found`
- `POST /api/runs/:runId/nodes/:nodeId/feedback`
  - 요청 `{ verdict:"pass"|"reject", text?:string(<=4000) }`
  - 응답 `{ ok:true }`
  - 오류: 사람 대기가 아님/중복 제출/종료된 run → `conflict`, verdict/text → `bad_request`

## 절차서

- `GET /api/procedures`
  - 응답 `{ procedures: [{ name, params[], leaves, lastRun:{runId,status,startedAt}|null, needsReapproval:number, assignees:{human,agent} }] }`
- `GET /api/procedures/:name/nodes` → 실행 전 미리보기 `{ nodes: RunNodeView[], summary }` (상태 `ready`, 저장된 담당 포함)
- `GET /api/procedures/:name/assignees` → 저장값 `{ nodeId: { kind, name? } }` 그대로, 없으면 `{}`
- `PUT /api/procedures/:name/assignees`
  - 요청 본문은 반드시 `{ assignees: { nodeId: { kind, name? } } }` 한 모양
  - 응답 `{ saved:true, assignees }`, 저장 후 다시 읽어 일치 확인
  - 오류: 다른 본문 모양/없는 노드/agent name 누락/human·agent 제한 위반 → `bad_request`
- `GET /api/procedures/progress` → M11 진행률 집계(기존 유지)

## 임베드 방법 (M16-5)

- 설치: `@proof/ui`의 `exports`는 `.`(ES 라이브러리)와 `./style.css` 두 개다. React/React-DOM은 peer(`^19`)이므로 호스트가 제공한다.
- 사용: `import { ProcForgeTodoPanel } from "@proof/ui"; import "@proof/ui/style.css";` 후 `<ProcForgeTodoPanel apiBase="/api/procforge" />`를 렌더한다. 단독 실행은 `apiBase="/api"`.
- `apiBase`는 `/`로 시작하는 상대 경로만 허용하고 절대 URL은 오류로 거부한다. 토큰 헤더는 필요 없다.
- 프록시 경로 규칙: 호스트 백엔드는 `/api/procforge/X`를 ProcForge ui-server의 `/api/X`로 전달한다(`/api/procforge/runs` → `http://127.0.0.1:<port>/api/runs`). Host/Origin은 프록시가 ui-server 쪽으로 다시 설정한다.
- CSS는 `pf-todo-` 접두사 범위만 쓴다(전역 셀렉터 0개).

## 참고

상태 라벨(화면): ready=대기, running=실행 중, pass=통과, fail=실패, cancelled=취소, waiting=사람 대기, stalled=멈춤 의심, skipped=건너뜀. `ready` 문자열은 화면에 노출하지 않는다.
