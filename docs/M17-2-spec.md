# M17-2 사양 — 내장 분해 엔진 (독립 서비스)

## §0 실측

- 분해 프롬프트 본문: `packages/local/src/app/app.ts:229 PROMPT_TEXT`(14줄). `server.ts:615`의 `procforge_decompose`가 같은 본문을 반환한다.
- App 메서드 대응: `pf_split`→`app.ts:1273 split`, `pf_confirm_leaf`→`app.ts:1001 confirmLeaf`, `pf_finalize`→`app.ts:2405 finalize`, `pf_start`→`app.ts:604 start`. MCP 없이 내부 함수만으로 JSON 트리 → 세션 생성 → split → confirm → finalize 흐름을 끝까지 호출할 수 있다.
- 막히는 지점: `finalize`는 `needs_reverify` 노드가 있으면 확정 금지(`app.ts:2408`). external 노드는 `pf_approve` 선행 없이는 확정할 수 없고, 무인 실행은 `approvals.json` 일치 없이는 막힌다.
- 5552 텍스트 전용 실측: 모델 지정(`model{providerID,modelID}`) 메시지에서 도구 part 없이 텍스트만 돌아왔으나, 짧은 요청에는 JSON이 아닌 되물음이 돌아왔다. 도구 끄기 필드는 확인되지 않았고, JSON 강제는 프롬프트+재요청으로 보장한다.

## §1 설계

- `POST /api/plan { request }` → `planId` 발급, `.procforge/plans/<planId>.json`에 기록(동시 1개, 실행 중이면 `conflict`).
- 서버가 LLM에 직접 요청해 JSON 계획을 받는다. 프롬프트는 `PROMPT_TEXT` 원문 + "JSON 트리로만 답하라" + 요청 + 출력 스키마 예시를 결합한다.
- 응답 JSON을 스키마 검증한다(goal·children 필수). 실패하면 짧은 교정 지시와 함께 1회 재요청한다. 재요청도 실패하면 `failed`로 확정하고 한국어 오류 1줄을 남긴다.
- 검증된 트리는 `GET /api/plan/:id`의 `tree`로 돌려줘 화면 미리보기에서 이름·담당을 수정할 수 있게 한다.
- 저장은 별도 단계다: `POST /api/plan/:id/save { tree, name, assignees? }` → 내부 함수로 세션 생성·split·confirm·finalize를 끝까지 호출해 절차서를 저장하고 이름을 반환한다.
- 취소: `POST /api/plan/:id/cancel` — opencode면 abort 1회, openai-compatible이면 진행 중인 요청을 중단한다.
- 진행 상태는 기록 파일의 `status(running|ready|failed|cancelled)`와 마지막 응답 텍스트 일부(`lastText`)로 표시한다.

## §2 범위 밖

- opencode가 Proof MCP로 분해하는 경로(선택 기능, 별도 배치).
- 웹 설정 파일 직접 편집, opencode 프로세스 기동/종료.
- 새 첫 화면의 전면 교체(M17-3), 실행 시 내장 LLM 연결(M17-4).

## §3 판정 요청

1. 확정 게이트: JSON 트리 저장 시 external/script 승인 게이트를 화면에서 미리 받을지, 저장 시점에 일괄 승인으로 처리할지 정해 주세요.
2. 무료 모델의 JSON 강제 신뢰도: 재요청 1회로도 깨진 JSON이 잦으면 모델을 교체해 테스트할지 정해 주세요.
