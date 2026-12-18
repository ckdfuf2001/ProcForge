# Proof 폴더 상태 파일 계약 (state-format)

M19 기준. 파일이 진짜 상태다. MCP(에이전트 입구)와 UI(보기 창)는 같은 폴더를 읽는다.
이 문서는 UI·에이전트·외부 도구가 기대는 **파일과 필드 계약**이다. 필드 이름을 바꾸면 계약 위반이다.

## 폴더 결정 (우선순위)

1. `PROOF_DIR` (대체 `PROCFORGE_DIR`) 또는 `--procforge-dir`
2. `--dir <폴더>` (그 폴더 기준 아래 규칙)
3. 기존 `<폴더>/.procforge` 가 있으면 그것 (하위 호환, 마이그레이션 없음)
4. 없으면 `<폴더>/proof`

`<repo>/proof` 를 새로 만들면 그 레포의 `.git/info/exclude` 에 `/proof/` 1줄을 보장한다.
`.gitignore` 는 건드리지 않는다.

## 구조

```
<proof 폴더>/
  procedures/<name>/procedure.json   확정 절차서 (단일 원천, PROCEDURE-FORMAT.md)
  procedures/<name>/assignees.json   (선택) 노드별 담당 {nodeId: {kind, name?}}
  procedures/<name>/approvals.json   사람/에이전트 승인 기록
  runs/<runId>/state.json            실행 상태 (아래 필드)
  runs/<runId>/log.ndjson           실행 로그 (1줄 1이벤트 {seq, at, level, nodeId?, message})
  runs/<runId>/STATUS.md            사람이 읽는 체크리스트 (state.json 변경마다 재생성)
  runs/<runId>/report.json          실행 결과 보고서 (runner)
  runs/<runId>/briefs/<nodeId>.md   AI 단계 지시서 (brief)
  runs/<runId>/reports/<nodeId>.md  AI 단계 결과 (report)
  runs/by-procedure/<name>/latest.json  절차서별 마지막 실행 {runId, status, at}
  settings.json                     설정 {llm: {provider, baseUrl, apiKey?, model?}, ...}
  agents.json                       에이전트 프로필 (아래)
  events.ndjson                     (선택) UI 이벤트
```

## runs/<runId>/state.json

`RunState` (packages/local/src/services/run-state.ts). 핵심 필드:

| 필드 | 의미 |
| --- | --- |
| `version: 1` | 고정 |
| `runId`, `sessionId` | 실행 id, Proof 세션 id |
| `procedure`, `procedureDir?` | 절차서 이름, 절차서 폴더 |
| `params` | 실행 파라미터 (해석된 값) |
| `hostSessionId?` | 이 실행을 요청한 채팅 세션 (opencode session id). 채팅 ↔ 실행 연결 |
| `pending`, `done` | 미완료 노드 id, 완료 노드 id |
| `results?` | 노드별 마지막 결과 `[{nodeId, status}]` (status: pass/fail/unverified/skipped/blocked/suspended) |
| `supplied` | 생성값 `{nodeId: {key: value}}` |
| `approved` | 외부 영향 승인된 노드 id |
| `suspended?` | 대기 `{nodeId, kind: need_generated\|need_approval\|need_human, missing?}` |
| `waiting?` | 무인 구동 대기 표식 `{nodeId, kind, at}` |
| `status` | `ready \| running \| suspended \| done \| failed \| cancelled` |
| `failedNodeId?`, `failedDetail?` | 실패 지점 |
| `summary?` | `{pass, fail, unverified, skipped, blocked, suspended, needsReverify?}` |
| `updatedAt` | 마지막 갱신 시각 (ISO) |

## runs/<runId>/STATUS.md

사람이 읽는 체크리스트. `state.json` 이 바뀔 때마다 재생성된다 (writeRunState).

```md
# Run monthly-2026-09 1a2b3c4d

상태: suspended · 진행 1/3
세션: ses_...
채팅 세션: ses_...        (hostSessionId 가 있을 때만)
대기: 노드 1.2 (승인)
갱신: 2026-12-18T...

- [x] 1.1 표 읽기 (3s)
- [ ] 1.2 메일 발송 - 대기: 승인
- [ ] 1.3 저장
```

- 한 줄 = 실행 단위(자식 없는 노드) 1개, 절차서 순서.
- `[x]` 완료(pass), `[ ]` 미완료. 꼬리표: `- 대기: <승인|생성값|사람 확인>`, `- 실패`, 그 밖의 runner 상태.
- 괄호 시간은 로그가 있을 때만.

## agents.json (결정 3)

에이전트 프로필 + tier별 모델.

```json
{
  "agents": [
    {
      "name": "researcher",
      "role": "조사 담당",
      "systemPrompt": "너는 조사 담당이다...",
      "tier": "cheap",
      "model": "opencode/free-model-a",     // 선택: 사람이 직접 지정
      "opencodeAgent": "researcher",       // 선택: opencode 에이전트 이름
      "permission": "read"                 // read | write | ask
    }
  ],
  "tierModels": { "cheap": "inherit", "standard": "inherit", "best": "inherit" }
}
```

- `tier`: `cheap | standard | best`.
- 모델 결정: 프로필 `model` (사람 지정) → `tierModels[tier]` → `"inherit"` 이면 세션/설정 모델.
- 계획 시 AI는 역할·프롬프트·tier만 제안한다. 정확한 모델은 사람이 지정할 때만 쓴다.
- `permission: read` 는 읽기 도구만 허용, `write` 는 쓰기 허용, `ask` 는 사람 승인.

## briefs / reports

AI 단계 차례에 만들어진다:

- `runs/<runId>/briefs/<nodeId>.md`: 역할 프롬프트, 입력, 완료 조건, report 경로.
- `runs/<runId>/reports/<nodeId>.md`: 실행 결과. 실행기(executor)가 직접 쓰거나(opencode-http), 호스트가 쓴다(host). 
  `pf_run_supply` 가 report 존재·완료 조건을 검사한다.

단계를 실행한 기록(executor, 실제 model, source: direct|reported)은 report 헤더와 `log.ndjson` 에 남는다.
