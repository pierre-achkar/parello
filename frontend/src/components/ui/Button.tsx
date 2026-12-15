import type { ButtonHTMLAttributes } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "outline";

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
}

export function Button({ variant = "secondary", className = "", type = "button", ...props }: Props) {
  return (
    <button
      {...props}
      type={type}
      className={`flow-button flow-button--${variant}${className ? ` ${className}` : ""}`}
    />
  );
}
