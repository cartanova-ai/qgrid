import { lazy, Suspense, useState } from "react";

import chatIcon from "@/assets/chat-icon.png";

const ChatPanel = lazy(() => import("./ChatPanel"));

function ChatPanelFallback() {
  return (
    <div className="flex flex-col items-center justify-center w-[min(400px,calc(100vw-2.5rem))] h-[min(640px,calc(100dvh-7rem))] bg-white rounded-2xl shadow-[0_16px_48px_rgba(44,36,24,0.18),0_0_0_1px_rgba(227,218,204,0.6)] overflow-hidden origin-bottom-right chat-panel-pop">
      <span className="text-[12px] text-sand-400">채팅 불러오는 중…</span>
    </div>
  );
}

export function ChatWidget() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  return (
    <div className="fixed bottom-5 right-5 z-40">
      {mounted && (
        <Suspense fallback={open ? <ChatPanelFallback /> : null}>
          <ChatPanel open={open} onClose={() => setOpen(false)} />
        </Suspense>
      )}
      {!open && (
        <button
          type="button"
          onClick={() => {
            setMounted(true);
            setOpen(true);
          }}
          title="채팅 열기"
          aria-label="채팅 열기"
          className="block size-15 rounded-[35%] overflow-hidden shadow-[0_6px_20px_rgba(44,36,24,0.25)] hover:scale-105 active:scale-[0.96] transition-transform duration-150"
        >
          <img src={chatIcon} alt="" className="size-full object-cover" />
        </button>
      )}
    </div>
  );
}
