import { Fragment, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useAppContext } from "../app/AppContext";
import { useAsyncEffect } from "../app/useAsyncEffect";
import { DEFAULT_PROMPT, DEFAULT_SETTINGS, type AppSettings, type ThemeId } from "../app/types";
import { RuleHeading } from "../components/RuleHeading";
import { SegmentedControl } from "../components/SegmentedControl";
import { createGlossaryEntries, parseGlossaryText, serializeGlossaryText } from "../services/glossary";
import { TranslationAdapter } from "../services/translation";

const FONT_OPTIONS = [
  ['"Lora", Georgia, serif', "Lora — book serif"],
  ['"Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif', "Iowan Old Style"],
  ['"Charter", "Bitstream Charter", Georgia, serif', "Charter"],
  ['"Hoefler Text", "Baskerville Old Face", Garamond, serif', "Hoefler Text"],
  ['"Athelas", "Palatino", "Palatino Linotype", serif', "Athelas"],
  ['"Palatino", "Palatino Linotype", "Book Antiqua", serif', "Palatino"],
  ['"Baskerville", "Times New Roman", serif', "Baskerville"],
  ['Georgia, "Times New Roman", serif', "Georgia"],
  ['"Avenir Next", "Segoe UI", sans-serif', "Avenir Next — sans"],
  ['"Optima", "Segoe UI", "Helvetica Neue", sans-serif', "Optima — sans"],
  ['"Seravek", "Segoe UI", "Helvetica Neue", sans-serif', "Seravek — sans"],
] as const;
const THEMES: { value: ThemeId; label: string }[] = [{ value: "paper", label: "Paper" }, { value: "night", label: "Night" }, { value: "forest", label: "Forest" }];
const REVIEW_CHOICES = [{ value: true, label: "On" }, { value: false, label: "Off" }];
const READING_RANGES = [
  { field: "fontSize", label: "Text size", id: "text-size", min: 14, max: 28, step: undefined },
  { field: "lineHeight", label: "Line height", id: "line-height", min: 1.3, max: 2.2, step: 0.05 },
  { field: "pagePadding", label: "Page margins", id: "page-margins", min: 8, max: 56, step: 2 },
] as const;
const TEXT_INPUTS = [
  { field: "targetLanguage", id: "target-language", label: "Target language", cls: "input", placeholder: "Chinese (Simplified)" },
  { field: "baseUrl", id: "base-url", label: "Base URL", cls: "input fig" },
  { field: "apiKey", id: "api-key", label: "API key", cls: "input fig", type: "password", action: true },
  { field: "model", id: "model", label: "Model", cls: "input fig" },
  { field: "refineModel", id: "refine-model", label: "Review model", cls: "input fig", placeholder: "Same as Model" },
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

  const textField = (field: "targetLanguage" | "baseUrl" | "apiKey" | "model" | "refineModel" | "fontFamily" | "prompt") => ({
    value: draft[field] ?? "",
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setDraft(cur => ({ ...cur, [field]: e.target.value })),
  });

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setSaving(true);
    try {
      const now = new Date().toISOString();
      await saveSettings({ ...draft, updatedAt: now });
      await glossaryRepository.replaceEntries(
        "global",
        createGlossaryEntries({ lines: parseGlossaryText(globalGlossaryText), scope: "global", targetLanguage: settings.targetLanguage, now }),
        settings.targetLanguage,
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
          <p className="settings-hint">Credentials are stored in this browser only. Direct calls need the API to allow CORS.</p>
        </div>

        <section className="settings-section">
          <RuleHeading>Reading</RuleHeading>
          <div className="settings-fields">
            <label htmlFor="reading-typeface">Reading typeface</label>
            <select id="reading-typeface" className="select" {...textField("fontFamily")}>
              {FONT_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
              {FONT_OPTIONS.every(([val]) => val !== draft.fontFamily) && <option value={draft.fontFamily}>{draft.fontFamily}</option>}
            </select>

            {READING_RANGES.map(({ field, label, id, min, max, step }) => {
              const pct = Math.min(100, Math.max(0, ((draft[field] - min) / (max - min)) * 100));
              return (
                <Fragment key={field}>
                  <label htmlFor={id}>{label}</label>
                  <div className="range-field">
                    <input
                      id={id} type="range" min={min} max={max} step={step} value={draft[field]}
                      style={{ background: `linear-gradient(to right, var(--accent) 0 ${pct}%, var(--panel-border) ${pct}% 100%)` }}
                      onChange={e => setDraft(cur => ({ ...cur, [field]: Number(e.target.value) || DEFAULT_SETTINGS[field] }))}
                    />
                    <span className="fig range-value">
                      {field === "lineHeight" ? draft[field].toFixed(2) : `${draft[field]} px`}
                    </span>
                  </div>
                </Fragment>
              );
            })}
            <span>Theme</span>
            <SegmentedControl label="Theme" name="theme" options={THEMES} value={draft.theme}
              onChange={theme => setDraft(cur => ({ ...cur, theme }))} />
          </div>
        </section>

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
            <span>Review pass</span>
            <SegmentedControl label="Review pass" name="refine-translation" options={REVIEW_CHOICES}
              value={draft.refineTranslation !== false} onChange={refineTranslation => setDraft(cur => ({ ...cur, refineTranslation }))} />
          </div>

          <p className="settings-hint">
            With the review on, each finished batch is read back against the source and its worst few
            lines are corrected — a handful per batch, not a line-by-line proofread, so a line can be
            wrong and still go by. Costs about three times the requests and the time. To put one line in
            front of the reviewer on its own, use Review line in the reader.
          </p>
          {verifiedAt && (
            <div className="verified-line">
              Connection verified {verifiedMins < 1 ? "just now" : `${verifiedMins} minute${verifiedMins === 1 ? "" : "s"} ago`}
            </div>
          )}
          {message && <p className="settings-hint">{message}</p>}
        </section>

        <section className="settings-section">
          <RuleHeading>Prompt &amp; glossary</RuleHeading>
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
        </section>

        <div className="settings-actions">
          <button className="button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
          <button className="button ghost" type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>Reset to defaults</button>
        </div>
      </div>

      <aside className="settings-preview">
        <RuleHeading>Preview</RuleHeading>
        <div className={`preview-plate theme-${draft.theme}`} style={{
          fontFamily: draft.fontFamily, fontSize: `${draft.fontSize}px`,
          lineHeight: String(draft.lineHeight), paddingInline: `${draft.pagePadding}px`,
        }}>
          <div className="kicker muted">Chapter preview</div>
          <h3>The Shattered Plains</h3>
          <p>
            Kaladin looked east over the broken landscape, wind tugging at his coat while the bridge crews
            assembled below. He had learned to judge a day by the rhythm of boots, shouted orders, and the
            quiet space between commands.
          </p>
          <blockquote>“Steady,” he said. “Let the line breathe before it moves.”</blockquote>
        </div>
        <p className="settings-hint">Typeface, size, leading and margins apply as you move them.</p>
      </aside>
    </form>
  );
}
