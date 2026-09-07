import { useEffect, useState, type FormEvent } from "react";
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
  useEffect(() => {
    let cancelled = false;
    void glossaryRepository.listGlobalEntries(settings.targetLanguage).then((entries) => {
      if (!cancelled) {
        setGlobalGlossaryText(serializeGlossaryText(entries));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [glossaryRepository, settings.targetLanguage]);

  // A verification is about one set of credentials; changing any of them
  // retires it rather than leaving a stale reassurance on screen.
  useEffect(() => {
    setVerifiedAt(null);
  }, [draft.baseUrl, draft.apiKey, draft.model]);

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
      const result = await translationAdapter.testConnection({
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        model: draft.model,
      });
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
          <div className="rule-heading">
            <h6>Reading</h6>
            <span className="rule" />
          </div>
          <div className="settings-fields">
            <label htmlFor="reading-typeface">Reading typeface</label>
            <select
              id="reading-typeface"
              className="select"
              value={draft.fontFamily}
              onChange={(event) => setDraft((current) => ({ ...current, fontFamily: event.target.value }))}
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

            <label htmlFor="text-size">Text size</label>
            <div className="range-field">
              <input
                id="text-size"
                type="range"
                min={14}
                max={28}
                value={draft.fontSize}
                style={rangeFill(draft.fontSize, 14, 28)}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, fontSize: Number(event.target.value) || 18 }))
                }
              />
              <span className="fig range-value">{draft.fontSize} px</span>
            </div>

            <label htmlFor="line-height">Line height</label>
            <div className="range-field">
              <input
                id="line-height"
                type="range"
                min={1.3}
                max={2.2}
                step={0.05}
                value={draft.lineHeight}
                style={rangeFill(draft.lineHeight, 1.3, 2.2)}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, lineHeight: Number(event.target.value) || 1.75 }))
                }
              />
              <span className="fig range-value">{draft.lineHeight.toFixed(2)}</span>
            </div>

            <label htmlFor="page-margins">Page margins</label>
            <div className="range-field">
              <input
                id="page-margins"
                type="range"
                min={8}
                max={56}
                step={2}
                value={draft.pagePadding}
                style={rangeFill(draft.pagePadding, 8, 56)}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, pagePadding: Number(event.target.value) || 24 }))
                }
              />
              <span className="fig range-value">{draft.pagePadding} px</span>
            </div>

            <span>Theme</span>
            <div className="seg" role="group" aria-label="Theme">
              {THEMES.map((theme) => (
                <label className="seg-opt" key={theme.value}>
                  <input
                    type="radio"
                    name="theme"
                    checked={draft.theme === theme.value}
                    onChange={() => setDraft((current) => ({ ...current, theme: theme.value }))}
                  />
                  {theme.label}
                </label>
              ))}
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="rule-heading">
            <h6>Translation</h6>
            <span className="rule" />
          </div>
          <div className="settings-fields">
            <label htmlFor="target-language">Target language</label>
            <input
              id="target-language"
              className="input"
              value={draft.targetLanguage}
              placeholder="Chinese (Simplified)"
              onChange={(event) => setDraft((current) => ({ ...current, targetLanguage: event.target.value }))}
            />

            <label htmlFor="base-url">Base URL</label>
            <input
              id="base-url"
              className="input fig"
              value={draft.baseUrl}
              onChange={(event) => setDraft((current) => ({ ...current, baseUrl: event.target.value }))}
            />

            <label htmlFor="api-key">API key</label>
            <div className="input-with-action">
              <input
                id="api-key"
                className="input fig"
                type="password"
                value={draft.apiKey}
                onChange={(event) => setDraft((current) => ({ ...current, apiKey: event.target.value }))}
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
              value={draft.model}
              onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
            />

            <span>Review pass</span>
            <div className="seg" role="group" aria-label="Review pass">
              {REVIEW_CHOICES.map((choice) => (
                <label className="seg-opt" key={String(choice.value)}>
                  <input
                    type="radio"
                    name="refine-translation"
                    checked={reviewOn === choice.value}
                    onChange={() => setDraft((current) => ({ ...current, refineTranslation: choice.value }))}
                  />
                  {choice.label}
                </label>
              ))}
            </div>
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
          <div className="rule-heading">
            <h6>Prompt &amp; glossary</h6>
            <span className="rule" />
          </div>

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
              value={draft.prompt}
              onChange={(event) => setDraft((current) => ({ ...current, prompt: event.target.value }))}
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
        <div className="rule-heading">
          <h6>Preview</h6>
          <span className="rule" />
        </div>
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
