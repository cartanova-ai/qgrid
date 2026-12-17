import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import PencilIcon from "~icons/lucide/pencil";
import TrashIcon from "~icons/lucide/trash-2";

import { maskAccessToken } from "@/lib/token-label";
import { QgridService } from "@/services/services.generated";
import { type TokenSubsetMapping } from "@/services/sonamu.generated";
import { useUpdateTokenMutation } from "@/services/token/use-update-token-mutation";

type Token = TokenSubsetMapping["A"];

function getExpiresAt(token: Token): number | null {
  const c = token.credentials;

  if ("accessTokenExpiresAt" in c) return c.accessTokenExpiresAt;

  // Grok stores an ISO-8601 timestamp.
  if ("authMode" in c) {
    const ms = Date.parse(c.expiresAt);

    return Number.isNaN(ms) ? null : ms;
  }

  if ("authSource" in c) return null;

  return c.expiresAt;
}

// 호스트 로그인 행(antigravity/local)은 서버가 이름으로 찾으므로 바꿀 수 없다.
function isNameEditable(token: Token): boolean {
  return !(token.provider === "antigravity" && token.name === "antigravity/local");
}

interface ExpiryLabel {
  text: string;
  color: string;
}

function formatExpiry(expiresAt: number | null): ExpiryLabel {
  if (!expiresAt) return { text: "", color: "" };
  const diff = expiresAt - Date.now();

  if (diff <= 0) return { text: "expired", color: "text-red-500" };
  const h = Math.floor(diff / 3_600_000);
  const m = Math.floor((diff % 3_600_000) / 60_000);
  const text = h > 0 ? `${h}h ${m}m` : `${m}m`;

  if (diff < 3_600_000) return { text, color: "text-amber-500" };

  return { text, color: "text-sand-400" };
}

interface TokenTableProps {
  data: Token[] | undefined;
  isLoading: boolean;
}

