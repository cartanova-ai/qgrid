import { Input } from "@sonamu-kit/react-components/components";
import { useEffect, useRef, useState } from "react";

import { type AntigravityRegisterResult } from "@/services/qgrid/qgrid.types";
import { QgridService } from "@/services/services.generated";

const PRIMARY =
  "inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium border border-google-300 text-google-600 hover:bg-google-50 disabled:opacity-50 transition-colors duration-150";

function Spinning({ label }: { label: string }) {
  return (
    <>
      <span className="size-2.5 border-2 border-google-400 border-t-transparent rounded-full animate-spin" />
      {label}
    </>
  );
}

export interface AntigravityLoginPanelProps {
  /** 시작한 로그인의 Google URL. 시작 전이면 null. */
  loginUrl: string | null;
  code: string;
  starting: boolean;
  connecting: boolean;
  checking: boolean;
  error: string | null;
  /** 서버 터미널에서 돌리는 대안 명령. */
  loginCommand: string | null;
  onOpen: () => void;
  onCodeChange: (code: string) => void;
  onConnect: () => void;
  onCheckLogin: () => void;
}

/** Antigravity 계정 슬롯의 Google 로그인 단계. 상태는 AntigravityGoogleLogin 이 갖는다. */
export function AntigravityLoginPanel(props: AntigravityLoginPanelProps) {
  const busy = props.starting || props.connecting || props.checking;

  return (
    <div className="space-y-1.5">
      <button type="button" className={PRIMARY} disabled={busy} onClick={props.onOpen}>
        {props.starting ? <Spinning label="여는 중" /> : "Google 로그인 열기"}
      </button>
      {props.loginUrl && (
        <>
          <p className="text-[11px] text-sand-600 leading-snug">
            새 탭에서 Google 로그인을 마치면 인증 코드가 보이거나{" "}
            <code className="font-mono">antigravity.google</code> 페이지로 이동합니다. 코드나 그
            페이지 주소 전체를 붙여넣고 연결을 누르세요. 10분 안에 마쳐야 합니다.
          </p>
          <div className="flex items-center gap-1.5">
            <Input
              value={props.code}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                props.onCodeChange(e.target.value)
              }
              placeholder="4/0A... 또는 https://antigravity.google/oauth-callback?..."
              autoComplete="off"
              className="flex-1 min-w-0 border border-sand-200 rounded-md px-2 py-1 text-[11px] font-mono text-sand-900 bg-white placeholder:text-sand-300 focus:outline-none focus:border-google-300"
            />
            <button
              type="button"
              className={PRIMARY}
              disabled={busy || !props.code.trim()}
              onClick={props.onConnect}
            >
              {props.connecting ? <Spinning label="확인 중" /> : "연결"}
            </button>
          </div>
        </>
      )}
      {props.error && <p className="text-[11px] text-danger-500 break-words">{props.error}</p>}
      {props.loginCommand && (
        <details className="text-[10px] text-sand-500">
          <summary className="cursor-pointer select-none">서버 터미널에서 로그인</summary>
          <div className="mt-1 space-y-1">
            <p className="leading-snug">
              Docker 라면 앞에 <code className="font-mono">docker exec -it &lt;container&gt;</code>{" "}
              를 붙입니다. 로그인한 뒤 로그인 확인을 누르세요.
            </p>
            <pre className="font-mono bg-sand-100 text-sand-800 rounded px-1.5 py-1 whitespace-pre-wrap break-all select-all">
              {props.loginCommand}
            </pre>
            <button type="button" className={PRIMARY} disabled={busy} onClick={props.onCheckLogin}>
              {props.checking ? <Spinning label="확인 중" /> : "로그인 확인"}
            </button>
          </div>
        </details>
      )}
    </div>
  );
}

/**
 * 계정 슬롯 하나를 대시보드에서 Google 로그인시킨다. 시작하면 서버가 `agy acp --login` 을 띄워 URL 을
 * 주고, 붙여넣은 코드로 로그인을 마친 뒤 계정을 켠다. 화면을 떠나면 대기 중인 로그인을 버린다.
 */
export function AntigravityGoogleLogin({
  tokenId,
  loginCommand,
  onConnected,
}: {
  tokenId: number;
  loginCommand: string | null;
  onConnected: () => Promise<void>;
}) {
  const start = QgridService.useStartAntigravityLoginMutation();
  const complete = QgridService.useCompleteAntigravityLoginMutation();
  const check = QgridService.useRegisterAntigravityMutation();
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(
    () => () => {
      if (startedRef.current) void QgridService.cancelAntigravityLogin(tokenId).catch(() => {});
    },
    [tokenId],
  );

  const open = async () => {
    setError(null);
    // popup 을 동기적으로 열어야 브라우저가 차단하지 않는다.
    const popup = window.open("about:blank", "_blank");

    try {
      const started = await start.mutateAsync({ tokenId });
      startedRef.current = true;
      setLoginUrl(started.loginUrl);
      setCode("");

      if (popup) popup.location.href = started.loginUrl;
      else window.open(started.loginUrl, "_blank");
    } catch (e) {
      popup?.close();
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const finish = async (run: () => Promise<AntigravityRegisterResult>) => {
    setError(null);

    try {
      await run();
      setLoginUrl(null);
      setCode("");
      await onConnected();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <AntigravityLoginPanel
      loginUrl={loginUrl}
      code={code}
      starting={start.isPending}
      connecting={complete.isPending}
      checking={check.isPending}
      error={error}
      loginCommand={loginCommand}
      onOpen={() => void open()}
      onCodeChange={setCode}
      onConnect={() => void finish(() => complete.mutateAsync({ tokenId, code }))}
      onCheckLogin={() => void finish(() => check.mutateAsync({ tokenId }))}
    />
  );
}
