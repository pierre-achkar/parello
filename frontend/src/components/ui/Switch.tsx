interface Props {
  label: string;
  checked: boolean;
  disabled?: boolean;
  id?: string;
  onChange: (checked: boolean) => void;
}

/** A Mac-style on/off switch. The input is a real checkbox so it keeps native keyboard and screen-reader behaviour. */
export function Switch({ label, checked, disabled, id, onChange }: Props) {
  return (
    <label className="sw">
      <input id={id} type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)} />
      <span aria-hidden="true" />
    </label>
  );
}
