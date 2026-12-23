// The dictation binding: fn, one modifier on a side, F1–F19, or a modifier combination
// (optionally plus one ordinary key). Identifiers match the native app.

export const COMBINATION_MESSAGE =
  "That combination doesn’t work. Hold ⌃, ⌥, ⇧ or ⌘ with one letter, number or Space.";
export const FN_NOTE =
  "To use fn, set “Press the globe (fn) key to” to Do Nothing in System Settings › Keyboard.";

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "cmd"] as const;
type Modifier = (typeof MODIFIER_ORDER)[number];
const MODIFIER_SYMBOL: Record<Modifier, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const MODIFIER_NAME: Record<Modifier, string> = { ctrl: "control", alt: "option", shift: "shift", cmd: "command" };
const ALIASES: Record<string, Modifier> = {
  ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", shift: "shift", cmd: "cmd", command: "cmd", meta: "cmd",
};

const MODIFIER_CODES: Record<string, { modifier: Modifier; right: boolean }> = {
  ShiftLeft: { modifier: "shift", right: false }, ShiftRight: { modifier: "shift", right: true },
  ControlLeft: { modifier: "ctrl", right: false }, ControlRight: { modifier: "ctrl", right: true },
  AltLeft: { modifier: "alt", right: false }, AltRight: { modifier: "alt", right: true },
  MetaLeft: { modifier: "cmd", right: false }, MetaRight: { modifier: "cmd", right: true },
};

/** Keycap parts for an identifier, e.g. "ctrl+shift+space" → ["⌃", "⇧", "Space"]. */
export function bindingParts(identifier: string): string[] {
  const id = identifier.toLowerCase();
  if (id === "fn") return ["fn"];
  const side = /^(left|right)_(control|option|shift|command)$/.exec(id);
  if (side) {
    const modifier = ALIASES[side[2]];
    return [`${side[1] === "right" ? "Right" : "Left"} ${MODIFIER_SYMBOL[modifier]}`];
  }
  if (/^f\d{1,2}$/.test(id)) return [id.toUpperCase()];
  return id.split("+").filter(Boolean).map((part) => {
    const modifier = ALIASES[part];
    if (modifier) return MODIFIER_SYMBOL[modifier];
    return part === "space" ? "Space" : part === "return" ? "↵" : part.length === 1 ? part.toUpperCase() : part;
  });
}

/** Plain text, e.g. "Right ⌥" or "⌃⇧Space". */
export function bindingText(identifier: string): string {
  const parts = bindingParts(identifier);
  return parts.length > 1 && identifier.includes("+") ? parts.join("") : parts.join(" ");
}

function ordinaryKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  const named: Record<string, string> = {
    Space: "space", Enter: "return", Tab: "tab", Backquote: "grave", Minus: "minus", Equal: "equal",
    BracketLeft: "leftbracket", BracketRight: "rightbracket", Backslash: "backslash", Semicolon: "semicolon",
    Quote: "quote", Comma: "comma", Period: "period", Slash: "slash",
  };
  return named[code] ?? null;
}

/** Names the key that was refused, so a stray key press is recognisable. */
function singleKeyMessage(key: string | null): string {
  const name = key && (key.length === 1 || key === "space") ? bindingParts(key)[0] : null;
  return name ? `${name} doesn’t work on its own. Add ⌃, ⌥ or ⌘, for example ⌥ ${name}.` : "That key doesn’t work on its own. Try one from the list below.";
}

export type BindingResult = { identifier: string } | { error: string };

/** Turns the keys held down (KeyboardEvent.code values) into a binding or an explanation. */
export function bindingFromCodes(codes: string[]): BindingResult {
  const held = [...new Set(codes)];
  // Many Mac keyboards only send F1–F19 while fn is held; that fn is not part of the shortcut.
  const unique = held.some((code) => /^F\d+$/.test(code)) ? held.filter((code) => code !== "Fn") : held;
  if (unique.length === 1 && unique[0] === "Fn") return { identifier: "fn" };
  const modifierKeys = unique.filter((code) => code in MODIFIER_CODES).map((code) => MODIFIER_CODES[code]);
  const others = unique.filter((code) => !(code in MODIFIER_CODES));
  const modifiers = MODIFIER_ORDER.filter((m) => modifierKeys.some((k) => k.modifier === m));

  if (others.length === 0) {
    if (modifierKeys.length === 1) {
      const { modifier, right } = modifierKeys[0];
      return { identifier: `${right ? "right" : "left"}_${MODIFIER_NAME[modifier]}` };
    }
    if (modifiers.length >= 2 && modifiers.length === modifierKeys.length) return { identifier: modifiers.join("+") };
    return { error: COMBINATION_MESSAGE };
  }
  if (others.length > 1) return { error: COMBINATION_MESSAGE };

  const code = others[0];
  const functionKey = /^F([1-9]|1[0-9])$/.exec(code);
  if (functionKey) {
    return modifiers.length === 0 ? { identifier: code.toLowerCase() } : { error: COMBINATION_MESSAGE };
  }
  const key = ordinaryKey(code);
  if (modifiers.length === 0) return { error: singleKeyMessage(key) };
  if (!key || modifiers.length !== modifierKeys.length) return { error: COMBINATION_MESSAGE };
  return { identifier: [...modifiers, key].join("+") };
}

// macOS keeps these for itself (Spotlight, copy, paste).
const RESERVED = new Set(["cmd+space", "cmd+c", "cmd+v"]);
export const reservedBinding = (identifier: string) => RESERVED.has(identifier.toLowerCase());
export const PRESETS = ["fn", "alt+space", "right_command", "f5"] as const;
