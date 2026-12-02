import { type TokenCredentials } from "@/services/token/token.types";

export function maskAccessToken(credentials: TokenCredentials): string {
  // Antigravity 는 secret 을 저장하지 않는다 — 서버 호스트의 agy Keychain 로그인을 참조할 뿐이다.
  if (!("accessToken" in credentials)) return "system keychain";
  const token = credentials.accessToken;

  if (!token) return "—";

  return token.length <= 12 ? token : `${token.slice(0, 8)}...${token.slice(-4)}`;
}
