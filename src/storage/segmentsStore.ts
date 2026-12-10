import { useSyncExternalStore } from "react";
import type { TranslationSegmentRecord } from "../app/types";

export const EMPTY_SEGMENTS: Record<string, TranslationSegmentRecord> = {};

function segmentSame(a: TranslationSegmentRecord | undefined, b: TranslationSegmentRecord | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.updatedAt === b.updatedAt && a.translatedText === b.translatedText && a.status === b.status && a.error === b.error;
}

export class ChapterSegmentsStore {
  private chapters = new Map<string, Record<string, TranslationSegmentRecord>>();
  private versions = new Map<string, number>();
  private blockListeners = new Map<string, Set<() => void>>();
  private chapterListeners = new Map<string, Set<() => void>>();

  private blockKey(chapterId: string, blockId: string): string {
    return `${chapterId}\0${blockId}`;
  }

  getBlock(chapterId: string, blockId: string): TranslationSegmentRecord | undefined {
    return this.chapters.get(chapterId)?.[blockId];
  }

  getChapter(chapterId: string): Record<string, TranslationSegmentRecord> {
    return this.chapters.get(chapterId) ?? EMPTY_SEGMENTS;
  }

  getChapterVersion(chapterId: string): number {
    return this.versions.get(chapterId) ?? 0;
  }

  subscribeBlock(chapterId: string, blockId: string, listener: () => void): () => void {
    const key = this.blockKey(chapterId, blockId);
    let set = this.blockListeners.get(key);
    if (!set) { set = new Set(); this.blockListeners.set(key, set); }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.blockListeners.delete(key);
    };
  }

  subscribeChapter(chapterId: string, listener: () => void): () => void {
    let set = this.chapterListeners.get(chapterId);
    if (!set) { set = new Set(); this.chapterListeners.set(chapterId, set); }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.chapterListeners.delete(chapterId);
    };
  }

  private notifyBlock(chapterId: string, blockId: string): void {
    const listeners = this.blockListeners.get(this.blockKey(chapterId, blockId));
    if (listeners) for (const cb of Array.from(listeners)) cb();
  }

  private notifyChapter(chapterId: string): void {
    this.versions.set(chapterId, (this.versions.get(chapterId) ?? 0) + 1);
    const listeners = this.chapterListeners.get(chapterId);
    if (listeners) for (const cb of Array.from(listeners)) cb();
  }

  setChapter(chapterId: string, next: Record<string, TranslationSegmentRecord>): void {
    const prev = this.chapters.get(chapterId) ?? EMPTY_SEGMENTS;
    if (prev === next) return;
    const changedBlocks: string[] = [];
    const seen = new Set<string>();
    for (const id of Object.keys(next)) {
      seen.add(id);
      if (!segmentSame(prev[id], next[id])) changedBlocks.push(id);
    }
    for (const id of Object.keys(prev)) {
      if (!seen.has(id)) changedBlocks.push(id);
    }
    if (!changedBlocks.length) return;
    this.chapters.set(chapterId, next);
    for (const id of changedBlocks) this.notifyBlock(chapterId, id);
    this.notifyChapter(chapterId);
  }

  patchBlocks(chapterId: string, segments: TranslationSegmentRecord[]): void {
    if (!segments.length) return;
    const prev = this.chapters.get(chapterId) ?? EMPTY_SEGMENTS;
    const changed: TranslationSegmentRecord[] = [];
    for (const seg of segments) {
      if (!segmentSame(prev[seg.blockId], seg)) changed.push(seg);
    }
    if (!changed.length) return;
    const next = { ...prev };
    for (const seg of changed) next[seg.blockId] = seg;
    this.chapters.set(chapterId, next);
    for (const seg of changed) this.notifyBlock(chapterId, seg.blockId);
    this.notifyChapter(chapterId);
  }

  deleteBlocks(chapterId: string, blockIds: string[]): void {
    if (!blockIds.length) return;
    const prev = this.chapters.get(chapterId);
    if (!prev) return;
    const removed = blockIds.filter((id) => id in prev);
    if (!removed.length) return;
    const next = { ...prev };
    for (const id of removed) delete next[id];
    this.chapters.set(chapterId, next);
    for (const id of removed) this.notifyBlock(chapterId, id);
    this.notifyChapter(chapterId);
  }

  clear(): void {
    const activeChapters = Array.from(this.chapters.keys());
    const activeBlocks = Array.from(this.blockListeners.keys());
    this.chapters.clear();
    for (const key of activeBlocks) {
      const listeners = this.blockListeners.get(key);
      if (listeners) for (const cb of Array.from(listeners)) cb();
    }
    for (const chId of activeChapters) this.notifyChapter(chId);
  }
}

export const segmentsStore = new ChapterSegmentsStore();

export function useBlockTranslation(chapterId: string, blockId: string): TranslationSegmentRecord | undefined {
  return useSyncExternalStore(
    (cb) => segmentsStore.subscribeBlock(chapterId, blockId, cb),
    () => segmentsStore.getBlock(chapterId, blockId),
  );
}

export function useChapterSegments(chapterId: string | undefined): Record<string, TranslationSegmentRecord> {
  return useSyncExternalStore(
    (cb) => (chapterId ? segmentsStore.subscribeChapter(chapterId, cb) : () => {}),
    () => (chapterId ? segmentsStore.getChapter(chapterId) : EMPTY_SEGMENTS),
  );
}

export function useChapterSegmentsVersion(chapterId: string): number {
  return useSyncExternalStore(
    (cb) => segmentsStore.subscribeChapter(chapterId, cb),
    () => segmentsStore.getChapterVersion(chapterId),
  );
}
