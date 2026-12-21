/**
 * Notes are rich text, but stored HTML is untrusted input.
 *
 * A note is written into the notebook with `innerHTML`, and it comes back from
 * localStorage, from a saved family, or from a file another build wrote. A
 * `script` or an `onerror` attribute in it would run with the app's origin, so
 * every note is passed through this allowlist on the way in *and* on the way
 * out. Only the formatting the notebook's own toolbar produces survives:
 * emphasis, headings, lists, colours, and inline data-URL images.
 *
 * The sanitizer is a small tokenizer rather than a DOM parser so it runs in the
 * Node test environment and gives the same answer without a browser.
 */

/** Tags the notebook toolbar (or execCommand) produces and we keep. */
const ALLOWED_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'br',
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'ul',
  'ol',
  'li',
  'span',
  'font',
  'img',
  'blockquote',
]);

const VOID_TAGS = new Set(['br', 'img']);

/** Elements whose *content* is dangerous too, not just the tag. */
const DROP_CONTENT = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'template',
  'noscript',
  'svg',
  'math',
]);

/** A CSS colour: hex, rgb()/hsl() family, or a plain colour name. */
const COLOUR = /^(#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s/+-]+\)|[a-z]{3,24})$/i;

/** An inline image the notebook itself embeds, and nothing else. */
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i;

/**
 * The image types a note can actually keep.
 *
 * The notebook embeds pictures as data URLs, and the sanitizer above stores
 * only these. The picker must offer the same list: accepting `image/*` let an
 * SVG or AVIF appear in the editor and then silently vanish on the next
 * commit, because the sanitizer dropped it.
 */
export const NOTE_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
] as const;

/** Whether a picked file is a type the note can store. */
export function isNoteImageType(type: string): boolean {
  return (NOTE_IMAGE_TYPES as readonly string[]).includes(type);
}

/**
 * The longest tag the tokenizer reads before it gives up and treats the rest
 * as text.
 *
 * A note is capped at a few MiB by the notebook, so a real tag (even an
 * embedded image) is far below this. The cap only bounds the work on malformed
 * input: an unmatched quote would otherwise let one "tag" run to the end of the
 * note, again for every later `<`.
 */
const MAX_TAG_LENGTH = 4 * 1024 * 1024;

const TAG_NAME_START = /[a-zA-Z]/;
const TAG_NAME_REST = /[a-zA-Z0-9:-]/;

/** One tag found by the tokenizer: its name, kind and raw attribute text. */
interface TagToken {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attributes: string;
}

function escapeText(text: string): string {
  // A raw `<` that did not start a tag would be re-parsed as one when the
  // sanitized string is assigned to innerHTML.
  return text.replace(/</g, '&lt;');
}

