# DuoReader

Local-first bilingual EPUB reader built with React, Vite, and TypeScript.

## Features

- Import local `.epub` files into an IndexedDB-backed library
- Parse metadata, TOC, cover, and chapter content
- Preserve block-level structure for side-by-side original and translated reading
- Remember reading progress by chapter, block, and scroll offset
- Configure OpenAI-compatible `baseUrl`, `apiKey`, `model`, target language, and default prompt
- Translate the current chapter in batches with streaming, cancellation, and retry-failed support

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

4. Build for production:

```bash
npm run build
```
