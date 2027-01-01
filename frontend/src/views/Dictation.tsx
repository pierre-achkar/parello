import { useState } from "react";

import { DictationHistory } from "../components/DictationHistory";
import { Alert } from "../components/ui/Alert";
import { Keycap } from "../components/ui/Keycap";
import { bindingParts } from "../dictation/binding";
import { useDictationHistory } from "../hooks/useDictationHistory";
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
  onOpenRewrites: () => void;
  language: string | null;
  languages: Language[];
  onSaveLanguage: (language: string) => Promise<void>;
  setupNeedsAttention: boolean;
  permissionProblem?: string | null;
  onFinishSetup: () => void;
  onSetupPermissions?: () => void;
  speechProgress?: string;
}

export function Dictation({
  capabilities, capabilitiesError, dictationKey, dictationKeyProblem, onFixDictationKey, dictationKeyRecoveryLabel = "Open System Settings",
  onChangeShortcut, onOpenRewrites, language, languages, onSaveLanguage, setupNeedsAttention, permissionProblem, onFinishSetup, onSetupPermissions, speechProgress,
}: Props) {
  const history = useDictationHistory();
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [languageError, setLanguageError] = useState("");
  const supported = languages.filter((item) => item.code !== "auto");

  async function saveLanguage(code: string) {
    setSavingLanguage(true);
    setLanguageError("");
    try { await onSaveLanguage(code); }
    catch (error) { setLanguageError(error instanceof Error ? error.message : "The dictation language could not be saved."); }
    finally { setSavingLanguage(false); }
  }

  let problem = "";
  let reason = "";
  let needsPermission = false;
  let tone: "warn" | "busy" = "warn";
  // A backend without a ready model: the speech model is what is missing.
  const needsModel = capabilities?.stt.status === "unavailable" && Boolean(capabilities.stt.backend);
  if (capabilitiesError) {
    [problem, reason] = ["Dictation isn’t ready", capabilitiesError];
  } else if (speechProgress && (needsModel || setupNeedsAttention)) {
    tone = "busy";
    [problem, reason] = [speechProgress, "You can dictate as soon as it is ready."];
  } else if (needsModel) {
    [problem, reason] = ["Parello needs its speech model first", "Without it Parello can’t type what you dictate."];
  } else if (capabilities?.stt.status === "unavailable") {
    [problem, reason] = ["Dictation isn’t ready", capabilities.stt.error || "Speech recognition isn’t set up on this Mac."];
  } else if (capabilities && setupNeedsAttention) {
    [problem, reason] = ["Speech setup isn’t finished", "Finish speech setup to dictate on this Mac."];
  } else if (capabilities && permissionProblem) {
    needsPermission = true;
    [problem, reason] = ["Dictation needs a permission", permissionProblem];
  }

  const keycaps = dictationKey
    ? bindingParts(dictationKey).map((part, index) => <Keycap key={`${part}-${index}`}>{part}</Keycap>)
    : null;

  return (
    <div className="list-page">
      <div className="list-head">
        <div>
          <h1>Dictation</h1>
          <p className="list-lede">Speak into any app. Audio is never kept.</p>
        </div>
        <label className="tr-option" title="Used for dictation">
          <span>Language</span>
          <select value={language ?? ""}
            disabled={language === null || !supported.length || savingLanguage}
            onChange={(event) => void saveLanguage(event.currentTarget.value)}>
            {language === null && <option value="">Unavailable</option>}
            <option value="auto">Detect automatically</option>
            {language && language !== "auto" && !supported.some(({ code }) => code === language)
              && <option value={language}>{language}</option>}
            {supported.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
      </div>
      {languageError && <p className="list-caption is-error" role="alert">{languageError}</p>}

      {problem && (
        <Alert tone={tone} title={problem} actions={needsPermission ? (
          <button type="button" className="list-btn" onClick={onSetupPermissions ?? onFinishSetup}>Set up dictation</button>
        ) : (setupNeedsAttention || needsModel) && (
          <button type="button" className="list-btn" onClick={onFinishSetup}>{tone === "busy" ? "View download" : "Finish speech setup"}</button>
        )}>{reason}</Alert>
      )}
      {dictationKeyProblem && (
        <Alert tone="error" title="The shortcut isn’t working" actions={onFixDictationKey && (
          <button type="button" className="list-btn" onClick={onFixDictationKey}>{dictationKeyRecoveryLabel}</button>
        )}>{dictationKeyProblem}</Alert>
      )}
      {history.preferencesError && <p className="list-caption">Dictation settings aren’t available right now.</p>}

      <section className="tool-card dc-shortcut" aria-label="Dictation shortcut">
        <p>{keycaps ? <>Hold {keycaps} to talk · double-press for hands-free</> : "The shortcut isn’t available."}</p>
        <button type="button" className="list-btn is-plain" aria-label="Change dictation shortcut"
          onClick={(event) => { event.currentTarget.focus(); onChangeShortcut(); }}>Change</button>
      </section>
      <p className="dc-rewrites">
        Want your words tidied up or rewritten?{" "}
        <button type="button" className="list-btn is-plain" onClick={onOpenRewrites}>Open Rewrites</button>
      </p>

      <DictationHistory
        items={history.items}
        total={history.total}
        loading={history.loading}
        loadingMore={history.loadingMore}
        error={history.error}
        searchInput={history.searchInput}
        query={history.query}
        onSearch={history.setSearchInput}
        emptyDescription={history.preferences?.history_enabled === false
          ? "Dictation history is turned off in settings. New dictations won’t be saved here."
          : "Nothing dictated yet. Hold your shortcut in any app and start talking."}
        nextCursor={history.nextCursor}
        onLoadMore={() => void history.loadMore()}
        onDelete={history.remove}
        onRetryCleanup={history.retryCleanup}
        onUseOriginal={history.useOriginal}
        onUseCleaned={history.useCleaned}
        onReload={history.reload}
      />
    </div>
  );
}
