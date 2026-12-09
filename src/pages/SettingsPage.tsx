import { Fragment, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useAppContext } from "../app/AppContext";
import { useAsyncEffect } from "../app/useAsyncEffect";
import { DEFAULT_PROMPT, DEFAULT_SETTINGS, type AppSettings } from "../app/types";
import { RuleHeading } from "../components/RuleHeading";
import { SegmentedControl } from "../components/SegmentedControl";
import { createGlossaryEntries, parseGlossaryText, serializeGlossaryText } from "../services/glossary";
import { TranslationAdapter } from "../services/translation";

const REVIEW_CHOICES = [{ value: true, label: "On" }, { value: false, label: "Off" }];
const TEXT_INPUTS = [
  { field: "targetLanguage", id: "target-language", label: "Target language", cls: "input", placeholder: "Chinese (Simplified)" },
  { field: "baseUrl", id: "base-url", label: "Base URL", cls: "input fig" },
  { field: "apiKey", id: "api-key", label: "API key", cls: "input fig", type: "password", action: true },
  { field: "model", id: "model", label: "Model", cls: "input fig" },
  { field: "dossierModel", id: "dossier-model", label: "Dossier model", cls: "input fig", placeholder: "Same as Model (e.g. gemini-4-neon)" },
] as const;
const translationAdapter = new TranslationAdapter();

export function SettingsPage() {
  const { settings, saveSettings, glossaryRepository } = useAppContext();
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [globalGlossaryText, setGlobalGlossaryText] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [verifiedAt, setVerifiedAt] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => { setDraft(settings); }, [settings]);
  useAsyncEffect(async signal => {
    const entries = await glossaryRepository.listGlobalEntries(settings.targetLanguage);
    if (!signal.aborted) setGlobalGlossaryText(serializeGlossaryText(entries));
  }, [glossaryRepository, settings.targetLanguage]);
  useEffect(() => { setVerifiedAt(null); }, [draft.baseUrl, draft.apiKey, draft.model]);

  const textField = (field: "targetLanguage" | "baseUrl" | "apiKey" | "model" | "dossierModel" | "prompt") => ({
    value: draft[field] ?? "",
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setDraft(cur => ({ ...cur, [field]: e.target.value })),
  });

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setSaving(true);
    try {
      const now = new Date().toISOString();
      await saveSettings({ ...draft, updatedAt: now });
      await glossaryRepository.replaceEntries(
        "global",
        createGlossaryEntries({ lines: parseGlossaryText(globalGlossaryText), scope: "global", targetLanguage: draft.targetLanguage, now }),
        draft.targetLanguage,
      );
      setMessage("Settings saved locally.");
    } finally { setSaving(false); }
  }

  async function handleTestConnection() {
    setTesting(true); setMessage(null);
    try {
      const result = await translationAdapter.testConnection(draft);
      setVerifiedAt(Date.now()); setMessage(result.message);
    } catch (err) {
      setVerifiedAt(null); setMessage(err instanceof Error ? err.message : "Connection test failed.");
    } finally { setTesting(false); }
  }

  const verifiedMins = verifiedAt ? Math.round((Date.now() - verifiedAt) / 60_000) : 0;

  return (
    <form className="settings-form" onSubmit={e => void handleSubmit(e)}>
      <div className="settings-column">
        <div>
          <h2 className="section-title">Settings</h2>
          <p className="settings-hint">
            Credentials stay in this browser. Typeface, theme, and reading layout live in the reader's Aa menu.
          </p>
        </div>

        <section className="settings-section">
          <RuleHeading>Translation</RuleHeading>
          <div className="settings-fields">
            {TEXT_INPUTS.map(f => {
              const input = <input id={f.id} className={f.cls} type={"type" in f ? f.type : undefined} placeholder={"placeholder" in f ? f.placeholder : undefined} {...textField(f.field)} />;
              return (
                <Fragment key={f.field}>
                  <label htmlFor={f.id}>{f.label}</label>
                  {"action" in f ? (
                    <div className="input-with-action">
                      {input}
                      <button className="button secondary" type="button" onClick={() => void handleTestConnection()} disabled={testing}>
                        {testing ? "Testing…" : "Test"}
                      </button>
                    </div>
                  ) : input}
                </Fragment>
              );
            })}
            <span>Literary rewrite</span>
            <SegmentedControl label="Literary rewrite" name="refine-translation" options={REVIEW_CHOICES}
              value={draft.refineTranslation !== false} onChange={refineTranslation => setDraft(cur => ({ ...cur, refineTranslation }))} />
          </div>

          <p className="settings-hint">
            Each book is analyzed once into a compact translation dossier (cast, canon terms, voice). With literary
            rewrite on, every batch streams a faithful draft first, then refines all lines into natural prose.
          </p>
          {verifiedAt && (
            <div className="verified-line">
              Connection verified {verifiedMins < 1 ? "just now" : `${verifiedMins} minute${verifiedMins === 1 ? "" : "s"} ago`}
            </div>
          )}
          {message && <p className="settings-hint">{message}</p>}
        </section>

        <details className="settings-advanced">
          <summary className="settings-advanced-summary">Advanced: prompt &amp; global glossary</summary>
          <div className="settings-section settings-advanced-body">
            <div className="field">
              <div className="field-header">
                <label htmlFor="translation-prompt">Translation prompt</label>
                {draft.prompt !== DEFAULT_PROMPT && (
                  <button className="button ghost" type="button" onClick={() => setDraft(cur => ({ ...cur, prompt: DEFAULT_PROMPT }))}>Reset prompt</button>
                )}
              </div>
              <textarea id="translation-prompt" className="textarea" {...textField("prompt")} />
            </div>
            <label className="field">
              <span>Global glossary — one entry per line, <span className="fig">source = target | note</span></span>
              <textarea className="textarea glossary-textarea" value={globalGlossaryText} onChange={e => setGlobalGlossaryText(e.target.value)}
                placeholder={"Kaladin = 卡拉丁\nShallan = 莎兰\nBridge Four = 桥四 | 团队名"} />
            </label>
            <p className="settings-hint">A book's own terms override these.</p>
          </div>
        </details>

        <div className="settings-actions">
          <button className="button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
          <button className="button ghost" type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>Reset to defaults</button>
        </div>
      </div>
    </form>
  );
}
