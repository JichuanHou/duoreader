export const BOOK_FONT_FAMILY = "__book__";
export const isBookFontFamily = (fontFamily: string | undefined): boolean => fontFamily === BOOK_FONT_FAMILY;

const HEADING_SIZES = ["1.9em", "1.55em", "1.35em", "1.2em", "1.08em", "1em"];

export function buildReaderTypographyOverrides(chapterScopeId: string, useBookFont = false): string {
  const scope = `.chapter-scope[data-chapter-scope="${chapterScopeId}"] .reader-block-html`;
  const headings = HEADING_SIZES.map((s, i) => `${scope} > h${i + 1} { font-size: ${s} !important; line-height: 1.15 !important; }`).join("\n");
  const rootFont = useBookFont ? "" : "\n  font-family: var(--pane-font-family, var(--reader-font-family, var(--font-body))) !important;";
  const childFont = useBookFont ? "" : "font-family: inherit !important; ";
  return `${scope} {
  background: transparent !important; color: var(--text) !important;${rootFont}
  margin: 0 !important; padding: 0 !important; border: 0 !important;
  width: auto !important; min-width: 0 !important; max-width: none !important;
  height: auto !important; min-height: 0 !important; max-height: none !important;
  font-size: var(--pane-font-size, var(--reader-font-size, 18px)) !important;
  line-height: var(--pane-line-height, var(--reader-line-height, 1.72)) !important;
}
${scope} > :is(p, li, div, section, article, aside, blockquote, table, figure),
${scope} > * :not(img):not(svg):not(video):not(audio):not(pre):not(code):not(kbd):not(samp) { ${childFont}font-size: inherit !important; line-height: inherit !important; }
${scope} > pre { font-size: inherit !important; line-height: inherit !important; }
${headings}`;
}
