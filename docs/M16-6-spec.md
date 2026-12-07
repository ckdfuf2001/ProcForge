# M16-6 agent 담당 실제 호출 — 설계/실측 (기준 HEAD 7d076ef)

## §0 실측 (출처 원문)

- `opencode --version`: `1.18.32`
- `opencode serve --help`: `--port` `[number] [default: 0]`, `--hostname` `[string] [default: "127.0.0.1"]`, `--mdns` `[boolean] [default: false]`. 기본 포트는 고정값이 아니라 임시 포트(0)다.
- opencode-webui(`C:\Users\oh\AppData\Local\Temp\opencode\b1-release`) `shared/src/config/defaults.ts:13-15`: `OPENCODE: { PORT: 5552, HOST: '127.0.0.1', ... }`. `shared/src/config/env.ts:75`은 `OPENCODE_SERVER_PORT`로 덮어쓴다. webui는 서버를 `backend/src/services/opencode-single-server.ts:466`에서 `['serve', '--port', port.toString(), '--hostname', ENV.OPENCODE.HOST]`로 띄우고 `:820`에서 `http://${ENV.OPENCODE.HOST}:${this.port}`를 base URL로 쓴다. 따라서 webui 기본 base URL은 `http://127.0.0.1:5552`다.
- 세션 생성: `backend/src/services/scheduler.ts:120` `const createResponse = await fetch(\`${base}/session?directory=${directoryParam}\`, {`, `:123` body `JSON.stringify({ title: formatSessionTitle(schedule.name) })`, `:131` `const session = await createResponse.json() as { id: string }`.
- 메시지 전송: `backend/src/services/scheduler.ts:194` `const messageBody: Record<string, unknown> = { parts: [{ type: 'text', text }] }`, `:196` `messageBody.agent = agent`, `:204` `const response = await fetch(\`${base}/session/${sessionID}/message?directory=${directoryParam}\`, {`.
- 완료 대기: `backend/src/services/session-status.ts:20` `const POLL_INTERVAL_MS = 1_000`, `:216` `const url = \`${opencodeServerManager.getUrl()}/session/status${qs}\``, `:225` `if (info?.type === 'busy') busy.add(sessionId)`. 완료는 busy가 사라지는 시점으로 판정한다. `:176`의 `IDLE_GRACE_MS = 250`은 화면 큐용 여유값이다.
- 결과 본문: `frontend/src/api/opencode.ts:188` `const response = await this.client.get<MessageListResponse>(\`/session/${sessionID}/message\`)`. assistant 텍스트는 parts에서 추출한다.
- 중단: `backend/src/services/bash-watchdog.ts:174` `const url = \`${baseUrl}/session/${encodeURIComponent(sessionId)}/abort${qs}\``, `frontend/src/api/opencode.ts:179` `await this.client.post(\`/session/${sessionID}/abort\`, null, { timeout: 10000 })`. 응답은 `res.ok`만 확인한다.
- agent 목록: `frontend/src/api/opencode.ts:235-237` `async listAgents() { const response = await this.client.get<{ name: string; description?: string }[]>('/agent'); return response.data }`.
- ProcForge에는 agent 서버 주소를 담을 프로젝트 설정 파일이 없다(§0d "없음"). 신규 env를 만들지 않고 상수 `http://127.0.0.1:5552`를 쓴다.
- 미확인: webui의 `ensureServerAuth` 인증 헤더 값, abort 응답 본문, `/session/{id}/message`의 assistant part 정확한 스키마. 테스트는 가짜 HTTP 서버로 이 항목들을 단순화한다.

## §1 설계 (확인된 범위만)

- 담당 `{kind:"agent", name}`이면 runner가 `AgentClient`에 `baseUrl`(기본 상수)과 주입 가능한 `fetchImpl`을 넘겨 ① `POST /session` → sessionId, ② `POST /session/{id}/message`에 `{parts:[{type:"text",text}], agent:name}`(goal + 입력), ③ `GET /session/status` 폴링으로 완료 대기, ④ `GET /session/{id}/message`에서 텍스트 추출한다.
- 성공: `pass`, `output = {text, sessionId}`. 실패·연결 실패: `fail`, `detail = 'agent 실패: <사유>'`.
- 타임아웃: 노드 `timeoutMs`가 있으면 그 값, 없으면 `AGENT_TIMEOUT_MS = 600000`. 초과 시 `POST /session/{id}/abort` 1회 호출 후 `fail`, `detail = 'agent 타임아웃'`.
- 취소: run 취소 시 abort 1회 호출 후 `node_end cancelled`를 남긴다(기존 취소 경로와 동일 이벤트).
- 승인: agent는 실제 작업을 하므로 human과 달리 기존 `approvalHash` 게이트(`run.ts:1057 requireUnattendedApproval`, 호출부 `:1428`/`:1512`)를 그대로 적용한다.
- 참조 제한: human과 동일하게 `dependsOn`/`$ref` 대상 금지, `map`/`until` 밖에서만 허용(`app.ts:3462-3468`).
- 기록: `log.ndjson`에 `agent 세션: <sessionId>` 1줄. node_start/node_end/wait 형식은 그대로 둔다.
- API: `GET /api/agents` → `[{name}]`. opencode 목록 실패 시 `[]`와 `reason`을 돌려준다.
- UI: agent 배지를 활성화하고 목록에서 이름을 선택한다. 목록이 비면 비활성 + 툴팁에 reason. 상태 라벨은 기존 8종 그대로.
- 프롬프트 형식(M16-U-fix): `절차서: <이름>` / `상위 목표: <조상 goal 체인>` / `노드 <id>: <goal>` / `입력: <JSON>`(값이 있을 때만) / `질문하지 말고 주어진 정보로 작업을 끝까지 수행하고, 결과를 마지막에 요약하라.`를 줄 단위로 이어 붙인다.
- DECISIONS `## M16`에 1행 추가.

## §2 범위 밖

- 실제 opencode 프로세스 spawn 및 실서버 연결 검증(모든 테스트는 가짜 HTTP 서버).
- model/provider 선택, `directory` 쿼리, webui의 `ensureServerAuth` 헤더.
- M16-7 opencode-webui 메뉴 통합(`/api/procforge/* → /api/*` 프록시).
- 타임아웃 grace 경로, `run.ts onCancelForced` 연결, Basic auth 1.18.18, 보안 재검토.

## §3 판정 결과

1. 호출부 출처: `opencode-single-server.ts`는 서버 기동만 담당하므로 §0의 실측 파일(`scheduler.ts`·`session-status.ts`·`bash-watchdog.ts`·`frontend/src/api/opencode.ts`)을 실제 출처로 확정했다.
2. 서버 주소: `opencode serve --port` 기본값은 0이지만 webui는 5552를 명시한다. 신규 env 없이 상수 `http://127.0.0.1:5552`(`AGENT_BASE_URL`)를 기본값으로 확정했다.
3. 완료 대기: `/session/status`를 1초 간격(`AGENT_POLL_MS`)으로 조회하고 busy가 풀리면 `GET /session/:id/message`에서 마지막 assistant 메시지의 text part를 이어 붙여 `output.text`로 쓴다(text part가 없으면 빈 문자열). 401 응답은 fail `agent 실패: 인증 필요(401)`로 처리한다(테스트 ⑨).
4. Basic auth(1.18.18)와 webui의 `ensureServerAuth` 헤더는 M16-7에서 확인한다.
