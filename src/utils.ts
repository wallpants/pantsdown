import { type Lexer } from "./lexer.ts";
import { inline } from "./rules/inline.ts";
import { other } from "./rules/other.ts";
import {
   type HTMLAttrs,
   type PantsdownConfig,
   type SourceMap,
   type Token,
   type Tokens,
} from "./types.ts";

/**
 * Helpers
 */
const escapeReplacements: Record<string, string> = {
   "&": "&amp;",
   "<": "&lt;",
   ">": "&gt;",
   '"': "&quot;",
   "'": "&#39;",
};
const getEscapeReplacement = (ch: string) => escapeReplacements[ch]!;

// look into using Bun's Bun.escapeHTML()
// https://bun.sh/docs/api/utils#bun-escapehtml
/**
 * A token's child tokens, if it has any. Kept out of line on purpose: this
 * package ships its source, so consumers type-check it under their own
 * tsconfig, and without `exactOptionalPropertyTypes` an inline
 * `"tokens" in token` leaves `Text.tokens` possibly undefined. The declared
 * return type holds under either setting.
 */
export function childTokens(token: Token): Token[] | undefined {
   return "tokens" in token ? token.tokens : undefined;
}

export function escape(html: string, encode?: boolean) {
   if (encode) {
      if (other.escapeTest.test(html)) {
         return html.replace(other.escapeReplace, getEscapeReplacement);
      }
   } else {
      if (other.escapeTestNoEncode.test(html)) {
         return html.replace(other.escapeReplaceNoEncode, getEscapeReplacement);
      }
   }

   return html;
}

/** djb2 — stable, collision-tolerant key for identifying content across parses */
export function hashString(str: string): string {
   let hash = 5381;
   for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
   }
   return (hash >>> 0).toString(36);
}

const unescapeReplacements: Record<string, string> = Object.fromEntries(
   Object.entries(escapeReplacements).map(([ch, entity]) => [entity, ch]),
);

/** Text content of rendered inline html: tags stripped, `escape()` entities decoded */
export function getHtmlText(html: string) {
   return html
      .replace(/<[^>]*>/g, "")
      .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => unescapeReplacements[entity]!);
}

