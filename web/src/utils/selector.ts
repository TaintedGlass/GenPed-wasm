/**
 * `[<attr>="<value>"]` with the value escaped for a selector string
 * (FINAL-FIX-IMPORT 3).
 *
 * A stored family id is user data: a `"` or `]` inside it would break out
 * of the quoted attribute value — `querySelector` throws a DOMException,
 * which in a focus-restore cleanup would abort the restore (and leave
 * the body scroll-locked). `CSS.escape` when the engine offers it (widely
 * supported; behind `globalThis.CSS` so a Node host without it takes the
 * fallback instead of throwing on the identifier), otherwise escape the
 * characters that can terminate or confuse a quoted attribute value:
 * backslash first so the escapes added next are not themselves escaped,
 * then control characters (a literal newline, carriage return or form feed
 * is a CSS bad-string token, and NUL is replaced before tokenisation), then
 * `"`, `[` and `]`. A control character is written as a hex escape with the
 * trailing space CSS consumes as its terminator (`\A ` for newline, `\0 `
 * for NUL), so the value stays inside one string token.
 */
export function attrSelector(attr: string, value: string): string {
  const escape =
    (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS?.escape ??
    ((raw: string) =>
      raw
        .replace(/\\/g, '\\\\')
        .replace(
          /[\u0000-\u001f\u007f]/g,
          (character) => `\\${character.charCodeAt(0).toString(16)} `,
        )
        .replace(/"/g, '\\"')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]'));
  return `[${attr}="${escape(value)}"]`;
}

/** The `[data-family="<id>"]` part of a library-row selector. */
export function familySelector(id: string): string {
  return attrSelector('data-family', id);
}
