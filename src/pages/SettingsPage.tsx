import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useAppContext } from "../app/AppContext";
import { useAsyncEffect } from "../app/useAsyncEffect";
import { DEFAULT_PROMPT, DEFAULT_SETTINGS, type AppSettings } from "../app/types";
import { Icon } from "../components/Icon";
import { SegmentedControl } from "../components/SegmentedControl";
import { createGlossaryEntries, parseGlossaryText, serializeGlossaryText } from "../services/glossary";
import { TranslationAdapter } from "../services/translation";
import { aggregateTotalUsage, formatTokens, sumModelUsage, usageStore, useApiUsage } from "../storage/usageStore";

const REVIEW_CHOICES = [{ value: true, label: "On" }, { value: false, label: "Off" }];
const TEXT_INPUTS = [
  { field: "targetLanguage", id: "target-language", label: "Target language", cls: "input", placeholder: "Chinese (Simplified)" },
  { field: "baseUrl", id: "base-url", label: "Base URL", cls: "input fig" },
  { field: "apiKey", id: "api-key", label: "API key", cls: "input fig", type: "password", action: true },
  { field: "model", id: "model", label: "Model", cls: "input fig" },
  { field: "dossierModel", id: "dossier-model", label: "Dossier model", cls: "input fig", placeholder: "Same as Model" },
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
  const allUsage = useApiUsage();
  const usageByModel = Object.entries(aggregateTotalUsage(allUsage)).sort((a, b) => b[1].totalTokens - a[1].totalTokens);
  const totalUsage = sumModelUsage(Object.fromEntries(usageByModel));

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
      setMessage("Saved");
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

  return (
    <form className="settings-form" onSubmit={e => void handleSubmit(e)}>
      <section className="settings-group">
        <div className="settings-group-head">
          <h3 className="library-section-title">Translation</h3>
          <span className="settings-group-note">Stored locally in this browser</span>
        </div>
        <div className="settings-card">
          {TEXT_INPUTS.map(f => {
            const input = (
              <input
                id={f.id} className={f.cls}
                type={"type" in f ? f.type : undefined}
                placeholder={"placeholder" in f ? f.placeholder : undefined}
                {...textField(f.field)}
              />
            );
            return (
              <div className="settings-row" key={f.field}>
                <label htmlFor={f.id}>{f.label}</label>
                {"action" in f ? (
                  <div className="input-with-action">
                    {input}
                    <button className="button secondary compact" type="button" onClick={() => void handleTestConnection()} disabled={testing}>
                      {testing ? "Testing…" : "Test"}
                    </button>
                  </div>
                ) : input}
              </div>
            );
          })}
          <div className="settings-row">
            <span>Literary rewrite</span>
            <SegmentedControl
              label="Literary rewrite" name="refine-translation" options={REVIEW_CHOICES}
              value={draft.refineTranslation !== false}
              onChange={refineTranslation => setDraft(cur => ({ ...cur, refineTranslation }))}
            />
          </div>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h3 className="library-section-title">API usage</h3>
          {usageByModel.length > 0 ? (
            <button className="button ghost compact" type="button" onClick={() => usageStore.reset()}>
              Reset
            </button>
          ) : (
            <span className="settings-group-note">Tracked locally per model</span>
          )}
        </div>
        <div className="settings-card">
          {usageByModel.length === 0 ? (
            <div className="settings-row settings-usage-empty">
              <span className="muted">No API usage recorded yet.</span>
            </div>
          ) : (
            <>
              {usageByModel.map(([modelName, u]) => (
                <div className="settings-row settings-usage-row" key={modelName}>
                  <span className="fig settings-usage-model">{modelName}</span>
                  <span className="fig muted settings-usage-meta">
                    {u.requests} req · in {formatTokens(u.promptTokens)} · out {formatTokens(u.completionTokens)}
                    {u.thinkingTokens > 0 ? ` · think ${formatTokens(u.thinkingTokens)}` : ""}
                    {" · "}<strong>{formatTokens(u.totalTokens)}</strong>
                  </span>
                </div>
              ))}
              {usageByModel.length > 1 && (
                <div className="settings-row settings-usage-row settings-usage-total">
                  <span>Total</span>
                  <span className="fig settings-usage-meta">
                    {totalUsage.requests} req · in {formatTokens(totalUsage.promptTokens)} · out {formatTokens(totalUsage.completionTokens)}
                    {totalUsage.thinkingTokens > 0 ? ` · think ${formatTokens(totalUsage.thinkingTokens)}` : ""}
                    {" · "}<strong>{formatTokens(totalUsage.totalTokens)}</strong>
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      <details className="settings-card settings-advanced">
        <summary className="settings-advanced-summary">
          <span>Prompt &amp; global glossary</span>
          <span className="settings-chevron" aria-hidden="true"><Icon name="chevron-right" size={15} /></span>
        </summary>
        <div className="settings-advanced-body">
          <div className="field">
            <div className="field-header">
              <label htmlFor="translation-prompt">Translation prompt</label>
              {draft.prompt !== DEFAULT_PROMPT && (
                <button className="button ghost compact" type="button" onClick={() => setDraft(cur => ({ ...cur, prompt: DEFAULT_PROMPT }))}>Reset prompt</button>
              )}
            </div>
            <textarea id="translation-prompt" className="textarea" {...textField("prompt")} />
          </div>
          <label className="field">
            <span>Global glossary <span className="muted">(one per line: source = target | note)</span></span>
            <textarea
              className="textarea glossary-textarea"
              value={globalGlossaryText}
              onChange={e => setGlobalGlossaryText(e.target.value)}
              placeholder={"Kaladin = 卡拉丁\nShallan = 莎兰\nBridge Four = 桥四 | 团队名"}
            />
          </label>
        </div>
      </details>

      <div className="settings-actions">
        <button className="button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
        <button className="button ghost" type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>Reset to defaults</button>
        {verifiedAt && <span className="settings-badge ok">Connected</span>}
        {message && !verifiedAt && <span className="settings-badge">{message}</span>}
      </div>
    </form>
  );
}
