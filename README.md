# DuoReader

Local-first bilingual EPUB reader built with React, Vite, and TypeScript. Books, translations, glossaries, and API credentials are stored locally in your browser.

## Features

- **Local EPUB library**: Import `.epub` files into an IndexedDB-backed library with cover, metadata, table of contents, and chapter parsing, preserving original book markup, scoped styles, and bilingual footnote/endnote popovers.
- **Side-by-side bilingual reading**: Sentence-aligned highlighting between source and translation panes, three themes (`Paper`, `Night`, `Forest`), customizable typeface, text size, line height, and margins, plus automatic reading progress restoration by chapter, block, and scroll offset.
- **OpenAI-compatible translation**: Configure `baseUrl`, `apiKey`, `model`, optional separate review model, target language, and custom prompt. Translates chapters in parallel batches with cancellation, retry-failed, and full chapter retranslation.
- **Optional review pass**: When enabled, each translated batch is read back against the source and refined; individual lines can also be reviewed or reverted directly in the reader.
- **Glossary & term consistency**: Manage global and per-book glossaries, scan chapters for key terms with Wikidata lookups, detect translation conflicts or contradictions, and retranslate mismatched blocks in place.

## Development

1. Install Node.js 20+.
2. Install dependencies:

```bash
npm install
```

3. Start the dev server:

```bash
npm run dev
```

Open `http://localhost:5173` in your browser, then configure your OpenAI-compatible Base URL, API key, and model in **Settings**. Credentials stay in your browser only, and direct browser calls require the API endpoint to allow CORS.

### macOS one-click launcher

After cloning the repository locally, open the project folder in Finder:

- Recommended: double-click `DuoReader Launcher.app`
- Fallback: double-click `start-duoreader.command`

Both scripts install dependencies if needed, start the local dev server on `http://localhost:5173`, and open DuoReader in your default browser.

### Production build

```bash
npm run build
npm run preview
```

## Testing

To run the browser-based EPUB style regression suite, start the dev server (`npm run dev`) and open:

```text
http://localhost:5173/tests/epub-styles.html
```

The page synthesizes test EPUB fixtures in the browser and verifies reader themes, book formatting, sentence highlighting, and CSS isolation of translation controls.
