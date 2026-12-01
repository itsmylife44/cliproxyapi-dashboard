"use client";

interface StatusToggleProps {
  enabled: boolean;
  onToggle: () => void;
  enabledLabel: string;
  disabledLabel: string;
  disabled?: boolean;
  title?: string;
  "data-testid"?: string;
}

/** Enabled/disabled pill that flips state on click. */
export function StatusToggle({ enabled, onToggle, enabledLabel, disabledLabel, disabled, title, ...rest }: StatusToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={onToggle}
      disabled={disabled}
      title={title}
      data-testid={rest["data-testid"]}
      className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${
        enabled
          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
          : "border-[var(--surface-border)] bg-[var(--surface-muted)] text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      <span className={`size-2 rounded-full ${enabled ? "bg-emerald-500" : "bg-[var(--text-muted)]"}`} />
      {enabled ? enabledLabel : disabledLabel}
    </button>
  );
}
