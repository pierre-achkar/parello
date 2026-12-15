interface Props {
  children: string;
}

export function Keycap({ children }: Props) {
  return <kbd className="flow-keycap">{children}</kbd>;
}
