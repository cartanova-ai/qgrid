import { useMemo } from "react";

import { QgridService } from "@/services/services.generated";

const PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["anthropic", "Anthropic"],
  ["grok", "Grok"],
  ["antigravity", "Antigravity"],
]);

const EMPTY_MODELS: readonly { id: string; provider: string }[] = [];

/**
 * `<option>`s for a text-model `<select>`, read from the server's models API so a new model needs
 * no dashboard change. The selected value stays listed while the catalog loads or if it is absent.
 */
export function ModelOptions({ selected }: { selected: string }) {
  const text = QgridService.useModels().data?.text ?? EMPTY_MODELS;

  const groups = useMemo(() => [...Map.groupBy(text, (m) => m.provider)], [text]);

  const hasSelected = useMemo(() => text.some((m) => m.id === selected), [text, selected]);

  return (
    <>
      {!hasSelected && <option value={selected}>{selected}</option>}
      {groups.map(([provider, models]) => (
        <optgroup key={provider} label={PROVIDER_LABELS.get(provider) ?? provider}>
          {models.map(({ id }) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}
