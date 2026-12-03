"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { ChevronIcon } from "@/components/ui/icons";
import { ProviderRow } from "@/components/providers/provider-row";
import type { CustomProvider, ProviderGroup } from "@/components/providers/custom-provider-section";

interface GroupListProps {
  groups: ProviderGroup[];
  collapsedGroups: Set<string>;
  onToggleCollapse: (groupId: string) => void;
  onToggleGroupActive: (groupId: string, currentIsActive: boolean) => void;
  onEditGroup: (group: ProviderGroup) => void;
  onDeleteGroup: (groupId: string) => void;
  onMoveGroupUp: (groupId: string, index: number) => void;
  onMoveGroupDown: (groupId: string, index: number) => void;
  onEditProvider: (provider: CustomProvider) => void;
  onToggleProviderActive: (provider: CustomProvider) => void;
  onDeleteProvider: (providerId: string) => void;
  onMoveProviderUp: (providerId: string, groupId: string | null, index: number) => void;
  onMoveProviderDown: (providerId: string, groupId: string | null, index: number) => void;
}

export function GroupList({
  groups,
  collapsedGroups,
  onToggleCollapse,
  onToggleGroupActive,
  onEditGroup,
  onDeleteGroup,
  onMoveGroupUp,
  onMoveGroupDown,
  onEditProvider,
  onToggleProviderActive,
  onDeleteProvider,
  onMoveProviderUp,
  onMoveProviderDown,
}: GroupListProps) {
  const t = useTranslations("providers");

  return (
    <>
      {groups.map((group, groupIndex) => {
        const isCollapsed = collapsedGroups.has(group.id);
        return (
          <div
            key={group.id}
            className={`overflow-hidden border-t border-b border-[var(--surface-border)] transition-opacity duration-200 ${!group.isActive ? 'opacity-60 grayscale-[30%]' : ''}`}
          >
            <div className="flex items-center justify-between border-b border-[var(--surface-border)] py-2.5">
              <div className="flex items-center gap-2 cursor-pointer select-none" onClick={() => onToggleCollapse(group.id)}>
                {group.color && (
                  <span
                    style={{ backgroundColor: group.color }}
                    className="inline-block w-2.5 h-2.5 rounded-full"
                    aria-hidden="true"
                  />
                )}
                <span className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-secondary)]">
                  {group.name}
                </span>
                <span className="text-xs text-[var(--text-muted)] bg-[var(--surface-muted)] px-1.5 py-0.5 rounded-md">
                  {group.providers.length}
                </span>
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => onToggleGroupActive(group.id, group.isActive)}
                  className={`text-[10px] uppercase tracking-wider font-semibold px-2 py-0.5 rounded-sm transition-colors ${group.isActive ? 'bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15' : 'bg-[var(--surface-border)] text-[var(--text-muted)] hover:bg-[var(--surface-border)]'}`}
                >
                  {group.isActive ? t("statusActive") : t("groupStatusDisabled")}
                </button>

                <div className="flex items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => onMoveGroupUp(group.id, groupIndex)}
                    disabled={groupIndex === 0}
                    className="size-6 border-none"
                    title={t("moveGroupUp")}
                  >
                    <ChevronIcon expanded className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => onMoveGroupDown(group.id, groupIndex)}
                    disabled={groupIndex === groups.length - 1}
                    className="size-6 border-none"
                    title={t("moveGroupDown")}
                  >
                    <ChevronIcon className="size-3.5" />
                  </Button>
                </div>

                  <div className="flex items-center gap-1 border-l border-[var(--surface-border)] pl-3">
                  <Button variant="ghost" size="xs" onClick={() => onEditGroup(group)}>
                    {t("editButton")}
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => onDeleteGroup(group.id)} className="text-red-600 hover:text-red-600 hover:bg-red-400/10">
                    {t("deleteButton")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => onToggleCollapse(group.id)}
                    className="ml-1 size-6 border-none"
                  >
                    <ChevronIcon className={isCollapsed ? "-rotate-90" : ""} />
                  </Button>
                </div>
              </div>
            </div>

            {!isCollapsed && (
              <div className="overflow-x-auto">
                <div className="min-w-[600px]">
                  {group.providers.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)] italic">
                      {t("noProvidersInGroup")}
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_80px_80px_120px] border-b border-[var(--surface-border)] bg-[var(--surface-base)] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        <span>{t("tableHeaderName")}</span>
                        <span>{t("tableHeaderEndpoint")}</span>
                        <span>{t("tableHeaderModels")}</span>
                        <span>{t("tableHeaderOrder")}</span>
                        <span className="text-right">{t("tableHeaderActions")}</span>
                      </div>
                      {group.providers.map((provider, idx) => (
                        <ProviderRow
                          key={provider.id}
                          provider={provider}
                          index={idx}
                          isFirst={idx === 0}
                          isLast={idx === group.providers.length - 1}
                          onEdit={onEditProvider}
                          onToggleActive={onToggleProviderActive}
                          onDelete={onDeleteProvider}
                          onMoveUp={onMoveProviderUp}
                          onMoveDown={onMoveProviderDown}
                        />
                      ))}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
