import { useEffect, useState, type FormEvent } from "react";
import { DEFAULT_SETTINGS, type AppSettings } from "../app/types";
import { useAppContext } from "../app/AppContext";
import { createGlossaryEntries, parseGlossaryText, serializeGlossaryText } from "../services/glossary";
import { TranslationAdapter } from "../services/translation";

const FONT_OPTIONS = [
  '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif',
  '"Baskerville", "Times New Roman", serif',
  '"Avenir Next", "Segoe UI", sans-serif',
  '"IBM Plex Sans", "Trebuchet MS", sans-serif',
];

const translationAdapter = new TranslationAdapter();

export function SettingsPage() {
  const { settings, saveSettings, glossaryRepository } = useAppContext();
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [globalGlossaryText, setGlobalGlossaryText] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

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
      setMessage(result.message);
    } catch (testError) {
      setMessage(testError instanceof Error ? testError.message : "Connection test failed.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="page-stack">
      <section className="page-section app-card settings-card fade-in">
        <div className="section-header">
          <div>
            <h1 className="section-title">Reader Settings</h1>
            <p className="muted">
              API credentials are stored locally in your browser. Direct browser calls require the
              target API to allow CORS.
            </p>
          </div>
          <button className="button ghost" onClick={() => setDraft(DEFAULT_SETTINGS)} type="button">
            Reset Defaults
          </button>
        </div>

        <form className="settings-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="settings-panel-stack">
            <section className="settings-group">
              <h2>Reading</h2>
              <label className="field">
                <span>Font family</span>
                <select
                  className="select"
                  value={draft.fontFamily}
                  onChange={(event) => setDraft((current) => ({ ...current, fontFamily: event.target.value }))}
                >
                  {FONT_OPTIONS.map((font) => (
                    <option key={font} value={font}>
                      {font}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span>Font size</span>
                <div className="range-field">
                  <input
                    className="range-input"
                    type="range"
                    min={14}
                    max={28}
                    value={draft.fontSize}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, fontSize: Number(event.target.value) || 18 }))
                    }
                  />
                  <span className="pill">{draft.fontSize}px</span>
                </div>
              </label>

              <label className="field">
                <span>Line height</span>
                <div className="range-field">
                  <input
                    className="range-input"
                    type="range"
                    min={1.3}
                    max={2.2}
                    step={0.05}
                    value={draft.lineHeight}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, lineHeight: Number(event.target.value) || 1.75 }))
                    }
                  />
                  <span className="pill">{draft.lineHeight.toFixed(2)}</span>
                </div>
              </label>

              <label className="field">
                <span>Page whitespace</span>
                <div className="range-field">
                  <input
                    className="range-input"
                    type="range"
                    min={8}
                    max={56}
                    step={2}
                    value={draft.pagePadding}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, pagePadding: Number(event.target.value) || 24 }))
                    }
                  />
                  <span className="pill">{draft.pagePadding}px</span>
                </div>
              </label>

              <label className="field">
                <span>Theme</span>
                <select
                  className="select"
                  value={draft.theme}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      theme: event.target.value as AppSettings["theme"],
                    }))
                  }
                >
                  <option value="paper">Paper</option>
                  <option value="night">Night</option>
                  <option value="forest">Forest</option>
                </select>
              </label>

              <label className="field">
                <span>Default target language</span>
                <input
                  className="input"
                  value={draft.targetLanguage}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, targetLanguage: event.target.value }))
                  }
                  placeholder="Chinese (Simplified)"
                />
              </label>
            </section>

            <section className="settings-group">
              <h2>OpenAI-Compatible API</h2>
              <label className="field">
                <span>Base URL</span>
                <input
                  className="input"
                  value={draft.baseUrl}
                  onChange={(event) => setDraft((current) => ({ ...current, baseUrl: event.target.value }))}
                />
              </label>

              <label className="field">
                <span>API key</span>
                <input
                  className="input"
                  type="password"
                  value={draft.apiKey}
                  onChange={(event) => setDraft((current) => ({ ...current, apiKey: event.target.value }))}
                />
              </label>

              <label className="field">
                <span>Model name</span>
                <input
                  className="input"
                  value={draft.model}
                  onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
                />
              </label>
            </section>

            <section className="settings-group settings-group-wide">
              <h2>Prompt</h2>
              <label className="field">
                <span>Default translation prompt</span>
                <textarea
                  className="textarea"
                  value={draft.prompt}
                  onChange={(event) => setDraft((current) => ({ ...current, prompt: event.target.value }))}
                />
              </label>
            </section>

            <section className="settings-group settings-group-wide">
              <h2>Global Glossary</h2>
              <label className="field">
                <span>One entry per line</span>
                <textarea
                  className="textarea glossary-textarea"
                  value={globalGlossaryText}
                  onChange={(event) => setGlobalGlossaryText(event.target.value)}
                  placeholder={"Kaladin = 卡拉丁\nShallan = 莎兰\nBridge Four = 桥四 | 团队名"}
                />
              </label>
              <p className="muted">
                Format: <code>source = target</code>. Optional notes: <code>source = target | note</code>.
                Book-specific glossary entries in the reader will override these global entries.
              </p>
            </section>

            <div className="settings-actions">
              <button className="button" type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save Settings"}
              </button>
              <button
                className="button secondary"
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testing}
              >
                {testing ? "Testing…" : "Test API Connection"}
              </button>
              {message ? <span className="pill">{message}</span> : null}
            </div>
          </div>

          <aside className="settings-preview-panel">
            <section className="settings-group settings-preview-sticky">
              <h2>Live Preview</h2>
              <p className="muted">
                This preview stays pinned near the top while you scroll, so the reading surface remains visible.
              </p>
              <div className={`reading-preview-frame theme-${draft.theme}`}>
                <div
                  className="reading-preview-page"
                  style={{
                    fontFamily: draft.fontFamily,
                    fontSize: `${draft.fontSize}px`,
                    lineHeight: String(draft.lineHeight),
                    paddingInline: `${draft.pagePadding}px`,
                  }}
                >
                  <div className="reading-preview-kicker">Preview Chapter</div>
                  <h3>The Shattered Plains</h3>
                  <p>
                    Kaladin looked east over the broken landscape, wind tugging at his coat while the
                    bridge crews assembled below. He had learned to judge a day by the rhythm of boots,
                    shouted orders, and the quiet space between commands.
                  </p>
                  <blockquote>
                    “Steady,” he said. “Let the line breathe before it moves.”
                  </blockquote>
                  <p>
                    This preview updates as you change font family, font size, line height, theme, and
                    page whitespace, so you can tune the reading surface before saving the settings.
                  </p>
                </div>
              </div>
            </section>
          </aside>
        </form>
      </section>
    </div>
  );
}
