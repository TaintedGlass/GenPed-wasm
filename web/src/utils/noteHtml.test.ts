import { describe, expect, it } from 'vitest';
import {
  NOTE_IMAGE_TYPES,
  isNoteImageType,
  sameNoteHtml,
  sanitiseNoteHtml,
} from './noteHtml';

const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

describe('sanitiseNoteHtml', () => {
  it('keeps the formatting the notebook writes', () => {
    const html =
      '<h1>Plan</h1><p><b>Bold</b> and <i>italic</i> and <u>under</u></p>' +
      '<ul><li>one</li></ul><span style="color: #a51b33">red</span>' +
      `<img src="${IMAGE}">`;
    expect(sanitiseNoteHtml(html)).toBe(html);
  });

  it('drops executable elements with their content', () => {
    expect(sanitiseNoteHtml('<p>a</p><script>alert(1)</script><p>b</p>')).toBe(
      '<p>a</p><p>b</p>',
    );
    expect(sanitiseNoteHtml('<style>body{display:none}</style>ok')).toBe('ok');
    expect(sanitiseNoteHtml('<iframe src="x">fallback</iframe>ok')).toBe('ok');
    expect(sanitiseNoteHtml('<svg onload="alert(1)"><circle /></svg>ok')).toBe('ok');
  });

  it('unwraps unknown tags and keeps their text', () => {
    expect(sanitiseNoteHtml('<marquee>hello</marquee>')).toBe('hello');
    expect(sanitiseNoteHtml('<a href="javascript:alert(1)">link</a>')).toBe('link');
  });

  it('drops every event handler and dangerous attribute', () => {
    expect(sanitiseNoteHtml('<img src="x" onerror="alert(1)">')).toBe('');
    expect(sanitiseNoteHtml('<img src="javascript:alert(1)">')).toBe('');
    expect(
      sanitiseNoteHtml(`<img src="${IMAGE}" onerror="alert(1)" width="10">`),
    ).toBe(`<img src="${IMAGE}">`);
    expect(sanitiseNoteHtml('<b onclick="alert(1)">x</b>')).toBe('<b>x</b>');
    expect(sanitiseNoteHtml('<font color="red" onmouseover="x">x</font>')).toBe(
      '<font color="red">x</font>',
    );
  });

  it('filters styles to plain colours', () => {
    expect(
      sanitiseNoteHtml(
        '<span style="color: red; background-color: #fff; background-image: url(javascript:alert(1)); position: fixed">x</span>',
      ),
    ).toBe('<span style="color: red; background-color: #fff">x</span>');
    expect(sanitiseNoteHtml('<span style="color: expression(alert(1))">x</span>')).toBe(
      '<span>x</span>',
    );
  });

  it('escapes a stray angle bracket instead of letting it start a tag', () => {
    expect(sanitiseNoteHtml('1 < 2')).toBe('1 &lt; 2');
    expect(sanitiseNoteHtml('&lt;img src=x onerror=alert(1)&gt;')).toBe(
      '&lt;img src=x onerror=alert(1)&gt;',
    );
  });

  it('leaves an unclosed dangerous element dropping to the end', () => {
    expect(sanitiseNoteHtml('<p>a</p><script>alert(1)')).toBe('<p>a</p>');
  });

  it('drops an unclosed comment to the end, as a browser would', () => {
    expect(sanitiseNoteHtml('<p>a</p><!-- never closed <script>x')).toBe('<p>a</p>');
    expect(sanitiseNoteHtml('before <!-- closed --> after')).toBe('before  after');
  });

  it('ends a comment at every terminator a browser recognises', () => {
    // A browser also closes a comment at `--!>`, and closes an empty one
    // abruptly at `<!-->` / `<!--->`. Recognising only `-->` treated the text
    // after them as comment and dropped it on the next sanitise pass.
    expect(sanitiseNoteHtml('a<!-->b')).toBe('ab');
    expect(sanitiseNoteHtml('a<!--->b')).toBe('ab');
    expect(sanitiseNoteHtml('a<!-- x --!>b')).toBe('ab');
    expect(sanitiseNoteHtml('a<!-- x -->b')).toBe('ab');
  });

  it('does not double-escape image alt text on repeated passes', () => {
    // innerHTML hands back `a&amp;b` for an alt of `a&b`; escaping the
    // ampersand again used to grow the note on every pass.
    const source = `<img src="${IMAGE}" alt="a&amp;b">`;
    const once = sanitiseNoteHtml(source);
    expect(once).toBe(source);
    expect(sanitiseNoteHtml(once)).toBe(once);
    expect(sanitiseNoteHtml(`<img src="${IMAGE}" alt="1 < 2">`)).toBe(
      `<img src="${IMAGE}" alt="1 &lt; 2">`,
    );
  });

  it('fails closed on an unmatched quote without rescanning', () => {
    // One tag start with a quote that never closes: everything after it is
    // text, escaped, so no later `<` can be mistaken for a tag.
    expect(sanitiseNoteHtml('<a title="x <b>not a tag</b>')).toBe(
      '&lt;a title="x &lt;b>not a tag&lt;/b>',
    );
  });

  it('stays fast on adversarial input (2 MiB of unmatched quotes)', () => {
    // This is the shape that made the old regex quadratic: 100k tag starts
    // with an open quote and no closing one. The tokenizer reads it once.
    const input = '<a b="'.repeat(100_000) + 'x'.repeat(2 * 1024 * 1024);
    const started = performance.now();
    const output = sanitiseNoteHtml(input);
    const elapsed = performance.now() - started;
    expect(output.startsWith('&lt;a b="')).toBe(true);
    expect(output).not.toContain('<a');
    // A hard bound: the old regex took tens of seconds here, the linear scan
    // well under a second, so 2 s leaves room for a slow CI machine.
    expect(elapsed).toBeLessThan(2000);
  });

  it('is idempotent', () => {
    const once = sanitiseNoteHtml('<p onclick="x">a<script>b</script><img src="x"></p>');
    expect(sanitiseNoteHtml(once)).toBe(once);
  });

  it('is idempotent on arbitrary fragments (property-style)', () => {
    // A small deterministic generator over the tokens that used to be able to
    // grow a note: entities, quotes, tags, comments and the allowlisted
    // elements with their attributes.
    const pieces = [
      '<',
      '>',
      '&',
      '"',
      "'",
      '&amp;',
      '&quot;',
      '&lt;',
      '&nbsp;',
      '<b>',
      '</b>',
      `<img src="${IMAGE}" alt="x&amp;y">`,
      '<!--',
      '-->',
      '<script>',
      '</script>',
      '<p style="color: red">',
      'text',
      '<a href="x">',
      '</a>',
      '<font color=red>',
      "<span style='color:blue'>",
      '<br>',
      '<marquee>',
    ];
    let seed = 123456789;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 300; round += 1) {
      let source = '';
      const count = 1 + Math.floor(random() * 12);
      for (let index = 0; index < count; index += 1) {
        source += pieces[Math.floor(random() * pieces.length)];
      }
      const once = sanitiseNoteHtml(source);
      expect(sanitiseNoteHtml(once), `source: ${JSON.stringify(source)}`).toBe(once);
    }
  });
});

