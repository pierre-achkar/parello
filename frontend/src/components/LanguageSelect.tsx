import type { Language } from "../types";

interface Props {
  value: string;
  /** Languages the model supports, alphabetical. */
  options: Language[];
  /** Recently used codes, most recent first; ones the model lacks are left out. */
  recent: string[];
  onChange: (code: string) => void;
  disabled?: boolean;
}

/** "Detect automatically", then Recently used, then every supported language. */
export function LanguageSelect({ value, options, recent, onChange, disabled }: Props) {
  const byCode = new Map(options.map((item) => [item.code, item]));
  const recents = recent.map((code) => byCode.get(code)).filter((item): item is Language => !!item);
  const others = options.filter((item) => !recents.includes(item));
  return (
    <label className="tr-option" title="Used for recordings and imported files">
      <span>Language</span>
      <select aria-label="Language" value={byCode.has(value) ? value : "auto"} disabled={disabled}
              onChange={(event) => onChange(event.currentTarget.value)}>
        <option value="auto">Detect automatically</option>
        {recents.length > 0 && (
          <optgroup label="Recently used">
            {recents.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
          </optgroup>
        )}
        <optgroup label={`All ${options.length} languages`}>
          {others.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
        </optgroup>
      </select>
    </label>
  );
}