export function TokenTable({ data, isLoading }: TokenTableProps) {
  const [deleteTarget, setDeleteTarget] = useState<Token | null>(null);
  const [editTarget, setEditTarget] = useState<Token | null>(null);
  const [editName, setEditName] = useState("");

  const queryClient = useQueryClient();
  const removeMutation = QgridService.useRemoveTokenMutation();
  const updateMutation = useUpdateTokenMutation();
  const toggleMutation = QgridService.useToggleTokenMutation();

  const handleToggle = async (token: Token) => {
    await toggleMutation.mutateAsync({ id: token.id });

    const invalidations = [
      queryClient.invalidateQueries({ queryKey: ["Token"] }),
      queryClient.invalidateQueries({ queryKey: ["Qgrid", "usage", token.id] }),
    ];

    if (token.provider === "antigravity") {
      invalidations.push(
        queryClient.invalidateQueries({ queryKey: ["Qgrid", "antigravityStatus"] }),
      );
    }

    await Promise.all(invalidations);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    await removeMutation.mutateAsync({ id: deleteTarget.id });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["Token"] }),
      queryClient.invalidateQueries({ queryKey: ["Qgrid", "usage"] }),
      queryClient.invalidateQueries({ queryKey: ["Qgrid", "antigravityStatus"] }),
      queryClient.invalidateQueries({ queryKey: ["Qgrid", "totalCostByToken"] }),
    ]);
    setDeleteTarget(null);
  };

  const openEdit = (token: Token) => {
    setEditTarget(token);
    setEditName(token.name ?? "");
  };

  const handleUpdate = async () => {
    if (!editTarget) return;
    // threshold 는 UsageCard 에서 설정한다. 여기선 name 만 바꾸고 기존 threshold 는 보존한다.
    await updateMutation.mutateAsync({
      id: editTarget.id,
      name: editName.trim(),
    });
    await queryClient.invalidateQueries({ queryKey: ["Token"] });
    setEditTarget(null);
  };

  if (isLoading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={`skeleton-${i}`} className="h-12 bg-sand-100 rounded-md animate-pulse" />
        ))}
      </div>
    );
  }

  const tokens = data ?? [];

  if (tokens.length === 0) {
    return (
      <div className="text-sand-400 text-center py-16 text-sm">
        No tokens registered. Click <strong className="text-sand-600">Add Token</strong> to get
        started.
      </div>
    );
  }

  return (
    <>
      <div className="panel overflow-hidden">
        {/* 컬럼이 좁은 화면보다 넓다. 표를 줄이는 대신 표만 가로로 스크롤시켜
            페이지 자체가 밀리지 않게 한다. */}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[13px]">
            <thead>
              <tr className="panel-header">
                <th className="text-left px-5 py-2.5 text-[10px] uppercase tracking-wider text-sand-400 font-medium">
                  Provider
                </th>
                <th className="text-left px-5 py-2.5 text-[10px] uppercase tracking-wider text-sand-400 font-medium">
                  Name
                </th>
                <th className="text-left px-5 py-2.5 text-[10px] uppercase tracking-wider text-sand-400 font-medium">
                  Token
                </th>
                <th className="text-left px-5 py-2.5 text-[10px] uppercase tracking-wider text-sand-400 font-medium">
                  Status
                </th>
                <th className="text-left px-5 py-2.5 text-[10px] uppercase tracking-wider text-sand-400 font-medium">
                  Expires
                </th>
                <th className="w-20 px-3 py-2.5">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-sand-100/80">
              {tokens.map((token) => {
                const expiry = formatExpiry(getExpiresAt(token));

                return (
                  <tr
                    key={token.id}
                    className={`transition-colors duration-150 hover:bg-sand-100/60 ${token.active ? "" : "opacity-50"}`}
                  >
                    <td className="px-5 py-3">
                      <span className="text-xs font-medium text-sand-500 uppercase">
                        {token.provider}
                      </span>
                    </td>
                    <td className="px-5 py-3">
                      {token.name ? (
                        <span className="text-sm text-sand-700">{token.name}</span>
                      ) : (
                        <span className="text-[11px] text-sand-400">—</span>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <code className="text-[13px] font-mono text-sand-800">
                        {maskAccessToken(token.credentials)}
                      </code>
                    </td>
                    <td className="px-5 py-3">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={token.active}
                        aria-label={`${token.name || token.provider} active`}
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors duration-200 ${token.active ? "bg-sage-400" : "bg-sand-300"}`}
                        onClick={() => handleToggle(token)}
                        disabled={
                          toggleMutation.isPending || (!token.active && token.reauth_required)
                        }
                        title={
                          !token.active && token.reauth_required
                            ? "재로그인이 필요한 토큰입니다"
                            : undefined
                        }
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform duration-200 ${token.active ? "translate-x-4.5" : "translate-x-0.5"}`}
                        />
                      </button>
                    </td>
                    <td className="px-5 py-3">
                      {expiry.text && (
                        <span className={`text-xs ${expiry.color}`}>{expiry.text}</span>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1">
                        {isNameEditable(token) && (
                          <button
                            type="button"
                            aria-label="Edit token"
                            className="p-1 rounded text-sand-400 hover:text-sienna-500 transition-colors duration-150"
                            onClick={() => openEdit(token)}
                          >
                            <PencilIcon className="size-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label="Delete token"
                          className="p-1 rounded text-sand-400 hover:text-red-500 transition-colors duration-150"
                          onClick={() => setDeleteTarget(token)}
                        >
                          <TrashIcon className="size-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Edit Modal */}
      {editTarget && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
          <div
            className="absolute inset-0 bg-sand-900/8 backdrop-blur-sm"
            onClick={() => setEditTarget(null)}
            onKeyDown={() => {}}
          />
          <div className="relative panel shadow-xl w-full max-w-sm mx-4">
            <div className="px-5 py-4 border-b border-sand-100/60">
              <h3 className="text-base font-medium text-sand-900">Edit Token</h3>
            </div>
            <div className="px-5 py-4 space-y-3">
              <div>
                <label
                  htmlFor="token-name"
                  className="text-[10px] uppercase tracking-wider text-sand-500 font-medium"
                >
                  Name
                </label>
                <input
                  id="token-name"
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  placeholder="e.g. prod, dev, team-a"
                  className="mt-1 h-9 w-full min-w-0 border border-sand-200 rounded-md px-3 py-2 text-sm text-sand-900 bg-white placeholder:text-sand-300 focus:outline-none focus:border-sienna-300"
                />
              </div>
            </div>
            <div className="px-5 py-3 border-t border-sand-100/60 flex items-center justify-end gap-2">
              <button
                type="button"
                className="px-3 py-1 text-xs font-medium rounded-md border border-sand-200 text-sand-600 hover:bg-sand-100 transition-colors duration-150"
                onClick={() => setEditTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="px-3 py-1 text-xs font-medium rounded-md bg-sienna-400 text-white hover:bg-sienna-500 disabled:opacity-50 transition-colors duration-150"
                disabled={updateMutation.isPending}
                onClick={handleUpdate}
              >
                {updateMutation.isPending ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
          <div
            className="absolute inset-0 bg-sand-900/8 backdrop-blur-sm"
            onClick={() => setDeleteTarget(null)}
            onKeyDown={() => {}}
          />
          <div className="relative panel shadow-xl w-full max-w-sm mx-4">
            <div className="px-5 py-4">
              <h3 className="text-base font-medium text-sand-900">Remove Token</h3>
              <p className="text-sm text-sand-700 mt-2">
                Are you sure you want to remove{" "}
                <code className="text-[13px] font-mono text-sand-800">
                  {maskAccessToken(deleteTarget.credentials)}
                </code>
                {deleteTarget.name && <span className="text-sand-500"> ({deleteTarget.name})</span>}
                ?
              </p>
            </div>
            <div className="px-5 py-3 border-t border-sand-100/60 flex items-center justify-end gap-2">
              <button
                type="button"
                className="px-3 py-1 text-xs font-medium rounded-md border border-sand-200 text-sand-600 hover:bg-sand-100 transition-colors duration-150"
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="px-3 py-1 text-xs font-medium rounded-md bg-red-500 text-white hover:bg-red-600 disabled:opacity-50 transition-colors duration-150"
                disabled={removeMutation.isPending}
                onClick={handleDelete}
              >
                {removeMutation.isPending ? "Removing..." : "Remove"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
