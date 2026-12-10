# DuoReader

English | [简体中文](./README.zh-CN.md)

A local-first bilingual EPUB reader. Your books, reading progress, translations, glossaries, and API keys stay in your browser.

## What you can do

- **Import and read EPUBs**: Drop any `.epub` onto the library to read with original formatting, publisher fonts, nested tables of contents, and click-to-open footnotes.
- **Read in four layouts**: Switch between horizontal pagination (**Interleaved**, **Original**, **Translation**, with two-page spreads on wide screens) and vertical side-by-side **Split** view.
- **Tune appearance (`Aa`)**: Switch between **Paper**, **Night**, and **Forest** themes, pick a typeface (or keep the book's original font), and adjust size, leading, spacing, and margins.
- **Translate book by book**: Enable translation for any book from the top-right bar. DuoReader analyzes the book's voice and key terms once, translates ahead as you read, and polishes each batch before showing it.
- **Manage terms without reflow**: Open **Book terms** to pin or edit translations, select text in the original to add a term, and keep names consistent across chapters.
- **Track API usage locally**: View cumulative token usage per model in **Settings**, and per-book totals in the reader's `···` menu.

## Quick start

### macOS

Open the project folder in Finder and double-click `DuoReader Launcher.app` (or `start-duoreader.command`). It installs dependencies if needed, starts DuoReader, and opens your browser.

### Any platform (Node.js 20+)

```bash
npm install
npm run dev
```

Open `http://localhost:5173`, then open **Settings** and enter your OpenAI-compatible **Base URL**, **API key**, and **Model** (plus an optional stronger **Dossier model** for whole-book terminology). Your credentials stay in your browser; direct browser requests require the API endpoint to allow CORS.

## Development

```bash
npm run build             # Type-check and build production bundle
npm test                  # Run offline property and regression tests
npm run eval:translation  # Run the 5-axis translation benchmark
```

## License

[MIT](./LICENSE)
