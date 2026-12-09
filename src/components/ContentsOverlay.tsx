import { useEffect, useMemo, useRef, useState } from "react";
import type { ChapterRecord } from "../app/types";
import { Icon } from "./Icon";

export interface ChapterTranslationState {
  completedBlocks: number;
  totalBlocks: number;
  complete: boolean;
}

export function ContentsOverlay({
  chapters, currentChapterId, chapterStates = {}, onSelect, onClose,
}: {
  chapters: ChapterRecord[];
  currentChapterId?: string;
  chapterStates?: Record<string, ChapterTranslationState>;
  onSelect: (chapterId: string) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const named = useMemo(() => chapters.filter(c => !!c.title), [chapters]);
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return !needle ? named : named.filter(c => c.title.toLowerCase().includes(needle) || String(c.order + 1).startsWith(needle));
  }, [named, filter]);

  const [cursor, setCursor] = useState(() => Math.max(0, named.findIndex(c => c.chapterId === currentChapterId)));
  const translatedCount = named.filter(c => chapterStates[c.chapterId]?.complete).length;

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { activeRef.current?.scrollIntoView({ block: "nearest" }); }, [cursor]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onClose();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setCursor(cur => visible.length ? Math.min(visible.length - 1, Math.max(0, cur + (e.key === "ArrowDown" ? 1 : -1))) : 0);
      } else if (e.key === "Enter" && visible[cursor]) {
        e.preventDefault();
        onSelect(visible[cursor].chapterId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cursor, onClose, onSelect, visible]);

  return (
    <div className="contents-backdrop" onMouseDown={onClose}>
      <div className="contents-panel" role="dialog" aria-modal="true" aria-label="Contents" onMouseDown={e => e.stopPropagation()}>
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
              ref={inputRef} className="input" value={filter} placeholder="Filter chapters" aria-label="Filter chapters"
              onChange={e => { setFilter(e.target.value); setCursor(0); }}
            />
          </div>
        </div>
        <nav className="contents-list">
          {visible.map((chapter, index) => {
            const state = chapterStates[chapter.chapterId];
            const label = !state?.completedBlocks ? "—" : state.complete ? "Translated" : `${state.completedBlocks}/${state.totalBlocks}`;
            return (
              <button
                className={`toc-item${chapter.chapterId === currentChapterId ? " current" : ""}${index === cursor ? " cursor" : ""}`}
                key={chapter.id} ref={index === cursor ? activeRef : undefined}
                onMouseMove={() => setCursor(index)} onClick={() => onSelect(chapter.chapterId)}
              >
                <span className="toc-number">{String(chapter.order + 1).padStart(2, "0")}</span>
                <span className="toc-title">{chapter.title}</span>
                <span className={`fig toc-state${state?.complete ? " translated" : ""}`}>{label}</span>
              </button>
            );
          })}
          {!visible.length && (
            <p className="terms-note muted">
              {named.length ? "No chapter matches." : "This book carries no table of contents. Turn the page to read it."}
            </p>
          )}
        </nav>
        <div className="contents-foot">
          <span>↑ ↓ move · Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}
