import { cn } from "@/lib/utils";
import { type ButtonHTMLAttributes } from "react";

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost" | "outline" | "success";
export type ButtonSize = "xs" | "sm" | "md" | "icon";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "glass-button-primary text-[var(--surface-base)]",
  secondary: "glass-button-secondary text-[var(--text-primary)]",
  danger: "bg-red-500/100 text-white border-none hover:bg-red-600",
  ghost: "glass-button-ghost text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
  outline: "border-[var(--surface-border)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]",
  success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-400",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "rounded px-2 py-0.5 text-[11px]",
  sm: "rounded-md px-3 py-1 text-xs",
  md: "rounded-full px-3.5 py-1.5 text-sm",
  icon: "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md p-0 text-xs",
};

export function Button({
  children,
  type = "button",
  variant = "primary",
  size = "md",
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "font-medium transition-colors duration-200 border disabled:opacity-50 disabled:cursor-not-allowed",
        SIZE_CLASSES[size],
        VARIANT_CLASSES[variant],
        className
      )}
      {...props}
    >
      {children}
    </button>
  );
}
