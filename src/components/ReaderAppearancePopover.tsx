import { useEffect, useRef } from "react";
import { DEFAULT_SETTINGS, type AppSettings, type ReadingMode, type ThemeId } from "../app/types";
import { BOOK_FONT_FAMILY } from "../services/readerStyles";
import { SegmentedControl } from "./SegmentedControl";

const FONT_OPTIONS = [
  [BOOK_FONT_FAMILY, "Original — book font"],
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

const THEMES: { value: ThemeId; label: string; bg: string; fg: string }[] = [
  { value: "paper", label: "Paper", bg: "#f5f0e6", fg: "#2e2418" },
  { value: "night", label: "Night", bg: "#191713", fg: "#e9e4da" },
  { value: "forest", label: "Forest", bg: "#eef1ea", fg: "#1d2620" },
];

const MODES: { value: ReadingMode; label: string }[] = [
  { value: "bilingual", label: "Split" },
  { value: "interleaved", label: "Interleaved" },
  { value: "source-focus", label: "Original" },
  { value: "target-focus", label: "Translation" },
];

const RANGES = [
  { field: "fontSize", label: "Size", min: 14, max: 28, step: 1 },
  { field: "lineHeight", label: "Leading", min: 1.3, max: 2.2, step: 0.05 },
  { field: "paragraphSpacing", label: "Paragraphs", min: 8, max: 56, step: 2 },
  { field: "pagePadding", label: "Margins", min: 16, max: 200, step: 8 },
] as const;

interface ReaderAppearancePopoverProps {
  settings: AppSettings;
  onChange: (patch: Partial<AppSettings>) => void;
  onClose: () => void;
}

export function ReaderAppearancePopover({ settings, onChange, onClose }: ReaderAppearancePopoverProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (ref.current && !ref.current.contains(target) && !target?.closest(".reader-appearance-wrap")) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return (
    <div className="reader-appearance-popover" ref={ref} role="dialog" aria-label="Reading appearance">
      <div className="appearance-swatches" role="radiogroup" aria-label="Theme">
        {THEMES.map(theme => {
          const active = settings.theme === theme.value;
          return (
            <button
              key={theme.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`theme-swatch${active ? " active" : ""}`}
              style={{ background: theme.bg, color: theme.fg }}
              onClick={() => onChange({ theme: theme.value })}
            >
              <span className="theme-swatch-sample">Aa</span>
              <span className="theme-swatch-label">{theme.label}</span>
            </button>
          );
        })}
      </div>

      <div className="appearance-row">
        <SegmentedControl
          label="Reading layout" name="reading-mode" options={MODES}
          value={settings.readingMode ?? "bilingual"}
          onChange={readingMode => onChange({ readingMode })}
        />
      </div>

      <div className="appearance-row">
        <label htmlFor="reader-font-family">Typeface</label>
        <select
          id="reader-font-family" className="select" value={settings.fontFamily}
          onChange={e => onChange({ fontFamily: e.target.value })}
        >
          {FONT_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
          {FONT_OPTIONS.every(([val]) => val !== settings.fontFamily) && (
            <option value={settings.fontFamily}>{settings.fontFamily}</option>
          )}
        </select>
      </div>

      <div className="appearance-sliders">
        {RANGES.map(({ field, label, min, max, step }) => {
          const val = settings[field] ?? DEFAULT_SETTINGS[field] ?? min;
          const pct = Math.min(100, Math.max(0, ((val - min) / (max - min)) * 100));
          return (
            <div className="appearance-slider-row" key={field}>
              <label htmlFor={`reader-${field}`}>{label}</label>
              <input
                id={`reader-${field}`} type="range" min={min} max={max} step={step} value={val}
                style={{ background: `linear-gradient(to right, var(--accent) 0 ${pct}%, color-mix(in srgb, var(--text) 14%, transparent) ${pct}% 100%)` }}
                onChange={e => onChange({ [field]: Number(e.target.value) || DEFAULT_SETTINGS[field] })}
              />
              <span className="fig range-value">
                {field === "lineHeight" ? val.toFixed(2) : `${val}`}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
