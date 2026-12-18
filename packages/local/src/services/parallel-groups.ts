// M19-agents: 병렬 그룹 구성 (결정 7).
// 같은 그룹에는 서로 의존하지 않는 단계만 넣고, 동시 상한은 3이다.
// 실행기가 병렬을 지원하지 않으면 이 그룹 순서대로 순차 실행하고 기록한다.

export const MAX_PARALLEL = 3;

type Step = { id: string; dependsOn?: string[] };

/** 의존 그래프의 전이 폐포: id → 조상 전체. */
function ancestorsOf(steps: Step[]): Map<string, Set<string>> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, seen: Set<string>): Set<string> => {
    const hit = memo.get(id);
    if (hit) return hit;
    if (seen.has(id)) return new Set(); // 순환 방어
    seen.add(id);
    const out = new Set<string>();
    for (const d of byId.get(id)?.dependsOn ?? []) {
      out.add(d);
      for (const a of visit(d, seen)) out.add(a);
    }
    memo.set(id, out);
    return out;
  };
  for (const s of steps) visit(s.id, new Set());
  return memo;
}

/**
 * 입력 순서를 유지한 그리디 그룹핑.
 * - 아직 끝나지 않은 단계에 의존하는 단계는 그룹에 못 들어간다.
 * - 그룹 안의 어떤 단계와도 (직·간접) 의존 관계가 없어야 한다.
 * - 그룹 크기는 MAX_PARALLEL 이하.
 */
export function parallelGroups(steps: Step[], cap: number = MAX_PARALLEL): string[][] {
  const anc = ancestorsOf(steps);
  const remaining = steps.map((s) => s.id);
  const done = new Set<string>();
  const groups: string[][] = [];
  while (remaining.length > 0) {
    const group: string[] = [];
    for (let i = 0; i < remaining.length && group.length < cap; ) {
      const id = remaining[i]!;
      const deps = anc.get(id) ?? new Set<string>();
      const unfinished = [...deps].some((d) => !done.has(d));
      const clash = group.some((g) => (anc.get(g) ?? new Set()).has(id) || (anc.get(id) ?? new Set()).has(g));
      if (unfinished || clash) {
        i++;
        continue;
      }
      group.push(id);
      remaining.splice(i, 1);
    }
    if (group.length === 0) {
      // 순환 등으로 진행 불가: 남은 것을 순서대로 1개씩 (무한 루프 방지)
      const id = remaining.shift()!;
      group.push(id);
    }
    for (const g of group) done.add(g);
    groups.push(group);
  }
  return groups;
}
