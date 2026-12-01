"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface ModelMapping {
  _id: number;
  upstreamName: string;
  alias: string;
}

interface ModelMappingsProps {
  models: ModelMapping[];
  saving: boolean;
  disabled?: boolean;
  error: string;
  onAddModelMapping: () => void;
  onRemoveModelMapping: (index: number) => void;
  onUpdateModelMapping: (index: number, field: "upstreamName" | "alias", value: string) => void;
}

export function ModelMappings({
  models,
  saving,
  disabled = false,
  error,
  onAddModelMapping,
  onRemoveModelMapping,
  onUpdateModelMapping,
}: ModelMappingsProps) {
  const t = useTranslations("providers");
  const isDisabled = saving || disabled;

  return (
    <div className={disabled ? "opacity-50" : undefined}>
      <div className="mb-2 flex items-center justify-between">
        <label htmlFor="models" className="text-sm font-semibold text-[var(--text-primary)]">
          {t("modelMappingsLabel")}{!disabled && <> <span className="text-red-500">*</span></>}
        </label>
        <Button variant="ghost" onClick={onAddModelMapping} className="px-3 py-1.5 text-xs" disabled={isDisabled}>
          {t("addModelButton")}
        </Button>
      </div>
      <div className="space-y-2">
        {models.map((model, idx) => (
          <div key={model._id} className="flex gap-2">
            <Input
              type="text"
              name={`model-upstream-${idx}`}
              value={model.upstreamName}
              onChange={(val) => onUpdateModelMapping(idx, "upstreamName", val)}
              placeholder={t("modelUpstreamPlaceholder")}
              disabled={isDisabled}
              className="flex-1"
            />
            <Input
              type="text"
              name={`model-alias-${idx}`}
              value={model.alias}
              onChange={(val) => onUpdateModelMapping(idx, "alias", val)}
              placeholder={t("modelAliasPlaceholder")}
              disabled={isDisabled}
              className="flex-1"
            />
            {models.length > 1 && (
              <Button variant="danger" onClick={() => onRemoveModelMapping(idx)} className="px-3 shrink-0" disabled={isDisabled}>
                ✕
              </Button>
            )}
          </div>
        ))}
      </div>
      {error && !disabled && <p className="mt-1.5 text-xs text-red-500">{error}</p>}
      {(!error || disabled) && (
        <p className="mt-1.5 text-xs text-[var(--text-muted)]">
          {disabled ? t("modelMappingsAutoDiscoverHint") : t("modelMappingsHint")}
        </p>
      )}
    </div>
  );
}
