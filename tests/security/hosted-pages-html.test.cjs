const { assert, test, load } = require('./helpers.cjs');
const { assertHtmlPage, outsideReferences, MAX_PAGE_BYTES } = load('src/lib/hosted-page-html.ts', {}, { TextDecoder });

test('whole UTF-8 documents, including a BOM and mixed case', () => {
  for (const text of ['\ufeff  <!DOCTYPE hTmL>', '<HTML lang="en">']) assertHtmlPage(Buffer.from(text));
});
for (const [text, code, status] of [
  ['', 'empty', 400], ['  ', 'empty', 400], ['<style>', 'not_html', 400], ['<htmlish>', 'not_html', 400],
  [Buffer.from([60,104,116,109,108,62,255]), 'not_html', 400],
  [Buffer.alloc(MAX_PAGE_BYTES + 1), 'too_large', 413],
]) test('rejects ' + code + ' (' + text.length + ' bytes)', () => {
  assert.throws(() => assertHtmlPage(Buffer.from(text)), { code, status });
});
test('names external resources, ignoring anchors and inline images', () => {
  const html = '<link href="https://cdn.example/x.css"><script src=//js.example/a></script><img src="data:image/png,abc"><a href="https://example.test">x</a><style>@import "//x/css";a{background:url(https://x/y)}</style>';
  assert.deepEqual([...outsideReferences(html)].sort(), ['//js.example/a','//x/css','https://cdn.example/x.css','https://x/y']);
});
