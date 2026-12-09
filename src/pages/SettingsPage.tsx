import { SegmentedControl } from "../components/SegmentedControl";
import { RuleHeading } from "../components/RuleHeading";
import { useAsyncEffect } from "../app/useAsyncEffect";
import { Fragment, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { DEFAULT_PROMPT, DEFAULT_SETTINGS, type AppSettings, type ThemeId } from "../app/types";
import { useAppContext } from "../app/AppContext";
import { createGlossaryEntries, parseGlossaryText, serializeGlossaryText } from "../services/glossary";
import { TranslationAdapter } from "../services/translation";

/**
 * Faces for the source column, which is the Latin one — a CJK source is set in
 * a face chosen by its own language and none of this reaches it.
 *
 * Each was checked for actually being installed rather than assumed: the list
 * used to offer IBM Plex Sans, which is not on macOS, so choosing it changed
 * the page to Trebuchet MS and looked like the setting was broken. Every entry
 * still carries a fallback chain for the machines where the first name is
 * missing.
 */
const FONT_OPTIONS: { value: string; label: string }[] = [
  { value: '"Lora", Georgia, serif', label: "Lora — book serif" },
  { value: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif', label: "Iowan Old Style" },
  { value: '"Charter", "Bitstream Charter", Georgia, serif', label: "Charter" },
  { value: '"Hoefler Text", "Baskerville Old Face", Garamond, serif', label: "Hoefler Text" },
  { value: '"Athelas", "Palatino", "Palatino Linotype", serif', label: "Athelas" },
  { value: '"Palatino", "Palatino Linotype", "Book Antiqua", serif', label: "Palatino" },
  { value: '"Baskerville", "Times New Roman", serif', label: "Baskerville" },
  { value: 'Georgia, "Times New Roman", serif', label: "Georgia" },
  { value: '"Avenir Next", "Segoe UI", sans-serif', label: "Avenir Next — sans" },
  { value: '"Optima", "Segoe UI", "Helvetica Neue", sans-serif', label: "Optima — sans" },
  { value: '"Seravek", "Segoe UI", "Helvetica Neue", sans-serif', label: "Seravek — sans" },
];

const THEMES: { value: ThemeId; label: string }[] = [
  { value: "paper", label: "Paper" },
  { value: "night", label: "Night" },
  { value: "forest", label: "Forest" },
];

/** Two states, shown the way the theme is: a switch would be the odd control out. */
const REVIEW_CHOICES: { value: boolean; label: string }[] = [
  { value: true, label: "On" },
  { value: false, label: "Off" },
];

const READING_RANGES = [
  { field: "fontSize", label: "Text size", id: "text-size", min: 14, max: 28, step: undefined },
  { field: "lineHeight", label: "Line height", id: "line-height", min: 1.3, max: 2.2, step: 0.05 },
  { field: "pagePadding", label: "Page margins", id: "page-margins", min: 8, max: 56, step: 2 },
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
  // Settings saved before the review existed have no value here, and are on.
  const reviewOn = draft.refineTranslation !== false;

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  // Reloads when the target language changes: the wording is language-specific,
  // so the textarea always shows the entries for the language in effect.
  useAsyncEffect(async signal => {
    const entries = await glossaryRepository.listGlobalEntries(settings.targetLanguage);
    if (signal.aborted) return;
    setGlobalGlossaryText(serializeGlossaryText(entries));
  }, [glossaryRepository, settings.targetLanguage]);

  // A verification is about one set of credentials; changing any of them
  // retires it rather than leaving a stale reassurance on screen.
  useEffect(() => {
    setVerifiedAt(null);
  }, [draft.baseUrl, draft.apiKey, draft.model]);

  function textField(field: "targetLanguage" | "baseUrl" | "apiKey" | "model" | "fontFamily" | "prompt") {
    return {
      value: draft[field],
      onChange(event: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) {
        const value = event.target.value;
        setDraft(current => ({ ...current, [field]: value }));
      },
    };
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSaving(true);
    try {
      await saveSettings({
        ...draft,
        updatedAt: new Date().toISOString(),
      });
      // Stamped with the language the textarea was loaded under, not the one
      // being switched to in this same submit.
      await glossaryRepository.replaceEntries(
        "global",
        createGlossaryEntries({
          lines: parseGlossaryText(globalGlossaryText),
          scope: "global",
          targetLanguage: settings.targetLanguage,
          now: new Date().toISOString(),
        }),
        settings.targetLanguage,
      );
      setMessage("Settings saved locally.");
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection(): Promise<void> {
    setTesting(true);
    setMessage(null);
    try {
      const result = await translationAdapter.testConnection(draft);
      setVerifiedAt(Date.now());
      setMessage(result.message);
    } catch (testError) {
      setVerifiedAt(null);
      setMessage(testError instanceof Error ? testError.message : "Connection test failed.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <form className="settings-form" onSubmit={(event) => void handleSubmit(event)}>
      <div className="settings-column">
        <div>
          <h2 className="section-title">Settings</h2>
          <p className="settings-hint">
            Credentials are stored in this browser only. Direct calls need the API to allow CORS.
          </p>
        </div>

        <section className="settings-section">
          <RuleHeading>Reading</RuleHeading>
          <div className="settings-fields">
            <label htmlFor="reading-typeface">Reading typeface</label>
            <select
              id="reading-typeface"
              className="select"
              {...textField("fontFamily")}
            >
              {FONT_OPTIONS.map((font) => (
                <option key={font.value} value={font.value}>
                  {font.label}
                </option>
              ))}
              {FONT_OPTIONS.every((font) => font.value !== draft.fontFamily) ? (
                <option value={draft.fontFamily}>{draft.fontFamily}</option>
              ) : null}
            </select>

            {READING_RANGES.map(({ field, label, id, min, max, step }) => (
              <Fragment key={field}>
                <label htmlFor={id}>{label}</label>
                <div className="range-field">
                  <input
                    id={id} type="range" min={min} max={max} step={step}
                    value={draft[field]} style={rangeFill(draft[field], min, max)}
                    onChange={event => {
                      const value = Number(event.target.value) || DEFAULT_SETTINGS[field];
                      setDraft(current => ({ ...current, [field]: value }));
                    }}
                  />
                  <span className="fig range-value">
                    {field === "lineHeight" ? draft[field].toFixed(2) : `${draft[field]} px`}
                  </span>
                </div>
              </Fragment>
            ))}
            <span>Theme</span>
            <SegmentedControl
              label="Theme" name="theme" options={THEMES} value={draft.theme}
              onChange={theme => setDraft(current => ({ ...current, theme }))}
            />
          </div>
        </section>

        <section className="settings-section">
          <RuleHeading>Translation</RuleHeading>
          <div className="settings-fields">
            <label htmlFor="target-language">Target language</label>
            <input
              id="target-language"
              className="input"
              {...textField("targetLanguage")}
              placeholder="Chinese (Simplified)"
            />

            <label htmlFor="base-url">Base URL</label>
            <input
              id="base-url"
              className="input fig"
              {...textField("baseUrl")}
            />

            <label htmlFor="api-key">API key</label>
            <div className="input-with-action">
              <input
                id="api-key"
                className="input fig"
                type="password"
                {...textField("apiKey")}
              />
              <button
                className="button secondary"
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testing}
              >
                {testing ? "Testing…" : "Test"}
              </button>
            </div>

            <label htmlFor="model">Model</label>
            <input
              id="model"
              className="input fig"
              {...textField("model")}
            />

            <span>Review pass</span>
            <SegmentedControl
              label="Review pass" name="refine-translation" options={REVIEW_CHOICES} value={reviewOn}
              onChange={refineTranslation => setDraft(current => ({ ...current, refineTranslation }))}
            />
          </div>

          <p className="settings-hint">
            With the review on, each finished batch is read back against the source and its worst few
            lines are corrected — a handful per batch, not a line-by-line proofread, so a line can be
            wrong and still go by. Costs about three times the requests and the time. To put one line in
            front of the reviewer on its own, use Review line in the reader.
          </p>

          {verifiedAt ? (
            <div className="verified-line">Connection verified {relativeMinutes(verifiedAt)}</div>
          ) : null}
          {message ? <p className="settings-hint">{message}</p> : null}
        </section>

        <section className="settings-section">
          <RuleHeading>Prompt &amp; glossary</RuleHeading>

          <div className="field">
            <div className="field-header">
              <label htmlFor="translation-prompt">Translation prompt</label>
              {draft.prompt !== DEFAULT_PROMPT ? (
                <button
                  className="button ghost"
                  type="button"
                  onClick={() => setDraft((current) => ({ ...current, prompt: DEFAULT_PROMPT }))}
                >
                  Reset prompt
                </button>
              ) : null}
            </div>
            <textarea
              id="translation-prompt"
              className="textarea"
              {...textField("prompt")}
            />
          </div>

          <label className="field">
            <span>
              Global glossary — one entry per line, <span className="fig">source = target | note</span>
            </span>
            <textarea
              className="textarea glossary-textarea"
              value={globalGlossaryText}
              onChange={(event) => setGlobalGlossaryText(event.target.value)}
              placeholder={"Kaladin = 卡拉丁\nShallan = 莎兰\nBridge Four = 桥四 | 团队名"}
            />
          </label>

          <p className="settings-hint">A book's own terms override these.</p>
        </section>

        <div className="settings-actions">
          <button className="button" type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save settings"}
          </button>
          <button className="button ghost" type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>
            Reset to defaults
          </button>
        </div>
      </div>

      <aside className="settings-preview">
        <RuleHeading>Preview</RuleHeading>
        <div
          className={`preview-plate theme-${draft.theme}`}
          style={{
            fontFamily: draft.fontFamily,
            fontSize: `${draft.fontSize}px`,
            lineHeight: String(draft.lineHeight),
            paddingInline: `${draft.pagePadding}px`,
          }}
        >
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

/** The track is a hairline; the read portion of it is the accent. */
function rangeFill(value: number, min: number, max: number): { background: string } {
  const percent = Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100));
  return {
    background: `linear-gradient(to right, var(--accent) 0 ${percent}%, var(--panel-border) ${percent}% 100%)`,
  };
}

function relativeMinutes(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
}