export function injectHtmlAttributes(html: string, attrs: HTMLAttrs, sourceMap?: SourceMap) {
   if (sourceMap) {
      attrs.push(["line-start", String(sourceMap[0])]);
      attrs.push(["line-end", String(sourceMap[1])]);
   }

   if (!attrs.length) return html;

   // closing tags cannot carry attributes
   if (/^\s*<\//.test(html)) return html;

   const closingBracket = /[a-zA-Z0-9\/"]>/;
   const match = closingBracket.exec(html);
   if (match) {
      let htmlAttrs = "";
      attrs.forEach((atrr) => (htmlAttrs += ` ${atrr[0]}="${atrr[1]}"`));
      const sliceIdx = match.index + (match[0] === "/>" ? 0 : 1);
      return html.slice(0, sliceIdx) + htmlAttrs + html.slice(sliceIdx);
   }
   return html;
}

export function fixHtmlLocalImageHref(html: string, config: PantsdownConfig): string {
   return config.renderer.relativeImageUrlPrefix
      ? html.replace(
           /<img\s+([^>]*?)src\s*=\s*(["'])([^>'"]+?)\2([^>]*)>/gm,
           (_m, g1, _g2, g3: string, g4) => {
              const href = fixLocalImageHref(g3, config);
              return `<img ${g1}src="${href}"${g4}>`;
           },
        )
      : html;
}

/**
 * Add GitHub-style inline styles to images with dimension attributes.
 * - If `height` or `width` is specified: adds `max-width: 100%`
 * - If `height` is specified: also adds `height: auto; max-height: {height}`
 */
export function addGithubImageStyles(html: string): string {
   return html.replace(/<img\s+([^>]*)>/gi, (_match, attrs: string) => {
      const heightMatch = /height\s*=\s*["']?(\d+(?:px)?)["']?/i.exec(attrs);
      const widthMatch = /width\s*=\s*["']?(\d+(?:px)?)["']?/i.exec(attrs);

      if (!heightMatch && !widthMatch) return _match;

      // Build style string matching GitHub's behavior
      const styles: string[] = ["max-width: 100%"];
      if (heightMatch?.[1]) {
         const value = heightMatch[1].endsWith("px") ? heightMatch[1] : `${heightMatch[1]}px`;
         styles.push("height: auto", `max-height: ${value}`);
      }

      // Check for existing style attribute
      const styleMatch = /style\s*=\s*["']([^"']*)["']/i.exec(attrs);
      let newAttrs = attrs;

      if (styleMatch?.[1]) {
         // Append to existing style
         const existingStyle = styleMatch[1].trim();
         const separator = existingStyle.endsWith(";") ? " " : "; ";
         const newStyle = existingStyle + separator + styles.join("; ");
         newAttrs = attrs.replace(styleMatch[0], `style="${newStyle}"`);
      } else {
         // Add new style attribute
         newAttrs = attrs + ` style="${styles.join("; ")}"`;
      }

      return `<img ${newAttrs}>`;
   });
}

export function fixLocalImageHref(href: string, config: PantsdownConfig): string {
   if (!config.renderer.relativeImageUrlPrefix) return href;

   // http://something
   const refIsExternal = /^[\w+]+:\/\//;
   const dummyUrl = "http://__dummy__";
   const dummyBaseUrl = new URL(config.renderer.relativeImageUrlPrefix, dummyUrl);
   const dummyUrlLength =
      dummyUrl.length + (config.renderer.relativeImageUrlPrefix.startsWith("/") ? 0 : 1);

   if (refIsExternal.test(href)) {
      // the URL is external, do not touch it
      return href;
   }

   if (href.startsWith("/")) {
      // the URL is from root
      return (
         (config.renderer.absoluteImageUrlPrefix ?? config.renderer.relativeImageUrlPrefix) +
         href.slice(1)
      );
   }

   try {
      const temp = new URL(href, dummyBaseUrl).href;
      return temp.slice(dummyUrlLength);
   } catch (_) {
      return href;
   }
}

/**
 * Numeric character references are recognized outside code and are equivalent to the
 * character they name. Values that are zero, out of range, or a surrogate become the
 * replacement character.
 */
export function decodeNumericCharacterReferences(text: string) {
   if (!other.numericCharacterReference.test(text)) {
      return text;
   }
   // A decoded character must not join its neighbours into a new reference,
   // so every `&` that is not already one is escaped here.
   return text.replace(
      other.numericCharacterReferenceOrAmpersand,
      (_, dec: string | undefined, hex: string | undefined) => {
         if (dec === undefined && hex === undefined) {
            return "&amp;";
         }
         const code = dec === undefined ? Number.parseInt(hex!, 16) : Number.parseInt(dec, 10);
         if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
            return "\uFFFD";
         }
         return code === 38 ? "&amp;" : String.fromCodePoint(code);
      },
   );
}

export function cleanUrl(href: string) {
   try {
      href = encodeURI(href).replace(other.percentDecode, "%");
   } catch (_) {
      return null;
   }
   return href;
}

export const noopTest = { exec: () => null };

export function splitCells(tableRow: string, count?: number) {
   // ensure that every cell-delimiting pipe has a space
   // before it to distinguish it from an escaped pipe
   const row = tableRow.replace(other.findPipe, (_match, offset: number, str: string) => {
         let escaped = false;
         let curr = offset;
         while (--curr >= 0 && str[curr] === "\\") escaped = !escaped;
         if (escaped) {
            // odd number of slashes means | is escaped
            // so we leave it alone
            return "|";
         } else {
            // add space before unescaped |
            return " |";
         }
      }),
      cells = row.split(other.splitPipe);

   // First/last cell in a row cannot be empty if it has no leading/trailing pipe
   if (!cells[0]?.trim()) {
      cells.shift();
   }
   if (cells.length > 0 && !cells[cells.length - 1]?.trim()) {
      cells.pop();
   }

   if (count) {
      if (cells.length > count) {
         cells.splice(count);
      } else {
         while (cells.length < count) cells.push("");
      }
   }

   for (let i = 0, len = cells.length; i < len; i++) {
      // leading or trailing whitespace is ignored per the gfm spec
      cells[i] = cells[i]!.trim().replace(other.slashPipe, "|");
   }
   return cells;
}

/**
 * Remove trailing 'c's. Equivalent to str.replace(/c*$/, '').
 * /c*$/ is vulnerable to REDOS.
 *
 * @param str
 * @param c
 * @param invert Remove suffix of non-c chars instead. Default falsey.
 */
export function rtrim(str: string, c: string, invert?: boolean) {
   const l = str.length;
   if (l === 0) {
      return "";
   }

   // Length of suffix matching the invert condition.
   let suffLen = 0;

   // Step left until we fail to match the invert condition.
   while (suffLen < l) {
      const currChar = str.charAt(l - suffLen - 1);
      if (currChar === c && !invert) {
         suffLen++;
      } else if (currChar !== c && invert) {
         suffLen++;
      } else {
         break;
      }
   }

   return str.slice(0, l - suffLen);
}

export function trimTrailingBlankLines(str: string) {
   const lines = str.split("\n");
   let end = lines.length - 1;
   while (end >= 0 && other.blankLine.test(lines[end]!)) {
      end--;
   }
   if (lines.length - end <= 2) {
      // we want to keep single trailing blank lines
      return str;
   }

   return lines.slice(0, end + 1).join("\n");
}

/**
 * Normalizes a link label so definitions and references can be matched.
 * CommonMark asks for a Unicode case fold, which `toLowerCase()` does not
 * reach: `ẞ` lowercases to `ß` and so never meets `SS`. Round-tripping
 * through upper case does, as in commonmark.js; the final `toLowerCase()`
 * keeps the folded label lower case, the form `def.tag` has always used.
 */
export function normalizeLabel(label: string) {
   // The spec also asks for leading and trailing spaces, tabs and line endings
   // to be stripped, and for internal runs of them to collapse to one space.
   // Doing it here keeps every call site in agreement: the definition and the
   // reference have to normalize to the same key.
   return label
      .trim()
      .replace(other.multipleSpaceGlobal, " ")
      .toLowerCase()
      .toUpperCase()
      .toLowerCase();
}

export function findClosingBracket(str: string, b: string) {
   // an opening bracket on its own is still unbalanced, so both have to be absent
   if (!b[0] || !b[1] || (!str.includes(b[0]) && !str.includes(b[1]))) {
      return -1;
   }

   let level = 0;
   for (let i = 0, len = str.length; i < len; i++) {
      if (str[i] === "\\") {
         i++;
      } else if (str[i] === b[0]) {
         level++;
      } else if (str[i] === b[1]) {
         level--;
         if (level < 0) {
            return i;
         }
      }
   }
   if (level > 0) {
      return -2;
   }
   return -1;
}

/**
 * Remove the bracket escapes that the label match consumed, but leave code
 * spans untouched: their content is literal, so a `\[` or `\]` inside a
 * code span is not an escape.
 */
function unescapeLinkLabel(label: string): string {
   let result = "";
   for (let i = 0; i < label.length; i++) {
      if (label[i] === "`") {
         const code = inline.code.exec(label.slice(i));
         if (code) {
            result += code[0];
            i += code[0].length - 1;
            continue;
         }
      }
      if (label[i] === "\\" && (label[i + 1] === "[" || label[i + 1] === "]")) {
         result += label.charAt(i + 1);
         i++;
         continue;
      }
      result += label.charAt(i);
   }
   return result;
}

export function outputLink(
   cap: string[],
   link: Pick<Tokens["Link"], "href" | "title">,
   raw: string,
   lexer: Lexer,
): Tokens["Link"] | Tokens["Image"] | undefined {
   const href = link.href;
   const title = link.title || null;
   const text = unescapeLinkLabel(cap[1] ?? "");
   const isImage = cap[0]?.charAt(0) === "!";

   const outerInLink = lexer.state.inLink;
   const outerLinkEmitted = lexer.state.linkEmitted;
   const outerInRawBlock = lexer.state.inRawBlock;
   lexer.state.inLink = true;
   lexer.state.linkEmitted = false;
   const tokens = lexer.inlineTokens(text);
   // widen: TS keeps the `= false` narrowing across the inlineTokens call that sets it
   const textHasLink = lexer.state.linkEmitted as boolean;
   lexer.state.linkEmitted = outerLinkEmitted;
   lexer.state.inLink = outerInLink;

   if (!isImage) {
      // CommonMark: "Links may not contain other links, at any level of nesting."
      // Bail so the caller falls through to text and the inner link is the one kept.
      // Images are exempt: their text is flattened into an alt attribute.
      if (textHasLink) {
         // these tokens are discarded, so undo the raw-block state they opened;
         // leaving it set would suppress escaping for the text that is re-scanned
         lexer.state.inRawBlock = outerInRawBlock;
         return;
      }
      lexer.state.linkEmitted = true;
   }

   return {
      type: isImage ? "image" : "link",
      raw,
      href,
      title,
      text,
      tokens,
   };
}

export function indentCodeCompensation(raw: string, text: string) {
   const matchIndentToCode = other.indentCodeCompensation.exec(raw);

   if (matchIndentToCode === null) {
      return text;
   }

   const indentToCode = matchIndentToCode[1];

   return text
      .split("\n")
      .map((node) => {
         const matchIndentInNode = other.beginningSpace.exec(node);
         if (matchIndentInNode === null) {
            return node;
         }

         const [indentInNode] = matchIndentInNode;

         // Up to the fence's own indentation is removed from each line, so a line
         // indented less than the fence loses whatever indentation it has.
         return node.slice(Math.min(indentInNode.length, indentToCode?.length ?? 0));
      })
      .join("\n");
}

/**
 * Does the link label end inside a raw token (html tag or autolink) that starts
 * within it? Such a token takes precedence over the link, so its closing `]`
 * does not close the label.
 */
export function isLabelEndInsideToken(src: string, label: string, labelStart: number) {
   if (!label.includes("<")) {
      return false;
   }

   for (let i = 0; i < label.length; i++) {
      if (label[i] === "\\") {
         i++;
         continue;
      }

      if (label[i] === "`") {
         const code = inline.code.exec(label.slice(i));
         if (code) {
            i += code[0].length - 1;
            continue;
         }
      }

      if (label[i] !== "<") {
         continue;
      }

      const tokenSrc = src.slice(labelStart + i);
      const token = inline.tag.exec(tokenSrc) ?? inline.autolink.exec(tokenSrc);
      if (!token) {
         continue;
      }

      if (token[0].length > label.length - i) {
         return true;
      }
      i += token[0].length - 1;
   }
   return false;
}

function makeAlertRegex(type: string) {
   return new RegExp(`^(?:\\[\\!${type.toUpperCase()}\\]|[\\*]{2}${type}[\\*]{2})[ \\t]*\\n?`);
}

export const ALERTS = [
   {
      variant: "Note",
      regex: makeAlertRegex("Note"),
      icon: '<svg class="octicon octicon-info" style="margin-right: 0.5rem;" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"></path></svg>',
   },
   {
      variant: "Important",
      regex: makeAlertRegex("Important"),
      icon: '<svg class="octicon octicon-report" style="margin-right: 0.5rem;" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M0 1.75C0 .784.784 0 1.75 0h12.5C15.216 0 16 .784 16 1.75v9.5A1.75 1.75 0 0 1 14.25 13H8.06l-2.573 2.573A1.458 1.458 0 0 1 3 14.543V13H1.75A1.75 1.75 0 0 1 0 11.25Zm1.75-.25a.25.25 0 0 0-.25.25v9.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h6.5a.25.25 0 0 0 .25-.25v-9.5a.25.25 0 0 0-.25-.25Zm7 2.25v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"></path></svg>',
   },
   {
      variant: "Warning",
      regex: makeAlertRegex("Warning"),
      icon: '<svg class="octicon octicon-alert" style="margin-right: 0.5rem;" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"></path></svg>',
   },
   {
      variant: "Tip",
      regex: makeAlertRegex("Tip"),
      icon: '<svg class="octicon octicon-alert" style="margin-right: 0.5rem;" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M8 1.5c-2.363 0-4 1.69-4 3.75 0 .984.424 1.625.984 2.304l.214.253c.223.264.47.556.673.848.284.411.537.896.621 1.49a.75.75 0 0 1-1.484.211c-.04-.282-.163-.547-.37-.847a8.456 8.456 0 0 0-.542-.68c-.084-.1-.173-.205-.268-.32C3.201 7.75 2.5 6.766 2.5 5.25 2.5 2.31 4.863 0 8 0s5.5 2.31 5.5 5.25c0 1.516-.701 2.5-1.328 3.259-.095.115-.184.22-.268.319-.207.245-.383.453-.541.681-.208.3-.33.565-.37.847a.751.751 0 0 1-1.485-.212c.084-.593.337-1.078.621-1.489.203-.292.45-.584.673-.848.075-.088.147-.173.213-.253.561-.679.985-1.32.985-2.304 0-2.06-1.637-3.75-4-3.75ZM5.75 12h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5ZM6 15.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1-.75-.75Z"/></svg>',
   },
   {
      variant: "Caution",
      regex: makeAlertRegex("Caution"),
      icon: '<svg class="octicon octicon-alert" style="margin-right: 0.5rem;" viewBox="0 0 16 16" version="1.1" width="16" height="16" aria-hidden="true"><path d="M4.47.22A.749.749 0 0 1 5 0h6c.199 0 .389.079.53.22l4.25 4.25c.141.14.22.331.22.53v6a.749.749 0 0 1-.22.53l-4.25 4.25A.749.749 0 0 1 11 16H5a.749.749 0 0 1-.53-.22L.22 11.53A.749.749 0 0 1 0 11V5c0-.199.079-.389.22-.53Zm.84 1.28L1.5 5.31v5.38l3.81 3.81h5.38l3.81-3.81V5.31L10.69 1.5ZM8 4a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 8 4Zm0 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>',
   },
];

type LastPossibleEmStrongCloserIndex = {
   /** Last `*` run that can close emphasis or strong. `-1` if none. */
   "*": number;
   /** Last `_` run that can close emphasis or strong. `-1` if none. */
   _: number;
};

/**
 * Closer hints for one inline `maskedSrc`. Held only while that pass runs.
 */
type EmStrongDelCloserHintFrame = {
   maskedSrc: string;
   lastPossibleEmStrongCloserIndex: LastPossibleEmStrongCloserIndex;
   /** Last `~` run that can close strikethrough. `-1` if none. */
   lastPossibleDelCloserIndex: number;
};

/**
 * Hint stacks for inline passes currently running. Keyed by the tokenizer
 * instance so parses do not share frames. Nested `inlineTokens` calls push
 * a frame. The entry is removed when the outermost pass ends, so
 * `maskedSrc` is not retained once parsing returns.
 */
const emStrongDelCloserHintStacks = new WeakMap<object, EmStrongDelCloserHintFrame[]>();

/**
 * Last indexes of `*` / `_` runs that can close emphasis or strong, and of
 * a `~` run that can close strikethrough.
 *
 * A run can close only when it is not preceded by ASCII whitespace or the
 * start of the string. The right-delim regexes accept a closer only in
 * groups 1, 2, 5, and 6, and each of those requires that predecessor. When
 * the opener's window has no such run, the regex scan cannot succeed.
 * Finding one only means "keep looking": CommonMark rules 9–10 and mid-run
 * openers are still applied in the loop.
 */
function scanLastPossibleEmStrongDelClosers(src: string): EmStrongDelCloserHintFrame {
   const lastPossibleEmStrongCloserIndex: LastPossibleEmStrongCloserIndex = { "*": -1, _: -1 };
   let lastPossibleDelCloserIndex = -1;
   const len = src.length;
   for (let i = 0; i < len; i++) {
      const ch = src[i];
      if (ch !== "*" && ch !== "_" && ch !== "~") {
         continue;
      }
      // A leading run has no predecessor, same as one after a line break.
      const prev = i === 0 ? "\n" : src[i - 1];
      let j = i + 1;
      while (j < len && src[j] === ch) {
         j++;
      }
      if (prev !== " " && prev !== "\t" && prev !== "\n" && prev !== "\r" && prev !== "\f") {
         if (ch === "~") {
            lastPossibleDelCloserIndex = i;
         } else {
            lastPossibleEmStrongCloserIndex[ch] = i;
         }
      }
      i = j - 1;
   }
   return {
      maskedSrc: src,
      lastPossibleEmStrongCloserIndex,
      lastPossibleDelCloserIndex,
   };
}

/**
 * Scan `maskedSrc` once for the last `*` / `_` run that can close emphasis
 * or strong and the last `~` run that can close strikethrough.
 * `endEmStrongDelCloserScan` drops this frame when the inline pass ends.
 */
export function beginEmStrongDelCloserScan(tokenizer: object, maskedSrc: string): void {
   const frame = scanLastPossibleEmStrongDelClosers(maskedSrc);
   const stack = emStrongDelCloserHintStacks.get(tokenizer);
   if (stack) {
      stack.push(frame);
   } else {
      emStrongDelCloserHintStacks.set(tokenizer, [frame]);
   }
}

/**
 * Drop the closer-hint frame for the inline pass that just finished.
 * Removing the last frame drops the tokenizer's `maskedSrc` reference.
 */
export function endEmStrongDelCloserScan(tokenizer: object): void {
   const stack = emStrongDelCloserHintStacks.get(tokenizer);
   if (!stack) {
      return;
   }
   stack.pop();
   if (stack.length === 0) {
      emStrongDelCloserHintStacks.delete(tokenizer);
   }
}

/**
 * Index in `maskedSrc` of the last `*` or `_` run that can close emphasis
 * or strong. Uses the active inline-pass scan when `maskedSrc` is that
 * pass's source; otherwise scans this string and discards the result.
 */
export function cachedLastPossibleEmStrongCloserIndex(
   tokenizer: object,
   maskedSrc: string,
   delim: "*" | "_",
): number {
   const frame = emStrongDelCloserHintStacks.get(tokenizer)?.at(-1);
   if (frame?.maskedSrc === maskedSrc) {
      return frame.lastPossibleEmStrongCloserIndex[delim];
   }
   return scanLastPossibleEmStrongDelClosers(maskedSrc).lastPossibleEmStrongCloserIndex[delim];
}

/**
 * Index in `maskedSrc` of the last `~` run that can close strikethrough.
 * Uses the active inline-pass scan when `maskedSrc` is that pass's
 * source; otherwise scans this string and discards the result.
 */
export function cachedLastPossibleDelCloserIndex(tokenizer: object, maskedSrc: string): number {
   const frame = emStrongDelCloserHintStacks.get(tokenizer)?.at(-1);
   if (frame?.maskedSrc === maskedSrc) {
      return frame.lastPossibleDelCloserIndex;
   }
   return scanLastPossibleEmStrongDelClosers(maskedSrc).lastPossibleDelCloserIndex;
}

export function expandTabs(line: string, indent = 0) {
   let col = indent;
   let expanded = "";
   for (const char of line) {
      if (char === "\t") {
         const added = 4 - (col % 4);
         expanded += " ".repeat(added);
         col += added;
      } else {
         expanded += char;
         col++;
      }
   }

   return expanded;
}

/**
 * Expands the tabs in block quote markers and the indentation after them to spaces, with tab
 * stops measured from the start of the line. Inside fenced code the indentation is code content,
 * so a tab there stays literal. Lines from the first list item on are returned as is, because
 * the item's columns and the fences inside it are not tracked here.
 */
export function expandBlockquoteTabs(lines: string[]) {
   let fence: { marker: string; depth: number } | undefined;
   let inListItem = false;
   return lines
      .map((line) => {
         if (inListItem) {
            return line;
         }
         const { depth, expanded, keptIndent, content } = splitBlockquoteLine(
            line,
            fence?.depth ?? Infinity,
         );
         if (fence?.depth !== depth) {
            fence = undefined;
         }
         if (fence) {
            const close = other.blockquoteFenceClose.exec(content)?.[1];
            if (
               !close ||
               !close.startsWith(fence.marker.charAt(0)) ||
               close.length < fence.marker.length
            ) {
               return keptIndent;
            }
            fence = undefined;
            return expanded;
         }
         inListItem = other.blockquoteListItemStart.test(content);
         if (inListItem) {
            return line;
         }
         const open = other.blockquoteFenceOpen.exec(content)?.[1];
         if (open) {
            fence = { marker: open, depth };
         }
         return expanded;
      })
      .join("\n");
}

/**
 * Reads the `>` markers at the start of a line. `expanded` has the tabs in them and in the
 * content's first four columns of indentation expanded, `keptIndent` only the tab that the
 * optional space after the last marker cuts into, and `content` is what follows the markers.
 */
function splitBlockquoteLine(line: string, maxDepth: number) {
   let i = 0;
   let col = 0;
   let depth = 0;
   let contentCol = 0;
   let prefix = "";

   while (depth < maxDepth) {
      let j = i;
      let markerCol = col;
      while (line[j] === " " || line[j] === "\t") {
         markerCol += tabWidth(line.charAt(j), markerCol);
         j++;
      }
      if (line[j] !== ">" || markerCol - contentCol > 3) {
         break;
      }
      prefix += " ".repeat(markerCol - col) + ">";
      depth++;
      i = j + 1;
      col = markerCol + 1;
      contentCol = line[i] === " " || line[i] === "\t" ? col + 1 : col;
   }

   if (depth === 0) {
      return { depth, expanded: line, keptIndent: line, content: line };
   }

   let indent = "";
   let keptIndent = "";
   while ((line[i] === " " || line[i] === "\t") && col < contentCol + 4) {
      const added = tabWidth(line.charAt(i), col);
      indent += " ".repeat(added);
      keptIndent += col < contentCol && added > 1 ? " ".repeat(added) : line.charAt(i);
      col += added;
      i++;
   }

   const rest = line.slice(i);
   return {
      depth,
      expanded: prefix + indent + rest,
      keptIndent: prefix + keptIndent + rest,
      content: " ".repeat(Math.max(0, col - contentCol)) + rest,
   };
}

function tabWidth(char: string, col: number) {
   return char === "\t" ? 4 - (col % 4) : 1;
}
