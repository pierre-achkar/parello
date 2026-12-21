import { useEffect, useState } from "react";

import { api } from "../api";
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
}

export function Dictation({
  capabilities, capabilitiesError, dictationKey, dictationKeyProblem, onFixDictationKey, dictationKeyRecoveryLabel = "Open System Settings",
  onChangeShortcut, onOpenRewrites, language, languages, onSaveLanguage, setupNeedsAttention, permissionProblem, onFinishSetup, onSetupPermissions,
}: Props) {
  const history = useDictationHistory();
  const [rewrite, setRewrite] = useState("");
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [languageError, setLanguageError] = useState("");
  const prefs = history.preferences;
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
  let problem = "";
  let reason = "";
  if (capabilitiesError) {
    [status, problem, reason] = ["Not ready", "Dictation isn’t ready", capabilitiesError];
  } else if (capabilities?.stt.status === "unavailable") {
    [status, problem, reason] = ["Not ready", "Dictation isn’t ready", capabilities.stt.error || "Speech recognition isn’t set up on this Mac."];
  } else if (capabilities && setupNeedsAttention) {
    [status, problem, reason] = ["Setup needed", "Speech setup isn’t finished", "Finish speech setup to dictate on this Mac."];
  } else if (capabilities && permissionProblem) {
    [status, problem, reason] = ["Permission needed", "Dictation needs a permission", permissionProblem];
  } else if (capabilities) {
    ready = true;
    status = "Ready";
  }

  const off = prefs && (prefs.cleanup_mode ? prefs.cleanup_mode === "off" : !prefs.cleanup_enabled);
  const keycaps = dictationKey
    ? bindingParts(dictationKey).map((part, index) => <Keycap key={`${part}-${index}`}>{part}</Keycap>)
    : null;

  useEffect(() => {
    let current = true;
    api.listTransforms()
      .then(({ transforms, selected_transform_id }) => {
        if (current) setRewrite(transforms.find((item) => item.id === selected_transform_id)?.name ?? "Minimal cleanup");
      })
      .catch(() => { if (current) setRewrite("Unavailable"); });
    return () => { current = false; };
  }, []);

  return (
    <div className="list-page">
      <div className="list-head">
        <div>
          <h1>Dictation</h1>
          <p className="list-lede">Speak into any app. Audio is never kept.</p>
        </div>
        <div className="dc-status" role="status">
          <span className={`list-dot ${ready ? "is-ok" : "is-warn"}`} aria-hidden="true" />
          <span>{status}</span>
          {keycaps && (
            <>
              <span className="dc-status__sep" />
              <span>Hold {keycaps} to dictate</span>
            </>
          )}
        </div>
      </div>

      {problem && (
        <Alert tone="warn" title={problem} actions={status === "Permission needed" ? (
          <button type="button" className="list-btn" onClick={onSetupPermissions ?? onFinishSetup}>Set up dictation</button>
        ) : setupNeedsAttention && (
          <button type="button" className="list-btn" onClick={onFinishSetup}>Finish speech setup</button>
        )}>{reason}</Alert>
      )}
      {dictationKeyProblem && (
        <Alert tone="error" title="The shortcut isn’t working" actions={onFixDictationKey && (
          <button type="button" className="list-btn" onClick={onFixDictationKey}>{dictationKeyRecoveryLabel}</button>
        )}>{dictationKeyProblem}</Alert>
      )}
      {history.preferencesError && <p className="dc-fn-hint">Dictation settings aren’t available right now.</p>}

      <section className="tool-card dc-settings" aria-label="Dictation settings">
        <div className="dc-set">
          <span className="dc-set__label">Shortcut</span>
          <div className="dc-set__val">
            {keycaps ?? <span>Not available</span>}
            <button type="button" className="list-btn is-plain" aria-label="Change dictation shortcut"
              onClick={(event) => { event.currentTarget.focus(); onChangeShortcut(); }}>Change</button>
          </div>
          <span className="dc-set__sub">Hold to talk · double-press for hands-free</span>
        </div>
        <div className="dc-set">
          <label className="dc-set__label" htmlFor="dictation-language">Language</label>
          <div className="dc-set__val">
            <select id="dictation-language" value={language ?? ""}
              disabled={language === null || !supported.length || savingLanguage}
              onChange={(event) => void saveLanguage(event.currentTarget.value)}>
              {language === null && <option value="">Unavailable</option>}
              <option value="auto">Detect automatically</option>
              {language && language !== "auto" && !supported.some(({ code }) => code === language)
                && <option value={language}>{language}</option>}
              {supported.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
            </select>
          </div>
          {languageError
            ? <span className="dc-set__sub is-error" role="alert">{languageError}</span>
            : <span className="dc-set__sub">Or let Parello detect it</span>}
        </div>
        <div className="dc-set">
          <span className="dc-set__label">Cleanup</span>
          <div className="dc-set__val">
            <strong>{off ? "Off" : rewrite}</strong>
            <button type="button" className="list-btn is-plain" aria-label="Change cleanup" onClick={onOpenRewrites}>Change</button>
          </div>
          {!off && <span className="dc-set__sub">Runs on this Mac after each dictation</span>}
        </div>
      </section>
      {dictationKey === "fn" && (
        <p className="dc-fn-hint">To use <Keycap>fn</Keycap>, set “Press the globe (fn) key to” to Do Nothing in System Settings › Keyboard.</p>
      )}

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
