import { Input } from "@sonamu-kit/react-components/components";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import KeyIcon from "~icons/lucide/key-round";
import PlusIcon from "~icons/lucide/plus";

import { QgridService } from "@/services/services.generated";

import { DeviceCodeEntry } from "./DeviceCodeEntry";
import { OAuthCodeEntry } from "./OAuthCodeEntry";
import { type Provider, useOAuthLoginFlow } from "./use-oauth-login-flow";

function Spinner({ light }: { light: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      <span
        className={`w-3.5 h-3.5 border-2 border-t-transparent rounded-full animate-spin ${light ? "border-white" : "border-sand-400"}`}
      />
      Waiting for login...
    </span>
  );
}

function OrDivider() {
  return (
    <div className="flex items-center gap-3">
      <div className="flex-1 h-px bg-sand-200" />
      <span className="text-[10px] text-sand-400 uppercase">or</span>
      <div className="flex-1 h-px bg-sand-200" />
    </div>
  );
}

/** Provider 선택 버튼들. 상태는 상위(`useOAuthLoginFlow`)가 소유한다. */
export function AddTokenProviderOptions({
  disabled,
  loadingProvider,
  onStart,
  onStartGrokDevice,
}: {
  disabled: boolean;
  loadingProvider: Provider | null;
  onStart: (provider: Provider) => void;
  onStartGrokDevice: () => void;
}) {
  const secondary =
    "w-full py-2.5 text-sm font-medium rounded-md border border-sand-300 text-sand-700 hover:bg-sand-100 disabled:opacity-50 transition-colors duration-150 flex items-center justify-center gap-2";

  return (
    <div className="space-y-2">
      <button
        type="button"
        className="w-full py-2.5 text-sm font-medium rounded-md bg-sand-900 text-white hover:bg-sand-800 disabled:opacity-50 transition-colors duration-150 flex items-center justify-center gap-2"
        disabled={disabled}
        onClick={() => onStart("openai")}
      >
        {loadingProvider === "openai" ? (
          <Spinner light />
        ) : (
          <>
            <KeyIcon className="size-4" />
            Login with OpenAI
          </>
        )}
      </button>

      <OrDivider />

      <button
        type="button"
        className={secondary}
        disabled={disabled}
        onClick={() => onStart("anthropic")}
      >
        {loadingProvider === "anthropic" ? (
          <Spinner light={false} />
        ) : (
          <>
            <KeyIcon className="size-4" />
            Login with Claude
          </>
        )}
      </button>

      <OrDivider />

      <button type="button" className={secondary} disabled={disabled} onClick={onStartGrokDevice}>
        {loadingProvider === "grok" ? (
          <Spinner light={false} />
        ) : (
          <>
            <KeyIcon className="size-4" />
            Login with xAI
          </>
        )}
      </button>
    </div>
  );
}

/** 계정 슬롯 로그인 안내. `agy` 는 인증 코드를 TTY 로만 받으므로 서버(컨테이너) 터미널에서 실행한다. */
export function AntigravityLoginInstructions({ command }: { command: string }) {
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] text-sand-600 leading-snug">
        Run this in a terminal on the server (in Docker, prefix it with{" "}
        <code className="font-mono">docker exec -it &lt;container&gt;</code>). Open the printed URL,
        sign in, and paste the code back. Then press <b>연결</b> on the account card.
      </p>
      <pre className="text-[11px] font-mono bg-sand-100 text-sand-800 rounded-md px-2 py-1.5 whitespace-pre-wrap break-all select-all">
        {command}
      </pre>
    </div>
  );
}

