# M18-0 사양 — webui 메뉴 통합 실측과 연결 구조

## §0 실측

- 두 저장소 모두 clean: ProcForge `badef23f...`(=origin/master), webui `4ce429e5...`(=origin/main).
- 포트 표(확정)

| 구분 | webui 프론트 | webui 백엔드 | opencode serve | Proof ui-server |
| --- | --- | --- | --- | --- |
| 운영(portable, 손대지 않음) | 내장 서빙 | 5002 | 5552 | 5600(사용자 기동) |
| 개발(소스) | 5173(vite) | 5001(.env PORT) | 5553(.env OPENCODE_SERVER_PORT) | 5600 |

- webui 프론트 라우트: `frontend/src/App.tsx:148-158`의 `<Routes>`에 `/`, `/search`, `/expose`, `/repos/:id`, `/session/:sessionId`, `/edit/*` 등. 새 메뉴는 여기에 `/proof` 1개를 추가한다.
- webui 백엔드 마운트: `backend/src/index.ts:316-348`(`app.route('/api/...')`). 프록시 예시는 `:384-386` `app.all('/api/opencode/*', ... proxyRequest(...))`.
- 권한 자동 승인: `backend/src/index.ts:646 startPermissionAutoApprover(db)`, 구현 `backend/src/services/permission-auto-approver.ts:813`. 세션+레포+전역 규칙을 읽고(`:385`), 세션 디렉터리를 확인해(`:403`) 레포가 없으면 건너뛴다(`:428 skip (no repo for dir)`), 규칙이 없으면 건너뛴다(`:448`), 일치하면 `replyPermission(...,'always'|'once')`(`:461`).
- 등록된 권한 규칙 원문(GET /api/permission-rules, 읽기만):
```
[{"id":9,"repoId":1,"permission":"external_directory","pattern":"C:\\Users\\oh\\.config\\opencode\\*","createdAt":1797016132217},{"id":8,"repoId":1,"permission":"external_directory","pattern":"C:\\Users\\oh\\Downloads\\opencode-webui-portable-0.3.14-win-x64\\*","createdAt":1797015878345},{"id":7,"repoId":1,"permission":"external_directory","pattern":"C:\\Users\\oh\\Downloads\\opencode-webui-portable-0.3.14-win-x64\\workspace\\*","createdAt":1797015854968},{"id":6,"repoId":1,"permission":"external_directory","pattern":"C:\\Users\\oh\\Downloads\\opencode-webui-portable-0.3.14-win-x64\\workspace\\.config\\opencode\\*","createdAt":1797015168411},{"id":5,"repoId":3,"permission":"external_directory","pattern":"C:\\Users\\oh\\Downloads\\opencode-webui-portable-0.3.14-win-x64\\workspace\\repos\\*","createdAt":1796998965344},{"id":4,"repoId":3,"permission":"external_directory","pattern":"C:\\Users\\oh\\Downloads\\opencode-webui-portable-0.3.14-x64\\workspace\\repos\\ProcForge\\*","createdAt":1796995935528},{"id":3,"repoId":3,"permission":"external_directory","pattern":"F:\\pf-tmp\\*","createdAt":1796752390591},{"id":2,"repoId":3,"permission":"external_directory","pattern":"F:\\pf-try\\.procforge\\plans\\*","createdAt":1796752362694},{"id":1,"repoId":1,"permission":"external_directory","pattern":"C:\\Users\\oh\\Documents\\Default Project\\opencode-webui\\*","createdAt":1796744082144}]
```
  전부 `repoId`가 있어 **전역 규칙은 없고**, 모두 `external_directory`(도구 이름 규칙 없음). always 여부는 저장 필드가 없다(자동 승인 시 `always` 또는 `once` 선택).
