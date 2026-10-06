/**
 * Book styles describe the content, while the reader owns the paper, default
 * typeface and page geometry. Reset only the synthetic body, so local emphasis,
 * indentation, borders and backgrounds inside the book keep their meaning.
 * Both panes read --pane-font-size, which the translation column narrows: the
 * same measure sets denser in CJK than in Latin script.
 */
export function buildReaderTypographyOverrides(chapterScopeId: string): string {
  const scope = `.chapter-scope[data-chapter-scope="${chapterScopeId}"] .reader-block-html`;
  return `
${scope} {
  background: transparent !important;
  color: var(--text) !important;
  font-family: var(--pane-font-family, var(--reader-font-family, var(--font-body))) !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  width: auto !important;
  min-width: 0 !important;
  max-width: none !important;
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  font-size: var(--pane-font-size, var(--reader-font-size, 18px)) !important;
  line-height: var(--pane-line-height, var(--reader-line-height, 1.72)) !important;
}
${scope} > p,
${scope} > li,
${scope} > div,
${scope} > section,
${scope} > article,
${scope} > aside,
${scope} > blockquote,
${scope} > pre,
${scope} > table,
${scope} > figure {
  font-size: inherit !important;
  line-height: inherit !important;
}
${scope} > * :not(img):not(svg):not(video):not(audio) {
  font-size: inherit !important;
  line-height: inherit !important;
}
${scope} > h1 { font-size: 1.9em !important; line-height: 1.15 !important; }
${scope} > h2 { font-size: 1.55em !important; line-height: 1.15 !important; }
${scope} > h3 { font-size: 1.35em !important; line-height: 1.15 !important; }
${scope} > h4 { font-size: 1.2em !important; line-height: 1.15 !important; }
${scope} > h5 { font-size: 1.08em !important; line-height: 1.15 !important; }
${scope} > h6 { font-size: 1em !important; line-height: 1.15 !important; }
`.trim();
}
