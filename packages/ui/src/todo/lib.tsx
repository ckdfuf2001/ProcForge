import { TodoBoard } from "./TodoBoard.js";

/** M16-5: 임베드용 단일 진입점. apiBase는 /로 시작하는 상대 경로만 허용한다. */
export function ProcForgeTodoPanel({ apiBase, defaultModel }: { apiBase: string; defaultModel?: string }) {
  return <TodoBoard apiBase={apiBase} defaultModel={defaultModel} />;
}
