// M16-5: 토큰 인증 제거. 옛 주소의 #t= 는 조용히 무시한다.
export type AuthNotice = "none" | "unauthorized" | "restarted";

export function initAuth(): null {
  if (typeof location !== "undefined" && location.hash.includes("#t=")) {
    history.replaceState(null, "", location.pathname + location.search);
  }
  return null;
}

export function onAuthLost(_fn: () => void): () => void {
  return () => {};
}

export function notifyAuthLost(): void {
  // 토큰이 없으므로 할 일이 없다.
}

export function getToken(): string {
  return "";
}

export function saveToken(_value: string): void {
  // 저장할 토큰이 없다.
}

export function clearToken(): void {
  // 지울 토큰이 없다.
}

export function parseTokenInput(_raw: string): string | null {
  return null;
}
