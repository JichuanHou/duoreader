import { useEffect, useMemo, useRef, useState } from "react";
import type { ChapterRecord, TocItem } from "../app/types";
import { Icon } from "./Icon";

export interface ChapterTranslationState {
  completedBlocks: number;
  totalBlocks: number;
  complete: boolean;
}

interface ContentsRow {
  key: string;
  chapterId: string;
  fragment?: string;
  label: string;
  depth: number;
  order: number;
  showState: boolean;
}

export function ContentsOverlay({
  chapters, toc, currentChapterId, chapterStates = {}, onSelect, onClose,
}: {
  chapters: ChapterRecord[];
  toc?: TocItem[];
  currentChapterId?: string;
  chapterStates?: Record<string, ChapterTranslationState>;
  onSelect: (chapterId: string, fragment?: string) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const rows = useMemo<ContentsRow[]>(() => {
    const byId = new Map(chapters.map(c => [c.chapterId, c]));
    const tocEntries = (toc ?? []).filter(item => byId.has(item.chapterId));
    if (!tocEntries.length) {
      return chapters.map(c => ({
        key: c.id, chapterId: c.chapterId, label: c.title || `Chapter ${c.order + 1}`,
        depth: 0, order: c.order, showState: true,
      }));
    }
    const coveredChapters = new Set(tocEntries.map(item => item.chapterId));
    const seenPrimary = new Set<string>();
    const list: ContentsRow[] = [];
    const tocByChapter = new Map<string, TocItem[]>();
    for (const item of tocEntries) {
      const bucket = tocByChapter.get(item.chapterId) ?? [];
      bucket.push(item);
      tocByChapter.set(item.chapterId, bucket);
    }
    for (const ch of chapters) {
      if (!coveredChapters.has(ch.chapterId)) {
        list.push({
          key: ch.id, chapterId: ch.chapterId, label: ch.title || `Chapter ${ch.order + 1}`,
          depth: 0, order: ch.order, showState: true,
        });
        continue;
      }
      for (const item of tocByChapter.get(ch.chapterId) ?? []) {
        const primary = !seenPrimary.has(ch.chapterId);
        seenPrimary.add(ch.chapterId);
        list.push({
          key: item.id, chapterId: ch.chapterId, fragment: item.fragment,
          label: item.label, depth: Math.min(item.depth ?? 0, 3), order: ch.order, showState: primary,
        });
      }
    }
    return list;
  }, [chapters, toc]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return !needle ? rows : rows.filter(r => r.label.toLowerCase().includes(needle) || String(r.order + 1).startsWith(needle));
  }, [rows, filter]);

  const [cursor, setCursor] = useState(() => Math.max(0, rows.findIndex(r => r.chapterId === currentChapterId && r.showState)));
  const translatedCount = chapters.filter(c => chapterStates[c.chapterId]?.complete).length;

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
        onSelect(visible[cursor].chapterId, visible[cursor].fragment);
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
              {chapters.length} chapter{chapters.length === 1 ? "" : "s"}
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
          {visible.map((row, index) => {
            const state = row.showState ? chapterStates[row.chapterId] : undefined;
            const label = !row.showState ? "" : !state?.completedBlocks ? "—" : state.complete ? "Translated" : `${state.completedBlocks}/${state.totalBlocks}`;
            const isCurrent = row.chapterId === currentChapterId && row.showState;
            return (
              <button
                className={`toc-item${isCurrent ? " current" : ""}${index === cursor ? " cursor" : ""}${row.depth > 0 ? " nested" : ""}`}
                style={row.depth > 0 ? { paddingLeft: `${26 + row.depth * 18}px` } : undefined}
                key={row.key} ref={index === cursor ? activeRef : undefined}
                onMouseMove={() => setCursor(index)} onClick={() => onSelect(row.chapterId, row.fragment)}
              >
                <span className="toc-number">{row.showState ? String(row.order + 1).padStart(2, "0") : ""}</span>
                <span className="toc-title">{row.label}</span>
                <span className={`fig toc-state${state?.complete ? " translated" : ""}`}>{label}</span>
              </button>
            );
          })}
          {!visible.length && <p className="terms-note muted">No chapter matches.</p>}
        </nav>
        <div className="contents-foot">
          <span>↑ ↓ move · Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}
