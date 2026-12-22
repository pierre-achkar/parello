interface Props {
  children: string;
  className?: string;
}

export function Keycap({ children, className }: Props) {
  return <kbd className={className ? `flow-keycap ${className}` : "flow-keycap"}>{children}</kbd>;
}
