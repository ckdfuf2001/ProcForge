# M17-2 사양 — 내장 분해 엔진 (기준 HEAD 6c47c62)

## §0 실측

- 분해 프롬프트 본문은 `packages/local/src/app/app.ts:220 PROMPT_TEXT`(14줄)로, `packages/local/src/server.ts:615`의 `procforge_decompose` 프롬프트가 그대로 반환한다. 요청이 있으면 `PROMPT_TEXT + "\n\n요청: <request>"` 형태다.
- 사람 확인이 필요한 도구: `pf_confirm_leaf`(external은 `pf_ask_human`+`pf_approve` 선행), `pf_finalize`, `pf_ask_human`. 무인으로 끝까지 가는 흐름은 `pf_start → pf_split → pf_next/pf_report → pf_confirm_leaf → pf_finalize`이며, external/script는 승인 게이트가 걸린다.
- opencode serve(5552) 실측: `POST /session` 무인증 200, 메시지에 `model:{providerID,modelID}`를 넣으면 응답 `info.modelID/providerID`에 그대로 반영된다(예: `deepseek-v4.1-flash-free`/`opencode`). 제공자 모델 목록은 `GET /config/providers`의 `providers[].id`와 `models` 키들이다.
- `ensureServerAuth` 구현은 이 실행 환경에서 소스 원문을 확인하지 못했습니다(Temp의 webui 복사본이 비어 있음). 다만 로컬 serve는 인증 헤더 없이도 세션 생성·메시지 전송이 동작함을 실측으로 확인했습니다.
- **차단 발견**: 실행 중인 opencode serve(5552)의 `GET /config`에 등록된 MCP는 `powerpoint`, `doc-reader`, `playwright`뿐이며 Proof MCP가 등록돼 있지 않습니다. 이 상태에서는 opencode가 pf_* 도구를 부르지 못하고 분해가 진행되지 않습니다.

## §1 설계

- `POST /api/plan { request }` → `planId`를 발급하고, 서버 안에서 opencode 세션을 만든 뒤 `procforge_decompose` 프롬프트 원문 + 요청을 메시지로 전송한다.
- opencode가 Proof MCP 도구(21개)로 분해·실행을 진행하고, Proof는 1초 간격으로 세션 상태(`GET /session/status`)를 폴링해 진행률을 화면에 표시한다. 절차서가 저장되면 `procedureSessionId`를 노출한다.
- 기록은 `.procforge/plans/<planId>.json`에 남기고, 동시 실행은 1개로 제한한다(실행 중이면 `conflict`).
- 취소는 opencode abort를 1회 호출한다.

## §2 범위 밖

- openai-compatible 프로바이더 구현(M17-2 이후), 새 첫 화면(M17-3), 실행 시 내장 LLM 연결(M17-4).
- webui 설정 파일 직접 수정, opencode 프로세스 기동/종료.

## §3 판정 요청

1. opencode에 Proof MCP를 등록하는 절차(어느 설정 파일에 어떤 command·환경변수를 넣을지)를 알려 주세요. 이 실행 환경의 serve에는 Proof가 등록돼 있지 않아, 등록 전까지는 §1의 분해 경로를 실서버로 검증할 수 없습니다.
2. `pf_confirm_leaf`/`pf_finalize` 등 사람 확인 도구가 걸리는 단계를 화면 승인으로 받을지, 아니면 승인 없이 자동 진행할지 정해 주세요.