function escapeAttribute(value: string): string {
  // `&` is deliberately left alone. A browser serialises an attribute's
  // decoded value with entities, so escaping the ampersand again would grow
  // `a&amp;b` into `a&amp;amp;b` on every sanitise pass. Entity references are
  // decoded only after the attribute has been tokenised, so an unescaped `&`
  // cannot end the quoted attribute: the quote itself is escaped below.
  return value
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Parse `name="value"` pairs, keeping the last value of a repeated name. */
function attributesOf(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    if (name === undefined) continue;
    const lower = name.toLowerCase();
    if (lower === '/' || lower === '') continue;
    attributes.set(lower, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

/** Keep only colour declarations with a value that is plainly a colour. */
function sanitiseStyle(style: string): string {
  const kept: string[] = [];
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (property !== 'color' && property !== 'background-color') continue;
    if (!COLOUR.test(value)) continue;
    kept.push(`${property}: ${value}`);
  }
  return kept.join('; ');
}

/** The sanitised attribute text, or null when the tag itself must be dropped. */
function sanitisedAttributes(name: string, source: string): string | null {
  const attributes = attributesOf(source);
  const kept: string[] = [];
  if (name === 'img') {
    const src = attributes.get('src') ?? '';
    // An image without a safe source is nothing: emitting `<img>` would leave
    // a broken image (and a request) in the note.
    if (!DATA_IMAGE.test(src)) return null;
    kept.push(`src="${escapeAttribute(src)}"`);
    const alt = attributes.get('alt');
    if (alt) kept.push(`alt="${escapeAttribute(alt)}"`);
    return kept.length ? ` ${kept.join(' ')}` : '';
  }
  if (name === 'font') {
    const color = attributes.get('color');
    if (color && COLOUR.test(color)) kept.push(`color="${escapeAttribute(color)}"`);
    return kept.length ? ` ${kept.join(' ')}` : '';
  }
  const style = attributes.get('style');
  if (style) {
    const clean = sanitiseStyle(style);
    if (clean) kept.push(`style="${escapeAttribute(clean)}"`);
  }
  return kept.length ? ` ${kept.join(' ')}` : '';
}

/**
 * Read the tag that starts at `start` (which is a `<`).
 *
 * Returns null when this `<` does not start a tag at all, and `'unterminated'`
 * when it starts one that never closes (an unmatched quote, usually). The
 * distinction matters for the cost: an unterminated tag ends the scan, so a
 * note full of them is still read once, not once per `<`.
 *
 * This is a single forward scan with quote state, not a backtracking pattern:
 * every character is looked at once, so an unmatched quote costs the length of
 * the note at worst, never its square.
 */
function readTag(html: string, start: number): TagToken | 'unterminated' | null {
  let at = start + 1;
  const closing = html[at] === '/';
  if (closing) at += 1;
  if (!TAG_NAME_START.test(html[at] ?? '')) return null;
  const nameStart = at;
  at += 1;
  while (at < html.length) {
    const ch = html[at];
    if (ch === undefined || !TAG_NAME_REST.test(ch)) break;
    at += 1;
  }
  const name = html.slice(nameStart, at).toLowerCase();

  let quote: '"' | "'" | null = null;
  for (; at < html.length; at += 1) {
    const character = html[at];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '>') {
      return {
        name,
        closing,
        selfClosing: html[at - 1] === '/',
        attributes: html.slice(nameStart + name.length, at),
      };
    }
    if (at - start > MAX_TAG_LENGTH) return 'unterminated';
  }
  return 'unterminated';
}

/**
 * Where the comment whose body starts at `start` (just past `<!--`) ends.
 *
 * A browser does not only end a comment at `-->`: `--!>` closes one too, and
 * an empty comment closes abruptly at `<!-->` or `<!--->`. Recognising only
 * `-->` would treat the text after the other terminators as comment and drop
 * it from the note on the next sanitise pass.
 */
function commentEnd(html: string, start: number): number {
  if (html[start] === '>') return start + 1;
  if (html[start] === '-' && html[start + 1] === '>') return start + 2;
  const close = html.slice(start).search(/--!?>/);
  if (close < 0) return -1;
  // `-->` is three characters, `--!>` four.
  return start + close + (html[start + close + 2] === '!' ? 4 : 3);
}

/**
 * The note HTML with everything outside the allowlist removed.
 *
 * Disallowed tags are unwrapped (their text stays), except for elements whose
 * content is executable, which are dropped whole. Every attribute is dropped
 * unless it is a colour, a filtered style, or a data-URL image source.
 */
export function sanitiseNoteHtml(html: string): string {
  let result = '';
  /** Start of the text not yet copied to the result. */
  let textStart = 0;
  let dropping: string | null = null;
  const flushText = (end: number) => {
    if (!dropping && end > textStart) result += escapeText(html.slice(textStart, end));
  };

  let at = 0;
  while (at < html.length) {
    if (html[at] !== '<') {
      at += 1;
      continue;
    }
    if (html.startsWith('<!--', at)) {
      const end = commentEnd(html, at + 4);
      flushText(at);
      // An unclosed comment swallows the rest, as a browser's would.
      if (end < 0) return result;
      at = end;
      textStart = at;
      continue;
    }
    const tag = readTag(html, at);
    if (tag === 'unterminated') {
      // An unmatched quote: the rest is text, escaped, and the scan ends here.
      flushText(html.length);
      return result;
    }
    if (!tag) {
      // Not a tag: keep the `<` as text and look for the next one.
      at += 1;
      continue;
    }
    // The token's raw length is `<` + `/` + name + attributes + `>`.
    const rawLength = 1 + (tag.closing ? 1 : 0) + tag.name.length + tag.attributes.length + 1;
    flushText(at);
    at += rawLength;
    textStart = at;

    if (dropping) {
      if (tag.closing && tag.name === dropping) dropping = null;
      continue;
    }
    if (DROP_CONTENT.has(tag.name)) {
      if (!tag.closing && !tag.selfClosing) dropping = tag.name;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag.name)) continue;
    if (tag.closing) {
      if (!VOID_TAGS.has(tag.name)) result += `</${tag.name}>`;
      continue;
    }
    const attributes = sanitisedAttributes(tag.name, tag.attributes);
    if (attributes === null) continue;
    result += `<${tag.name}${attributes}>`;
  }
  if (!dropping) flushText(html.length);
  return result;
}

/**
 * Whether two note HTML strings are the same note to the browser.
 *
 * The notebook writes the sanitised form into a contentEditable, and the
 * browser serialises it its own way (`<br>` vs `<br/>`, attribute quoting,
 * entity spelling). Comparing the raw strings would call that a change and
 * rewrite `innerHTML`, which moves the caret to the start. The sanitiser is
 * the canonical form both sides reduce to, and it is idempotent, so comparing
 * sanitised forms recognises the browser's own serialisation as no change.
 *
 * A non-breaking space is the one entity the two sides spell differently: the
 * browser writes U+00A0 as `&nbsp;`, while a note stored with the literal
 * character keeps it. They are the same text, so both spellings compare equal.
 */
export function sameNoteHtml(a: string, b: string): boolean {
  if (a === b) return true;
  const canonical = (html: string) =>
    // The browser writes `&nbsp;`; a stored note may carry the numeric form
    // with either the x or the hex digit in the other case (`&#xA0;`, `&#XA0;`).
    sanitiseNoteHtml(html).replace(/&nbsp;|&#160;|&#[xX][aA]0;/g, '\u00a0');
  return canonical(a) === canonical(b);
}

