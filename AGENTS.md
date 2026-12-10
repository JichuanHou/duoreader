# DuoReader Agent Guide

This file records the first-principles architecture of DuoReader's translation pipeline and user experience. Follow these invariants when modifying code, adding features, or refactoring.

## 1. Translation Pipeline First Principles

Source of truth: `src/services/translation.ts`, `src/pages/ReaderPage.tsx`, `src/services/glossary.ts`.

### Whole-Book Context Before Line Translation (`BookDossier`)
- Analyze each book once into a compact `BookDossier` (`voice`, canonical `terms`, `rules`), optionally routed to a stronger `dossierModel` in Settings.
- Never reintroduce per-chapter entity scanners or external Wikidata lookups.
- User-pinned terms in `GlossaryRepository` always override dossier terms. Editing any dossier term in the `Book terms` drawer pins it immediately.

### Decouple Faithfulness from Literary Fluency
- **Step 1 (Anchored faithful draft)**: Stream translations in `[1]..[N]` anchored blocks rather than fragile giant JSON arrays. Streaming reveals progress immediately while keeping block alignment lossless (`parseAnchored`).
- **Step 2 (Full-batch literary rewrite)**: When `refineTranslation` is on (default), refine *every* block in the batch together against the dossier voice and terms. Never cherry-pick 2–5 blocks and leave 80–90% of the chapter unrefined.
- **Step 3 (Zero-token mechanical guard)**: Run `deterministicGuard` on every translated block to normalize JP/ZH quotes, dashes, and fullwidth ASCII idempotently at zero token cost.
- **Token discipline**: Do not add extra LLM passes unless a real multi-book evaluation proves a clear quality gain.

### Continuous Book-Wide Lookahead Stream
- Treat the book as a continuous reading stream, not isolated chapter jobs.
- `ensureLookahead` translates ahead of the reader's current block across chapter boundaries (`LOOKAHEAD_CHAR_BUDGET = 4800`, `LOOKAHEAD_BLOCK_BUDGET = 36`), so turning into the next chapter stays seamless.
- Translation is **opt-in per book**: `BookRecord.translationEnabled` defaults to `false` and persists per book. Readers can open untranslated books directly in `Original` mode and toggle translation from the top-right pill.

## 2. User Experience & Product Design Principles

Source of truth: `src/pages/LibraryPage.tsx`, `src/pages/ReaderPage.tsx`, `src/pages/SettingsPage.tsx`, `src/components/`, `src/styles/`.

### Reading First, Chrome Invisible at Rest
- Modeled after macOS Apple Books. At rest, only the centered book title appears at the top and the chapter title + whole-book page position (`current / total · %`) at the bottom.
- Floating left/right pill capsules appear only on top-bar hover or while a popover/drawer is open. Crossing a chapter boundary must never auto-reveal the top bar.
- Header and footer share one typographic voice (`var(--font-heading)`, weight `500`, `12.5px`, `0.01em` tracking, tabular figures).

### True Horizontal Pagination & Seamless Chapter Turns
- `Interleaved`, `Original`, and `Translation` use CSS Multi-column horizontal pagination (2-page spread when `stageBox.width >= 1060px`). `Split` (`bilingual`) remains vertical side-by-side scroll.
- `PagedChapterSlot` pre-renders a 3-slot window (`[prev, current, next]`) layered with `opacity` and `contain: strict` for zero-flicker chapter turns.
- On initial book open, mount only `[current]` for the first frame and mount `[prev, next]` 50 ms later so opening a book does 1/3 the initial DOM and multi-column layout work.
- Keep translations isolated per chapter (`segmentsByChapter[chapterId]`) so React Router transitions never flash untranslated source-only frames.
- **Exact position persistence**: `findFirstVisiblePagedBlockId` anchors to the first block starting on the visible page, stores `pageDelta` in `ProgressRecord.intraBlockOffset` for multi-page blocks, and persists immediately on chapter entry.

### Instant Startup & Zero Open-Book Flash
- Open IndexedDB eagerly on module load (`src/storage/db.ts`) and mirror `AppSettings` in `localStorage` so repeat visits render on frame 0.
- Keep in-memory caches in `LibraryRepository`, `ReaderProgressRepository`, and `TranslationRepository` (updated/invalidated on writes), and warm chapters + translations on Library card hover/focus.
- **No flash invariant**: Never exit `bootLoading` until book, chapters, progress, and opening-chapter translations are all available and committed in one React batch. Measure `stageBox` in `useLayoutEffect` so the very first painted frame is already in the right reading mode and exact saved page.

### Non-Reflowing Floating Overlays
- `Book terms`, `Aa` appearance, `Contents`, `NotePopover`, and `TermPopover` are rounded translucent floating surfaces (`backdrop-filter: blur(...)`).
- Opening `Book terms` must **never** squeeze `.reader-main` or collapse a 2-page spread into 1 column.
- Inside `Book terms`, stack source term above full-width editable translation so long titles never clip, and keep `Style & translation notes` collapsed by default so terms appear immediately.

### Calm, Uncluttered Library & Settings
- **Library**: No redundant `Library` headings or permanent drop boxes. Top bar holds `DuoReader`, `+ Import EPUB`, and `Settings`. Drag-and-drop works anywhere on the page with an overlay shown only while dragging.
- **Book cards**: Compact `260–310px` Apple Books-style horizontal cards in `Continue Reading` (top 3 recent) and `All Books`. Each card shows only cover, 2-line title, 1-line author, `Book · XX%` / `Book · New`, and a `···` menu (`Start from beginning`, `Delete`).
- **Settings**: Grouped rounded cards with hairline dividers for translation credentials, model routing, and collapsible `Prompt & global glossary`. All reading typography controls (`Theme` swatches, `Layout`, `Typeface` including `Original — book font`, `Size`, `Leading`, `Paragraphs`, `Margins`) live in the reader's `Aa` popover.

### Direct, Low-Friction Interactions
- Footnote popovers toggle on repeat click, dismiss on outside click or `Escape`, and show source-only text in `Original` mode.
- `Original` mode has no hidden click-to-peek translation; `Space` / `Shift+Space` turns pages consistently across all paged modes.
- Choosing `Original — book font` (`BOOK_FONT_FAMILY`) omits `!important` `font-family` overrides so embedded EPUB `@font-face` and `body` fonts render natively while keeping reader size and leading sliders active.

## 3. Verification & Maintenance Invariants

- Run `npm test` (property-based regression suite in `tests/properties.test.ts`) and `npm run build` before every commit.
- Bump `PARSER_VERSION` in `src/services/epub.ts` whenever EPUB HTML/CSS parsing changes so previously imported books reparse automatically while preserving saved translations.
- Keep `tsc --noEmit --noUnusedLocals --noUnusedParameters` clean; bias toward deleting dead code and unused CSS over adding compatibility layers.
