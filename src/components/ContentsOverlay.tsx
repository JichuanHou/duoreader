import { useEffect, useMemo, useRef, useState } from "react";
import type { ChapterRecord } from "../app/types";

interface ContentsOverlayProps {
  chapters: ChapterRecord[];
  currentChapterId?: string;
  onSelect: (chapterId: string) => void;
  onClose: () => void;
}

/**
 * Jumping to a chapter is rare next to reading and fixing terms, so the
 * chapter list is summoned rather than parked in the sidebar competing with
 * the term list for height.
 */
export function ContentsOverlay({ chapters, currentChapterId, onSelect, onClose }: ContentsOverlayProps) {
  const [filter, setFilter] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    activeRef.current?.scrollIntoView({ block: "center" });
  }, []);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) {
      return chapters;
    }
    return chapters.filter(
      (chapter) =>
        chapter.title.toLowerCase().includes(needle) || String(chapter.order + 1).startsWith(needle),
    );
  }, [chapters, filter]);

  return (
    <div className="contents-backdrop" onMouseDown={onClose}>
      <div
        className="contents-panel app-card"
        role="dialog"
        aria-modal="true"
        aria-label="Contents"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="input contents-filter"
          value={filter}
          placeholder="Filter chapters"
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && visible.length) {
              onSelect(visible[0].chapterId);
            }
          }}
        />
        <nav className="toc-list contents-list">
          {visible.map((chapter) => {
            const active = chapter.chapterId === currentChapterId;
            return (
              <button
                className={active ? "toc-item active" : "toc-item"}
                key={chapter.id}
                ref={active ? activeRef : undefined}
                onClick={() => onSelect(chapter.chapterId)}
              >
                <span>{chapter.order + 1}</span>
                <span>{chapter.title}</span>
              </button>
            );
          })}
          {!visible.length ? <p className="muted">No chapter matches.</p> : null}
        </nav>
      </div>
    </div>
  );
}