export function AddTokenModal() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const oauth = useOAuthLoginFlow();
  const queryClient = useQueryClient();
  // 계정 슬롯을 지원하는 서버(QGRID_ANTIGRAVITY_HOME_DIR)면 이름을 받아 계정을 추가하고, 아니면 서버
  // 호스트의 agy 로그인 하나를 antigravity/local 로 등록한다(이름 입력 무관).
  const antigravityStatus = QgridService.useAntigravityStatus({ enabled: open });
  const accountsEnabled = antigravityStatus.data?.accountsEnabled ?? false;
  const registerHost = useMutation({ mutationFn: () => QgridService.registerAntigravity() });
  const addAccount = QgridService.useAddAntigravityAccountMutation();
  const [antigravityError, setAntigravityError] = useState<string | null>(null);
  const [loginCommand, setLoginCommand] = useState<string | null>(null);

  const close = () => {
    setOpen(false);
    setName("");
    setAntigravityError(null);
    setLoginCommand(null);
    oauth.reset();
  };

  const refreshTokens = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["Token"] }),
      queryClient.invalidateQueries({ queryKey: ["Qgrid"] }),
    ]);

  const handleAntigravity = async () => {
    setAntigravityError(null);

    try {
      if (accountsEnabled) {
        const created = await addAccount.mutateAsync({ name });
        await refreshTokens();
        setLoginCommand(created.loginCommand);

        return;
      }

      await registerHost.mutateAsync();
      await refreshTokens();
      close();
    } catch (e) {
      setAntigravityError(e instanceof Error ? e.message : String(e));
    }
  };

  const antigravityPending = registerHost.isPending || addAccount.isPending;

  const submitPastedCode = async (pastedCode: string) => {
    if (await oauth.submitCode(pastedCode)) close();
  };

  return (
    <>
      <button
        type="button"
        className="px-3.5 py-1.5 text-[12px] font-medium rounded-lg bg-sienna-500 text-white hover:bg-sienna-600 disabled:opacity-50 transition-all duration-150 active:scale-[0.97] flex items-center gap-1.5 shadow-sm"
        onClick={() => setOpen(true)}
      >
        <PlusIcon className="size-3.5" />
        Add Token
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
          <div
            className="absolute inset-0 bg-sand-900/8 backdrop-blur-sm"
            onClick={close}
            onKeyDown={() => {}}
          />

          <div className="relative panel shadow-xl w-full max-w-md mx-4">
            <div className="px-5 py-4 border-b border-sand-100/50">
              <h2 className="text-base font-medium text-sand-900">Add Token</h2>
            </div>

            <div className="px-5 py-4 space-y-4">
              {/* Name */}
              <div>
                <label
                  htmlFor="token-name"
                  className="text-[10px] uppercase tracking-wider text-sand-500 font-medium"
                >
                  Name *
                </label>
                <Input
                  value={name}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
                  placeholder="e.g. your-token-name"
                  className="mt-1 w-full border border-sand-200 rounded-md px-3 py-2 text-sm text-sand-900 bg-white placeholder:text-sand-300 focus:outline-none focus:border-sienna-300"
                />
              </div>

              {/* Provider buttons / 코드 입력 단계 */}
              {oauth.codeEntryProvider ? (
                <OAuthCodeEntry
                  provider={oauth.codeEntryProvider}
                  isPending={oauth.completeMutation.isPending}
                  isError={oauth.completeMutation.isError}
                  onSubmit={(code) => void submitPastedCode(code)}
                  onRestart={oauth.reset}
                />
              ) : oauth.deviceFlow ? (
                <DeviceCodeEntry flow={oauth.deviceFlow} onRestart={oauth.reset} />
              ) : (
                <div className="space-y-2">
                  <AddTokenProviderOptions
                    disabled={!name.trim() || oauth.loadingProvider !== null}
                    loadingProvider={oauth.loadingProvider}
                    onStart={(provider) => void oauth.start(provider, name)}
                    onStartGrokDevice={() => void oauth.startDevice(name, close)}
                  />

                  <OrDivider />

                  {loginCommand ? (
                    <AntigravityLoginInstructions command={loginCommand} />
                  ) : (
                    <>
                      <button
                        type="button"
                        className="w-full py-2.5 text-sm font-medium rounded-md border border-sand-300 text-sand-700 hover:bg-sand-100 disabled:opacity-50 transition-colors duration-150 flex items-center justify-center gap-2"
                        disabled={
                          antigravityPending ||
                          oauth.loadingProvider !== null ||
                          (accountsEnabled && !name.trim())
                        }
                        onClick={() => void handleAntigravity()}
                      >
                        {antigravityPending ? (
                          <span className="flex items-center gap-1.5">
                            <span className="w-3.5 h-3.5 border-2 border-sand-400 border-t-transparent rounded-full animate-spin" />
                            {accountsEnabled
                              ? "Creating account slot..."
                              : "Checking agy on this host..."}
                          </span>
                        ) : (
                          <>
                            <KeyIcon className="size-4" />
                            {accountsEnabled
                              ? "Add Antigravity account"
                              : "Register Antigravity (this host)"}
                          </>
                        )}
                      </button>
                      <p className="text-[11px] text-sand-500 leading-snug">
                        {accountsEnabled ? (
                          <>
                            Creates <code className="font-mono">antigravity/&lt;name&gt;</code> with
                            its own <code className="font-mono">agy</code> login on the server. You
                            sign in with the command shown next, then connect the account on its
                            card.
                          </>
                        ) : (
                          <>
                            Registers the account signed in to{" "}
                            <code className="font-mono">agy</code> on the server host as{" "}
                            <code className="font-mono">antigravity/local</code>. The name field is
                            not used; pressing it again reconnects the same registration.
                          </>
                        )}
                      </p>
                    </>
                  )}
                  {antigravityError && (
                    <p className="text-[11px] text-danger-500 break-words">{antigravityError}</p>
                  )}
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-sand-100/50 flex items-center justify-end gap-2">
              <button
                type="button"
                className="px-3 py-1 text-xs font-medium rounded-md border border-sand-200 text-sand-600 hover:bg-sand-100 transition-colors duration-150"
                onClick={close}
              >
                {loginCommand ? "Done" : "Cancel"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
