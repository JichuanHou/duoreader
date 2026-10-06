# DuoReader

Local-first bilingual EPUB reader built with React, Vite, and TypeScript.

## Features

- Import local `.epub` files into an IndexedDB-backed library
- Parse metadata, TOC, cover, and chapter content
- Preserve block-level structure for side-by-side original and translated reading
- Remember reading progress by chapter, block, and scroll offset
- Configure OpenAI-compatible `baseUrl`, `apiKey`, `model`, target language, and default prompt
- Translate the current chapter in batches with streaming, cancellation, and retry-failed support
- Optional review pass: each batch is translated, read back against the source for what it added,
  dropped, or stiffened, and corrected — three requests per batch instead of one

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

macOS one-click launcher:

- Recommended: double-click [DuoReader Launcher.app](/Users/jichuan/00_Projects/personal/duoreader/DuoReader%20Launcher.app)
- Fallback: double-click [start-duoreader.command](/Users/jichuan/00_Projects/personal/duoreader/start-duoreader.command)
- Both will start the local server if needed and open DuoReader in your browser

4. Build for production:

```bash
npm run build
```

For EPUB rendering regressions, start the dev server and open
`/tests/epub-styles.html`. The browser checks reader themes, book formatting,
sentence highlighting, and isolation of translation controls.
