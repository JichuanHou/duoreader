const READER_OWNED_ROOT_PROP =
  /^(?:all|background(?:-.+)?|color|font|font-family|font-size(?:-.+)?|line-height|margin(?:-.+)?|padding(?:-.+)?|border(?:-.+)?|(?:min-|max-)?(?:width|height|inline-size|block-size)|display|position|top|right|bottom|left|inset(?:-.+)?|float|clear|overflow(?:-.+)?|box-sizing)$/;

interface ScopedSelector { selector: string; targetsRoot: boolean; }
interface SelectorParts { compounds: string[]; combinators: string[]; }
interface Compound { root?: "html" | "body"; suffix: string; canMatchBody: boolean; pseudoElement: boolean; }

export function scopeEpubCssText(cssText: string, contentRoot: string): string {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    return serializeRules(sheet.cssRules, contentRoot);
  } catch { return ""; }
}

function serializeRules(rules: CSSRuleList, contentRoot: string): string {
  return Array.from(rules).map((rule) => {
    if (rule.type === CSSRule.STYLE_RULE) {
      const styleRule = rule as CSSStyleRule;
      const selectors = splitTopLevel(styleRule.selectorText, (c) => c === ",");
      if (!selectors) return "";
      const scoped = selectors.flatMap((s) => scopeSelector(s, contentRoot));
      const root = scoped.filter((s) => s.targetsRoot), desc = scoped.filter((s) => !s.targetsRoot);
      const rootDecls = Array.from(styleRule.style).filter((p) => !READER_OWNED_ROOT_PROP.test(p)).map((p) => {
        const prio = styleRule.style.getPropertyPriority(p);
        return `${p}: ${styleRule.style.getPropertyValue(p)}${prio ? ` !${prio}` : ""};`;
      }).join(" ");
      return [
        root.length && rootDecls ? `${root.map((s) => s.selector).join(", ")} { ${rootDecls} }` : "",
        desc.length ? `${desc.map((s) => s.selector).join(", ")} { ${styleRule.style.cssText} }` : "",
      ].filter(Boolean).join("\n");
    }
    if (rule.type === CSSRule.MEDIA_RULE || rule.type === CSSRule.SUPPORTS_RULE) {
      const cond = rule as CSSConditionRule;
      return `@${rule.type === CSSRule.MEDIA_RULE ? "media" : "supports"} ${cond.conditionText} { ${serializeRules(cond.cssRules, contentRoot)} }`;
    }
    return rule.type === CSSRule.FONT_FACE_RULE || rule.type === CSSRule.KEYFRAMES_RULE ? rule.cssText : "";
  }).filter(Boolean).join("\n");
}

function scopeSelector(selector: string, contentRoot: string): ScopedSelector[] {
  const parts = parseSelector(selector);
  if (!parts) return [];
  const compounds = parts.compounds.map(parseCompound);
  if (compounds.some((c) => !c)) return [];
  const first = compounds[0]!;
  const rootIndexes = compounds.flatMap((c, i) => (c!.root ? [i] : []));

  if (rootIndexes.length) {
    if (!first.root) return [];
    let rootEnd = 0, suffix = first.suffix;
    if (compounds[1]?.root) {
      if (first.root !== "html" || compounds[1].root !== "body" || ![" ", ">"].includes(parts.combinators[0]) || first.pseudoElement) return [];
      suffix += compounds[1].suffix;
      rootEnd = 1;
    }
    if (rootIndexes.some((i) => i > rootEnd) || ["+", "~"].includes(parts.combinators[rootEnd])) return [];
    return [{ selector: `${contentRoot}${suffix}${selectorTail(parts, rootEnd)}`, targetsRoot: rootEnd === compounds.length - 1 && !compounds[rootEnd]!.pseudoElement }];
  }

  const scoped: ScopedSelector[] = [{ selector: `${contentRoot} ${selector.trim()}`, targetsRoot: false }];
  if (first.canMatchBody && !["+", "~"].includes(parts.combinators[0])) {
    scoped.unshift({ selector: `${contentRoot}${first.suffix}${selectorTail(parts, 0)}`, targetsRoot: compounds.length === 1 && !first.pseudoElement });
  }
  return scoped;
}

const selectorTail = (parts: SelectorParts, after: number): string =>
  parts.compounds.slice(after + 1).map((c, i) => (parts.combinators[after + i] === " " ? ` ${c}` : ` ${parts.combinators[after + i]} ${c}`)).join("");

function scanTopLevel(input: string, onChar: (index: number) => number | false | void): boolean {
  let quote = "", escaped = false, brackets = 0, parentheses = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (quote) { if (char === quote) quote = ""; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === "[") brackets++;
    else if (char === "]") { if (--brackets < 0) return false; }
    else if (!brackets && char === "(") parentheses++;
    else if (!brackets && char === ")") { if (--parentheses < 0) return false; }
    else if (!brackets && !parentheses) {
      const step = onChar(i);
      if (step === false) return false;
      if (step) i += step - 1;
    }
  }
  return !quote && !brackets && !parentheses && !escaped;
}

function splitTopLevel(input: string, isDelimiter: (char: string) => boolean, keepDelimiters = false): string[] | null {
  const parts: string[] = [];
  let start = 0;
  if (!scanTopLevel(input, (i) => {
    if (!isDelimiter(input[i])) return;
    if (i > start) parts.push(input.slice(start, i));
    if (keepDelimiters) parts.push(input[i]);
    start = i + 1;
  })) return null;
  if (start < input.length) parts.push(input.slice(start));
  return parts;
}

function parseSelector(selector: string): SelectorParts | null {
  const tokens = splitTopLevel(selector.trim(), (c) => /\s/.test(c) || ">+~".includes(c), true);
  if (!tokens?.length) return null;
  const compounds: string[] = [], combinators: string[] = [];
  let pending: string | undefined;
  for (const token of tokens) {
    if (/^\s$/.test(token)) { if (compounds.length && !pending) pending = " "; }
    else if (/^[>+~]$/.test(token)) { if (!compounds.length || (pending && pending !== " ")) return null; pending = token; }
    else { if (compounds.length) combinators.push(pending ?? " "); compounds.push(token); pending = undefined; }
  }
  return pending && pending !== " " ? null : { compounds, combinators };
}

function parseCompound(compound: string): Compound | null {
  const type = compound.match(/^(?:\*|[-_a-zA-Z][-_a-zA-Z0-9]*)/)?.[0] ?? "";
  const lower = type.toLowerCase();
  let root: Compound["root"] = lower === "html" || lower === "body" ? lower : undefined;
  const rawSuffix = root || type === "*" ? compound.slice(type.length) : compound;
  let suffix = "", lastCopy = 0, pseudoElement = false;
  const ok = scanTopLevel(rawSuffix, (i) => {
    const char = rawSuffix[i];
    if (char === "|" || char === "&") return false;
    if (char !== ":") return;
    const pseudo = rawSuffix.slice(i).match(/^::?[-a-zA-Z]+/)?.[0].toLowerCase();
    if (pseudo === ":root") {
      if (type && type !== "*" && !root) return false;
      root ??= "html";
      suffix += rawSuffix.slice(lastCopy, i);
      lastCopy = i + pseudo.length;
      return pseudo.length;
    }
    if (pseudo?.startsWith("::") || [":before", ":after", ":first-line", ":first-letter"].includes(pseudo ?? "")) pseudoElement = true;
  });
  return ok ? { root, suffix: suffix + rawSuffix.slice(lastCopy), canMatchBody: !type || type === "*", pseudoElement } : null;
}
