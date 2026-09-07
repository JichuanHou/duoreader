import { useEffect, useMemo, useRef, useState } from "react";
import type { ChapterRecord } from "../app/types";
import { Icon } from "./Icon";

/** What a chapter's translation has come to, as far as storage knows. */
export interface ChapterTranslationState {
  completedBlocks: number;
  totalBlocks: number;
  complete: boolean;
}

interface ContentsOverlayProps {
  chapters: ChapterRecord[];
  currentChapterId?: string;
  /** Keyed by chapterId. A chapter with no entry has never been translated. */
  chapterStates?: Record<string, ChapterTranslationState>;
  onSelect: (chapterId: string) => void;
  onClose: () => void;
}

/**
 * Jumping to a chapter is rare next to reading and fixing terms, so the
 * chapter list is summoned rather than parked in the rail competing with the
 * term list for height. What each chapter has translated is the reason to open
 * it, so that is the column on the right.
 */
export function ContentsOverlay({
  chapters,
  currentChapterId,
  chapterStates = {},
  onSelect,
  onClose,
}: ContentsOverlayProps) {
  const [filter, setFilter] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  // The book's contents, not the archive's file list. A chapter the book does
  // not name is still read — turning the page reaches it — but naming it here
  // would mean naming it ourselves, and a list of "Chapter 1..59" describes
  // how the publisher split the files rather than what the book contains.
  const named = useMemo(() => chapters.filter((chapter) => !!chapter.title), [chapters]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) {
      return named;
    }
    return named.filter(
      (chapter) =>
        chapter.title.toLowerCase().includes(needle) || String(chapter.order + 1).startsWith(needle),
    );
  }, [named, filter]);

  // The row the arrow keys are on. Opens where you are reading, so Enter alone
  // is a no-op rather than a jump somewhere you did not ask for. Reading a
  // chapter the contents do not name — a plate, an afterword — there is no such
  // row, so it opens at the top rather than pretending one is current.
  const [cursor, setCursor] = useState(() =>
    Math.max(0, named.findIndex((chapter) => chapter.chapterId === currentChapterId)),
  );

  const translatedCount = named.filter((chapter) => chapterStates[chapter.chapterId]?.complete).length;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setCursor((current) => {
          if (!visible.length) {
            return 0;
          }
          const next = current + (event.key === "ArrowDown" ? 1 : -1);
          return Math.min(visible.length - 1, Math.max(0, next));
        });
        return;
      }
      if (event.key === "Enter" && visible[cursor]) {
        event.preventDefault();
        onSelect(visible[cursor].chapterId);
      }
    };

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [cursor, onClose, onSelect, visible]);

  return (
    <div className="contents-backdrop" onMouseDown={onClose}>
      <div
        className="contents-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Contents"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="contents-head">
          <div className="contents-head-title">
            <h4>Contents</h4>
            <span className="fig muted">
              {named.length} chapter{named.length === 1 ? "" : "s"}
              {translatedCount ? ` · ${translatedCount} translated` : ""}
            </span>
          </div>
          <div className="search-field">
            <Icon name="search" size={14} />
            <input
              ref={inputRef}
              className="input"
              value={filter}
              placeholder="Filter chapters"
              aria-label="Filter chapters"
              onChange={(event) => {
                // Narrowing the list moves the cursor to the top of what is
                // left; an effect on `filter` would also fire on open and
                // throw away the chapter you are actually reading.
                setFilter(event.target.value);
                setCursor(0);
              }}
            />
          </div>
        </div>

        <nav className="contents-list">
          {visible.map((chapter, index) => {
            const current = chapter.chapterId === currentChapterId;
            const state = chapterStates[chapter.chapterId];
            return (
              <button
                className={`toc-item${current ? " current" : ""}${index === cursor ? " cursor" : ""}`}
                key={chapter.id}
                ref={index === cursor ? activeRef : undefined}
                onMouseMove={() => setCursor(index)}
                onClick={() => onSelect(chapter.chapterId)}
              >
                <span className="toc-number">{String(chapter.order + 1).padStart(2, "0")}</span>
                <span className="toc-title">{chapter.title}</span>
                <span className={`fig toc-state${state?.complete ? " translated" : ""}`}>
                  {chapterStateLabel(state)}
                </span>
              </button>
            );
          })}
          {!visible.length ? (
            <p className="terms-note muted">
              {named.length
                ? "No chapter matches."
                : "This book carries no table of contents. Turn the page to read it."}
            </p>
          ) : null}
        </nav>

        <div className="contents-foot">
          <span>↑ ↓ move · Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}

function chapterStateLabel(state: ChapterTranslationState | undefined): string {
  if (!state || !state.completedBlocks) {
    return "—";
  }
  if (state.complete) {
    return "Translated";
  }
  return `${state.completedBlocks}/${state.totalBlocks}`;
}
