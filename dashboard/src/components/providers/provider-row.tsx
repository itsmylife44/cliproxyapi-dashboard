"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { ChevronIcon } from "@/components/ui/icons";
import type { CustomProvider } from "@/components/providers/custom-provider-section";
import { useAuth } from "@/hooks/use-auth";

interface ProviderRowProps {
  provider: CustomProvider;
  isFirst: boolean;
  isLast: boolean;
  index: number;
  onEdit: (provider: CustomProvider) => void;
  onToggleActive: (provider: CustomProvider) => void;
  onDelete: (providerId: string) => void;
  onMoveUp: (providerId: string, groupId: string | null, index: number) => void;
  onMoveDown: (providerId: string, groupId: string | null, index: number) => void;
}

export function ProviderRow({
  provider,
  isFirst,
  isLast,
  index,
  onEdit,
  onToggleActive,
  onDelete,
  onMoveUp,
  onMoveDown,
}: ProviderRowProps) {
  const t = useTranslations("providers");
  const { user } = useAuth();
  const isAdmin = user?.isAdmin === true;
  const canMutate = provider.isOwn === true || isAdmin;

  return (
    <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_80px_80px_120px] items-center border-b border-[var(--surface-border)] px-3 py-2 last:border-b-0">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-sm font-medium text-[var(--text-primary)]">{provider.name}</p>
          <button
            type="button"
            role="switch"
            aria-checked={provider.isActive}
            onClick={() => onToggleActive(provider)}
            disabled={!canMutate}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--surface-border)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] disabled:opacity-60"
          >
            <span className={`size-1.5 rounded-full ${provider.isActive ? "bg-emerald-500" : "bg-[var(--text-muted)]"}`} />
            {provider.isActive ? t("statusActive") : t("statusDisabled")}
          </button>
          {!provider.hasEncryptedKey && (
            <span
              title={t("resaveBadgeTitle")}
              className="shrink-0 rounded-sm border border-amber-500/20 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700"
            >
              {t("resaveBadge")}
            </span>
          )}
          {provider.isShared && (
            <span
              title={provider.ownerUsername ? t("sharedOwnerLabel", { username: provider.ownerUsername }) : t("sharedBadge")}
              className="shrink-0 rounded-sm border border-blue-500/20 bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-medium text-blue-700"
            >
              {t("sharedBadge")}
            </span>
          )}
        </div>
        <p className="truncate text-xs text-[var(--text-muted)]">{provider.providerId}</p>
      </div>
      <p className="truncate text-xs text-[var(--text-secondary)] pr-2">{provider.baseUrl}</p>
      <p className="text-xs text-[var(--text-secondary)]">{provider.models.length}</p>

      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="icon"
          onClick={() => onMoveUp(provider.id, provider.groupId, index)}
          disabled={isFirst || !canMutate}
          className="size-6 rounded-sm bg-[var(--surface-muted)]"
          title={t("moveProviderUp")}
          aria-label={t("moveProviderUpLabel", { name: provider.name })}
        >
          <ChevronIcon expanded className="size-3" />
        </Button>
        <Button
          variant="outline"
          size="icon"
          onClick={() => onMoveDown(provider.id, provider.groupId, index)}
          disabled={isLast || !canMutate}
          className="size-6 rounded-sm bg-[var(--surface-muted)]"
          title={t("moveProviderDown")}
          aria-label={t("moveProviderDownLabel", { name: provider.name })}
        >
          <ChevronIcon className="size-3" />
        </Button>
      </div>

      <div
        className="flex items-center gap-2 justify-end"
        title={canMutate ? undefined : t("sharedReadOnlyTooltip")}
      >
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onEdit(provider)}
          disabled={!canMutate}
        >
          {t("editButton")}
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={() => onDelete(provider.id)}
          disabled={!canMutate}
        >
          {t("deleteButton")}
        </Button>
      </div>
    </div>
  );
}