describe('sameNoteHtml', () => {
  it('recognises the browser’s serialisation of the same note as no change', () => {
    // The editor holds what the browser wrote; the prop is the sanitiser's
    // canonical form. Rewriting innerHTML for these would move the caret.
    expect(sameNoteHtml('<br/>', '<br>')).toBe(true);
    expect(sameNoteHtml('<span style="color:red">x</span>', '<span style="color: red">x</span>')).toBe(
      true,
    );
    // The browser serialises a non-breaking space as &nbsp;, the stored note
    // may hold the character itself: the two strings differ, the note does not.
    expect(sameNoteHtml('<p>a&nbsp;b</p>', '<p>a\u00a0b</p>')).toBe(true);
    // A numeric reference spells the same space, in either hex case.
    expect(sameNoteHtml('<p>a&#xA0;b</p>', '<p>a\u00a0b</p>')).toBe(true);
    expect(sameNoteHtml('<p>a&#XA0;b</p>', '<p>a&nbsp;b</p>')).toBe(true);
    expect(sameNoteHtml('<p>a&#160;b</p>', '<p>a\u00a0b</p>')).toBe(true);
    // A literal entity *text* is not decoded: &amp;nbsp; is "&nbsp;".
    expect(sameNoteHtml('<p>a&amp;nbsp;b</p>', '<p>a\u00a0b</p>')).toBe(false);
  });

  it('still reports a real change', () => {
    expect(sameNoteHtml('<b>x</b>', '<strong>x</strong>')).toBe(false);
    expect(sameNoteHtml('<p>one</p>', '<p>two</p>')).toBe(false);
    expect(
      sameNoteHtml(
        '<img src="data:image/png;base64,AAAA">',
        '<img src="data:image/png;base64,BBBB">',
      ),
    ).toBe(false);
  });
});

describe('note image types', () => {
  it('offers exactly the types the sanitizer stores', () => {
    for (const type of NOTE_IMAGE_TYPES) expect(isNoteImageType(type)).toBe(true);
    // The picker used to accept image/*: these were visible in the editor and
    // silently dropped by the sanitizer on the next commit.
    expect(isNoteImageType('image/svg+xml')).toBe(false);
    expect(isNoteImageType('image/avif')).toBe(false);
    expect(isNoteImageType('image/png')).toBe(true);
  });
});
