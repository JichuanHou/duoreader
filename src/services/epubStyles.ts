/**
 * The EPUB's body is represented by each reader-block-html element. Scope book
 * selectors to that synthetic body, never to the surrounding reader controls.
 * Document defaults belong to the reader; rules for actual book descendants
 * keep their original declarations.
 */
export function scopeEpubCssText(cssText: string, contentRoot: string): string {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    return serializeRules(sheet.cssRules, contentRoot);
  } catch {
    // A failed parse must not put unscoped book CSS into the application.
    return "";
  }
}

interface ScopedSelector {
  selector: string;
  targetsRoot: boolean;
}

interface SelectorParts {
  compounds: string[];
  combinators: string[];
}

interface Compound {
  root?: "html" | "body";
  suffix: string;
  canMatchBody: boolean;
  pseudoElement: boolean;
}

function serializeRules(rules: CSSRuleList, contentRoot: string): string {
  return Array.from(rules)
    .map((rule) => {
      if (rule.type === CSSRule.STYLE_RULE) {
        const styleRule = rule as CSSStyleRule;
        const selectors = splitTopLevel(styleRule.selectorText, (char) => char === ",");
        if (!selectors) {
          return "";
        }
        const scoped = selectors.flatMap((selector) => scopeSelector(selector, contentRoot));
        const rootSelectors = scoped.filter((selector) => selector.targetsRoot);
        const descendantSelectors = scoped.filter((selector) => !selector.targetsRoot);
        const rootDeclarations = serializeRootDeclarations(styleRule.style);
        return [
          rootSelectors.length && rootDeclarations
            ? `${rootSelectors.map((item) => item.selector).join(", ")} { ${rootDeclarations} }`
            : "",
          descendantSelectors.length
            ? `${descendantSelectors.map((item) => item.selector).join(", ")} { ${styleRule.style.cssText} }`
            : "",
        ].filter(Boolean).join("\n");
      }

      if (rule.type === CSSRule.MEDIA_RULE) {
        const mediaRule = rule as CSSMediaRule;
        return `@media ${mediaRule.conditionText} { ${serializeRules(mediaRule.cssRules, contentRoot)} }`;
      }

      if (rule.type === CSSRule.SUPPORTS_RULE) {
        const supportsRule = rule as CSSSupportsRule;
        return `@supports ${supportsRule.conditionText} { ${serializeRules(supportsRule.cssRules, contentRoot)} }`;
      }

      // These define resources rather than selectors reaching into the UI.
      if (rule.type === CSSRule.FONT_FACE_RULE || rule.type === CSSRule.KEYFRAMES_RULE) {
        return rule.cssText;
      }

      // Unknown at-rules are not a reason to bypass the content boundary.
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function serializeRootDeclarations(style: CSSStyleDeclaration): string {
  return Array.from(style)
    .filter((property) => !readerOwnsRootProperty(property))
    .map((property) => {
      const priority = style.getPropertyPriority(property);
      return `${property}: ${style.getPropertyValue(property)}${priority ? ` !${priority}` : ""};`;
    })
    .join(" ");
}

function readerOwnsRootProperty(property: string): boolean {
  return /^(?:all|background(?:-.+)?|color|font|font-family|font-size(?:-.+)?|line-height|margin(?:-.+)?|padding(?:-.+)?|border(?:-.+)?|(?:min-|max-)?(?:width|height|inline-size|block-size)|display|position|top|right|bottom|left|inset(?:-.+)?|float|clear|overflow(?:-.+)?|box-sizing)$/.test(property);
}

function scopeSelector(selector: string, contentRoot: string): ScopedSelector[] {
  const parts = parseSelector(selector);
  if (!parts) {
    return [];
  }
  const compounds = parts.compounds.map(parseCompound);
  if (compounds.some((compound) => !compound)) {
    return [];
  }
  const first = compounds[0]!;
  const rootIndexes = compounds.flatMap((compound, index) => compound!.root ? [index] : []);

  if (rootIndexes.length) {
    // html body and html > body describe the same synthetic root. A document
    // root cannot occur under an ordinary book element or beside another root.
    if (!first.root) {
      return [];
    }
    let rootEnd = 0;
    let suffix = first.suffix;
    if (compounds[1]?.root) {
      if (first.root !== "html" || compounds[1].root !== "body" ||
          ![" ", ">"].includes(parts.combinators[0]) || first.pseudoElement) {
        return [];
      }
      suffix += compounds[1].suffix;
      rootEnd = 1;
    }
    if (rootIndexes.some((index) => index > rootEnd) ||
        ["+", "~"].includes(parts.combinators[rootEnd])) {
      return [];
    }
    return [{
      selector: `${contentRoot}${suffix}${selectorTail(parts, rootEnd)}`,
      targetsRoot: rootEnd === compounds.length - 1 && !compounds[rootEnd]!.pseudoElement,
    }];
  }

  const scoped: ScopedSelector[] = [{
    selector: `${contentRoot} ${selector.trim()}`,
    targetsRoot: false,
  }];
  // Class selectors such as Calibre's .calibre can describe either the body
  // itself or a descendant. Keep both, with reader defaults removed only from
  // the root variant. Never let a root variant select a sibling reader control.
  if (first.canMatchBody && !["+", "~"].includes(parts.combinators[0])) {
    scoped.unshift({
      selector: `${contentRoot}${first.suffix}${selectorTail(parts, 0)}`,
      targetsRoot: compounds.length === 1 && !first.pseudoElement,
    });
  }
  return scoped;
}

function selectorTail(parts: SelectorParts, after: number): string {
  return parts.compounds.slice(after + 1).map((compound, offset) => {
    const combinator = parts.combinators[after + offset];
    return combinator === " " ? ` ${compound}` : ` ${combinator} ${compound}`;
  }).join("");
}

/** Split only at unescaped delimiters outside attributes and functions. */
function splitTopLevel(
  input: string,
  isDelimiter: (char: string) => boolean,
  keepDelimiters = false,
): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let quote = "";
  let escaped = false;
  let brackets = 0;
  let parentheses = 0;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[") {
      brackets += 1;
    } else if (char === "]") {
      if (--brackets < 0) return null;
    } else if (!brackets && char === "(") {
      parentheses += 1;
    } else if (!brackets && char === ")") {
      if (--parentheses < 0) return null;
    } else if (!brackets && !parentheses && isDelimiter(char)) {
      if (index > start) parts.push(input.slice(start, index));
      if (keepDelimiters) parts.push(char);
      start = index + 1;
    }
  }
  if (quote || brackets || parentheses || escaped) return null;
  if (start < input.length) parts.push(input.slice(start));
  return parts;
}

function parseSelector(selector: string): SelectorParts | null {
  const tokens = splitTopLevel(selector.trim(), (char) => /\s/.test(char) || ">+~".includes(char), true);
  if (!tokens?.length) return null;
  const compounds: string[] = [];
  const combinators: string[] = [];
  let pending: string | undefined;
  for (const token of tokens) {
    if (/^\s$/.test(token)) {
      if (compounds.length && !pending) pending = " ";
    } else if (/^[>+~]$/.test(token)) {
      if (!compounds.length || (pending && pending !== " ")) return null;
      pending = token;
    } else {
      if (compounds.length) combinators.push(pending ?? " ");
      compounds.push(token);
      pending = undefined;
    }
  }
  return pending && pending !== " " ? null : { compounds, combinators };
}

function parseCompound(compound: string): Compound | null {
  // Type selectors occur only at the beginning of a compound. Attribute values
  // and names such as .somebody must never be changed by a word replacement.
  const type = compound.match(/^(?:\*|[-_a-zA-Z][-_a-zA-Z0-9]*)/)?.[0] ?? "";
  const lowerType = type.toLowerCase();
  let root: Compound["root"] = lowerType === "html" || lowerType === "body" ? lowerType : undefined;
  let suffix = root || type === "*" ? compound.slice(type.length) : compound;
  let pseudoElement = false;
  let offset = 0;
  let brackets = 0;
  let parentheses = 0;
  let quote = "";
  let escaped = false;
  while (offset < suffix.length) {
    const char = suffix[offset];
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[") {
      brackets += 1;
    } else if (char === "]") {
      brackets -= 1;
    } else if (!brackets && char === "(") {
      parentheses += 1;
    } else if (!brackets && char === ")") {
      parentheses -= 1;
    } else if (!brackets && !parentheses) {
      if (char === "|" || char === "&") return null;
      const pseudo = char === ":" ? suffix.slice(offset).match(/^::?[-a-zA-Z]+/)?.[0].toLowerCase() : undefined;
      if (pseudo === ":root") {
        if (type && type !== "*" && !root) return null;
        root ??= "html";
        suffix = suffix.slice(0, offset) + suffix.slice(offset + pseudo.length);
        continue;
      }
      if (pseudo?.startsWith("::") || [":before", ":after", ":first-line", ":first-letter"].includes(pseudo ?? "")) {
        pseudoElement = true;
      }
    }
    offset += 1;
  }
  return { root, suffix, canMatchBody: !type || type === "*", pseudoElement };
}
