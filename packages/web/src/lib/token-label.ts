import { type TokenCredentials } from "@/services/token/token.types";

export function maskAccessToken(credentials: TokenCredentials): string {
  // Antigravity 행은 secret 이 없고 agy 로그인 위치만 있다.
  if (!("accessToken" in credentials)) {
    return credentials.authSource === "agy-home" ? "agy login slot" : "host agy login";
  }

  const token = credentials.accessToken;

  if (!token) return "—";

  return token.length <= 12 ? token : `${token.slice(0, 8)}...${token.slice(-4)}`;
}
