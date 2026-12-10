# DuoReader

English | [简体中文](./README.zh-CN.md)

Local-first bilingual EPUB reader built with React, Vite, and TypeScript. Books, reading progress, translations, glossaries, and API credentials stay locally in your browser.

## Features

- **Calm EPUB library**: Import `.epub` files via the top bar or page-wide drag-and-drop into an IndexedDB-backed shelf with compact Apple Books-style cards (`Continue Reading` + `All Books`), preserving original markup, embedded `@font-face` fonts, scoped styles, nested TOC hierarchies, and toggleable footnote/endnote popovers.
- **Horizontal pagination & 4 reading modes**: `Interleaved`, `Original`, and `Translation` use CSS multi-column horizontal pagination (2-page spread on wide screens) with 3-slot chapter pre-rendering and exact cross-page position restoration; `Split` provides vertical side-by-side reading with sentence-aligned hover highlighting.
- **Reading appearance (`Aa`)**: Live theme swatches (`Paper`, `Night`, `Forest`), layout switch, typeface selector (including `Original — book font` for embedded publisher fonts), and size, leading, paragraph spacing, and margin sliders.
- **Whole-book dossier & 2-step literary translation**: Opt-in per book (`translationEnabled` defaults off). Each book is analyzed once into a compact `BookDossier` (`voice`, canonical `terms`, `rules`), optionally routed to a stronger `Dossier model`. Translations run continuously ahead of the reader (`ensureLookahead`) using `[1]..[N]` anchored streaming drafts, full-batch literary polish, and zero-token punctuation/width normalization.
- **Floating Book terms drawer**: Inspect and edit dossier terms (editing pins them immediately), resolve glossary conflicts or contradictions, and manage global or per-book terminology without reflowing the reading spread.

## Development

1. Install Node.js 20+.
2. Install dependencies and start the dev server:

```bash
npm install
npm run dev
```

Open `http://localhost:5173` in your browser and configure your OpenAI-compatible Base URL, API key, and model in **Settings**. Credentials stay in your browser only, and direct browser calls require the API endpoint to allow CORS.

### macOS one-click launcher

Open the project folder in Finder:

- Recommended: double-click `DuoReader Launcher.app`
- Fallback: double-click `start-duoreader.command`

Both install dependencies if needed, start the local dev server on `http://localhost:5173`, and open DuoReader in your default browser.

### Production build

```bash
npm run build
npm run preview
```

## Testing & Translation Evaluation

- **Property & regression suite** (offline, ~170 ms):

```bash
npm test
```

- **5-axis translation benchmark** (compares against `tests/eval-baseline.json` using `tests/eval-fixtures.json`; auto-loads gitignored `.env.eval.local` when present):

```bash
npm run eval:translation
```

- **Browser EPUB style suite**: start `npm run dev` and open `http://localhost:5173/tests/epub-styles.html`.

## License

[MIT](./LICENSE)