- 현재 선택 모델: webui preferences의 `defaultModel` (`backend/src/routes/settings.ts:150`, `backend/src/services/proxy.ts:387`, `backend/src/services/scheduler.ts:142`).
- 소스 실행: `.env` `PORT=5001`, `OPENCODE_SERVER_PORT=5553`, `OPENCODE_HOST=127.0.0.1`; 프론트 기본 5173. portable LISTEN은 `0.0.0.0:5002`, `127.0.0.1:5552`.
- 의존성: node_modules(루트·frontend·backend) 있음. 매니저는 pnpm(워크스페이스+pnpm-lock) 기준이고 bun.lock도 있다. CI 워크플로 파일은 없음(확인 안 됨). 검증 스크립트 `scripts/verify-five-checks.ps1` 있음.
- ProcForge agent-client 메시지 조회: `packages/local/src/services/agent-client.ts:191` `GET /session/:id/message` → 실측 `status=400` (같은 세션의 `/api/session/:id/message`는 200).
- ProcForgeTodoPanel: `packages/ui/src/todo/lib.tsx`가 `TodoBoard`를 감싼다. 패널 안에 새 할 일 입력(`TodoBoard.tsx:531`), 저장(`:566`), 승인(`:116`)이 있고, 설정 버튼은 `App.tsx`(패널 밖)에 있다.

### 정정 2줄
- 지난 보고의 `index.ts` 발췌는 다음 명령 원문의 출력이다: `Select-String -LiteralPath (Join-Path $w 'backend\src\index.ts') -Pattern 'Routes\(|\.route\(|app\.route|mount|api' | Select-Object -First 50`.
- a)/b) 시각 역전(ProcForge 03:31:43~44, webui 03:31:43.369)은 두 저장소 확인 명령을 한 메시지에서 **동시 실행**해 출력 시각이 교차했기 때문이며, 이번부터 순서대로 실행해 각각 Get-Date를 붙인다.

## §1 연결 구조

```
webui 프론트 메뉴 "할 일(Proof)" (/proof)
  → @proof/ui dist-lib의 ProcForgeTodoPanel(apiBase="/api/procforge", defaultModel=preferences.defaultModel)
  → webui 백엔드 프록시 /api/procforge/* → http://127.0.0.1:5600/api/*
  → Proof ui-server(pnpm pf ui --port 5600 --dir <폴더>)
```

- Proof ui-server 기동: **사용자가 따로 띄운다**(`pnpm pf ui --port 5600 --dir F:\pf-try`). webui가 child로 띄우는 것은 M18-2에서 판단한다.
- 작업 폴더: `--dir`로 지정. webui 쪽에서는 별도 지정 없이 Proof 설정을 따른다.
- 넣는 방식: `packages/ui`의 dist-lib 산출물을 `frontend/src/vendor/procforge/`에 복사하고 `VERSION`에 ProcForge sha 1줄. iframe 금지.
- 모델: `ProcForgeTodoPanel`의 optional `defaultModel`("provider/model")을 `POST /api/plan` 본문 `model`로 전달하고, 없으면 Proof settings를 쓴다.
- 자동 승인: Proof 분해 세션은 webui 자동 승인에 의존하지 않는다. Proof가 permission은 거절, question은 "질문하지 말고 가정해서 진행"으로 답하고 plan 기록에 횟수를 남긴다. (전역 규칙이 없더라도 세션 디렉터리가 등록된 레포에 속하면 webui 규칙이 적용될 수 있어 §3에 올린다.)
- 소스 webui 실행: `scripts/start_dev.bat`(5001+5173), opencode는 5553, Proof는 5600. 운영 5002/5552는 건드리지 않는다.

## §2 범위 밖

- Proof ui-server child 기동, 운영(portable) 배포 반영.
- webui의 기존 설정·DB 키·기존 메뉴 동작 변경.
- M18-1의 본격 메뉴·프록시 확장과 M18-2 다듬기.

## §3 남은 질문

1. webui 자동 승인은 세션 디렉터리가 등록된 레포에 속할 때 그 레포 규칙(예: `workspace\*`, `F:\pf-tmp\*`)으로 Proof 세션의 도구 호출까지 허용할 수 있다. Proof 세션을 별도 디렉터리로 격리해 webui 규칙을 피할지, 그대로 둘지 정해 주세요.
2. dist-lib 복사본의 갱신은 수동 복사+VERSION으로 충분한지, 아니면 빌드 단계에서 자동화할지 정해 주세요.
