# M17-0 사양 — 단독 앱 전환 (기준 HEAD 44789da)

## §0 실측 (단계 0 c·d 요약)

- 도구 등록: `packages/local/src/server.ts:58-80` `TOOL_NAMES`(21개), 디스패치 `:162 H(name)`가 `packages/local/src/app/tools.ts`의 `APP_METHODS` 1:1 매핑으로 App 메서드를 호출한다. 등록부 `server.ts:230-638`, 프롬프트 본문 `PROMPT_TEXT` (`app/app.ts:220-233`, 14줄·약 560자).
- 분해 흐름: LLM이 판단하는 단계는 `pf_next` 지침 해석, `pf_split`의 자식 계획, `pf_confirm_leaf`의 argSpecs 작성, `pf_ask_human`/`pf_approve`/`pf_advise`의 사람 개입 판단이다. OpenCode 도구 실행이 필요한 단계는 `pf_next`가 지시한 노드를 호스트 도구(bash·파일 편집 등)로 실제로 실행하고 그 결과를 `pf_report`로 보고하는 부분뿐이다 — "결과"는 호스트(OpenCode) 실행 결과다.
- 말단 실행: script 노드는 runner가 자체 실행(`run.ts:1540 runScript`), MCP tool 노드는 `pool.call`로 외부 MCP 서버 호출(`run.ts:1610`), human 노드는 사람 피드백만으로 pass/fail 결정, agent 노드는 `services/agent-client.ts`로 opencode serve 호출. 카탈로그 `schemaHash`(`catalog.ts:21`)는 도구 `inputSchema`의 해시로, 스키마가 바뀌면 `approvalHash`와 함께 재승인을 요구하는 용도다.
- 현재 LLM 호출 지점: 재분석 `app/app.ts:4216/4264/4268`(`GET /config/providers`, `PROOF_REDRAFT_MODEL`), agent 담당 `services/agent-client.ts`(`POST /session` → 메시지 → `/session/status`), 계속 신호 `app.ts:545`(`PROOF_OPENCODE_URL`)와 신호 전송 `app.ts:531-547`.
- 화면 버그(M17-0에서 수정): `App.tsx:53` 기본 탭 `sessions`, `:90 disconnect()` 뒤 재로드 없음(→ 다시 불러오기·기본 할 일 탭), `TodoBoard.tsx:373` 트리가 run 뒤에만 그림·`:358 disabled={Boolean(runId)}` 배지 순환(→ 실행 전 미리보기·드롭다운·승인 버튼).

## §1 LLM 설정 (M17-1)

- 위치: `.procforge/settings.json`의 `llm` 키 `{ provider: "opencode" | "openai-compatible", baseUrl, apiKey, model }`.
- API: `GET /api/settings/llm`(apiKey는 앞 4자와 `***`로 가려서 반환), `PUT /api/settings/llm` 저장, `POST /api/settings/llm/test`로 모델에 짧은 요청을 보내 응답 여부를 확인한다.
- 키는 로컬 파일에 평문 저장된다는 점을 설정 화면에 1줄 표시한다. `.gitignore:3`의 `.procforge/` 때문에 `settings.json`이 git에 들어가지 않는다(실측 확인).

## §2 내장 분해 엔진 (M17-2)

- `POST /api/plan { request }` → 서버 안에서 LLM 도구 호출 루프를 돈다. 도구 정의는 MCP 도구 스키마(`server.ts`의 각 도구 config)를 재사용하고, 실행은 `App` 메서드를 직접 호출한다(기존 `H()` 디스패치와 같은 1:1 매핑).
- 진행 상태는 기존 events/로그로 화면에 실시간 표시하고, 결과는 절차서(`procedures/<이름>/procedure.json`)로 저장한다.
- 최대 반복 횟수(예: 200)와 토큰 상한은 상수로 두고, run 취소와 같은 방식으로 취소할 수 있게 한다.
- OpenCode 도구가 필요한 단계(`pf_next` 지침 → 실제 도구 실행 → `pf_report`)의 처리 선택지:
  1. 제외: 스크립트·http만 실행하는 노드로 제한하고, 파일 편집·검색이 필요한 작업을 사람/AI 담당으로 돌린다.
  2. opencode provider일 때만: LLM이 opencode 세션에서 도구를 실행하고 결과를 보고하게 한다.
  3. 사람 담당으로 대체: 실행이 필요한 노드를 human으로 두고 사람이 결과를 입력하게 한다.
  (M17-2 설계 시 확정)

## §3 새 첫 화면 (M17-3)

- "무엇을 할까요?" 한 줄 입력 → 할 일 목록 초안이 실시간으로 생김 → 실행 전 편집(문구·담당·추가/삭제) → 시작 → 줄 안에서 승인·확인·결과 처리.
- 용어 표: 절차서→할 일 목록, 노드→할 일, run→실행 기록, tool→스크립트, `leaf`·`rev`·`approvalHash`는 화면에 노출하지 않는다.
- 예전 세션·실행·M10 화면은 "고급" 메뉴로 옮긴다. MCP 21개 경로는 유지한다.

## §4 범위 밖

- M17-1에서 구현할 설정 API·저장 본체, M17-2의 실제 루프, M17-3의 첫 화면 교체, M17-4의 실행 시 내장 LLM 연결.
- M16-7 webui 메뉴 통합, Basic auth, 타임아웃 grace, 보안 재검토(M17 이후).

## §5 판정 요청 (최대 3)

1. §2의 OpenCode 도구 필요 단계 처리 — 위 세 선택지 중 하나로 확정해 주세요(기본값 제안: 2, opencode provider일 때만 허용, 아니면 제외).
2. `provider: "opencode"`일 때 baseUrl·인증 헤더(`ensureServerAuth`) 형식을 M17-1에서 실측 후 확정해도 되는지요? (현재는 5552 무인증 가정)
3. 새 첫 화면의 기본 탭을 "할 일 목록"으로 고정하고 세션/실행 화면을 "고급"으로 옮기는 배치를 M17-3으로 두는 것으로 확정해도 되는지요?
