import { useEffect, useRef, useState } from "react";

import { DictationHistory } from "../components/DictationHistory";
import { Keycap } from "../components/ui/Keycap";
import { bindingParts, FN_NOTE } from "../dictation/binding";
import { useDictationHistory } from "../hooks/useDictationHistory";
import { SearchIcon } from "../icons";
import type { DictationCapabilities, Language } from "../types";

interface Props {
  capabilities: DictationCapabilities | null;
  capabilitiesError: string;
  dictationKey: string | null;
  /** Why the dictation key is not listening, or null when it works. */
  dictationKeyProblem?: string | null;
  onFixDictationKey?: () => void;
  dictationKeyRecoveryLabel?: string;
  onChangeShortcut: () => void;
  language: string | null;
  languages: Language[];
  onSaveLanguage: (language: string) => Promise<void>;
  setupNeedsAttention: boolean;
  permissionProblem?: string | null;
  onFinishSetup: () => void;
  onSetupPermissions?: () => void;
}

export function Dictation({
  capabilities, capabilitiesError, dictationKey, dictationKeyProblem, onFixDictationKey, dictationKeyRecoveryLabel = "Open System Settings",
  onChangeShortcut, language, languages, onSaveLanguage, setupNeedsAttention, permissionProblem, onFinishSetup, onSetupPermissions,
}: Props) {
  const history = useDictationHistory();
  const searchRef = useRef<HTMLInputElement>(null);
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [languageError, setLanguageError] = useState("");
  const prefs = history.preferences;
  const profile = prefs ? `${prefs.stt_profile === "fast" ? "Fast" : "Accurate"} profile · Cleanup ${prefs.cleanup_enabled ? "on" : "off"}` : "";
  const supported = languages.filter((item) => item.code !== "auto");

  async function saveLanguage(code: string) {
    setSavingLanguage(true);
    setLanguageError("");
    try { await onSaveLanguage(code); }
    catch (error) { setLanguageError(error instanceof Error ? error.message : "The dictation language could not be saved."); }
    finally { setSavingLanguage(false); }
  }

  let ready = false;
  let status = "Checking…";
  let reason = "";
  if (capabilitiesError) {
    status = "Not ready";
    reason = capabilitiesError;
  } else if (capabilities?.stt.status === "unavailable") {
    status = "Not ready";
    reason = capabilities.stt.error || "Speech recognition isn’t set up on this Mac.";
  } else if (capabilities && setupNeedsAttention) {
    status = "Setup needed";
    reason = "Finish speech setup to dictate on this Mac.";
  } else if (capabilities && permissionProblem) {
    status = "Permission needed";
    reason = permissionProblem;
  } else if (capabilities) {
    ready = true;
    status = "Ready";
  }

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);

  return (
    <div className="list-page">
      <h1>Dictation</h1>
      <p className="list-lede">Speak into any app. Audio is never kept.</p>

      <section className="list-group dictation-settings" aria-labelledby="dictation-settings-title">
        <h2 className="list-heading" id="dictation-settings-title">Dictation settings</h2>
        <div className="list-row" role="status">
          <span className={`list-dot${ready ? " is-ok" : ""}`} aria-hidden="true" />
          <div className="list-grow">
            <div className="list-title">{status}</div>
            {reason && <div className="list-sub is-warn">{reason}</div>}
            {profile && <div className="list-sub">{profile}</div>}
            {history.preferencesError && <div className="list-sub">Dictation settings aren’t available right now.</div>}
          </div>
          {status === "Permission needed" ? (
            <button type="button" className="list-btn" onClick={onSetupPermissions ?? onFinishSetup}>Set up dictation</button>
          ) : setupNeedsAttention && (
            <button type="button" className="list-btn" onClick={onFinishSetup}>Finish speech setup</button>
          )}
        </div>
        <div className="list-row">
          <div className="list-grow">
            <div className="list-title">Shortcut</div>
            <div className="list-sub">Hold to talk. Double-press for hands-free.</div>
            {dictationKeyProblem && <div className="list-sub is-warn" role="alert">{dictationKeyProblem}</div>}
            {dictationKey === "fn" && <div className="list-sub">{FN_NOTE}</div>}
          </div>
          {dictationKeyProblem && onFixDictationKey && (
            <button type="button" className="list-btn" onClick={onFixDictationKey}>{dictationKeyRecoveryLabel}</button>
          )}
          <div className="dictation-change">
            {dictationKey
              ? bindingParts(dictationKey).map((part, index) => <Keycap key={`${part}-${index}`}>{part}</Keycap>)
              : <span className="list-sub">Not available</span>}
            <button type="button" className="list-btn" aria-label="Change dictation shortcut"
              onClick={(event) => { event.currentTarget.focus(); onChangeShortcut(); }}>Change</button>
          </div>
        </div>
        <div className="list-row dictation-language">
          <div className="list-grow">
            <label className="list-title" htmlFor="dictation-language">Dictation language</label>
            <div className="list-sub" id="dictation-language-help">Choose a language or let Parello detect it.</div>
            {languageError && <p className="list-sub is-error" role="alert">{languageError}</p>}
          </div>
          <select id="dictation-language" value={language ?? ""} aria-describedby="dictation-language-help"
            disabled={language === null || !supported.length || savingLanguage} onChange={(event) => void saveLanguage(event.currentTarget.value)}>
            {language === null && <option value="">Unavailable</option>}
            <option value="auto">Detect automatically</option>
            {language && language !== "auto" && !supported.some(({ code }) => code === language)
              && <option value={language}>{language}</option>}
            {supported.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
          </select>
        </div>
      </section>

      <div className="list-tools">
        <label className="list-search">
          <SearchIcon />
          <input id="dictation-search" type="search" placeholder="Search your dictations"
                 aria-label="Search your dictations"
                 ref={searchRef}
                 value={history.searchInput}
                 onChange={(event) => history.setSearchInput(event.currentTarget.value)}
                 onKeyDown={(event) => {
                   if (event.key === "Escape" && history.searchInput) {
                     event.preventDefault();
                     history.setSearchInput("");
                   }
                 }} />
          <kbd aria-hidden="true">⌘K</kbd>
        </label>
        {history.searchInput && (
          <button type="button" className="list-btn is-plain"
                  onClick={() => history.setSearchInput("")}>Clear</button>
        )}
      </div>

      <DictationHistory
        items={history.items}
        loading={history.loading}
        loadingMore={history.loadingMore}
        error={history.error}
        query={history.query}
        emptyDescription={history.preferences?.history_enabled === false
          ? "Dictation history is turned off in settings. New dictations won’t be saved here."
          : "Use your shortcut in any app. Your dictations will appear here."}
        nextCursor={history.nextCursor}
        onLoadMore={() => void history.loadMore()}
        onDelete={history.remove}
        onRetryCleanup={history.retryCleanup}
        onUseOriginal={history.useOriginal}
        onReload={history.reload}
      />
    </div>
  );
}
