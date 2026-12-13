const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { marked } = require('marked');
const { assert, test } = require('../security/helpers.cjs');

const releases = 'https://github.com/Art-of-Technology/collab/releases';

function documentTokens(file) {
  const blocks = marked.lexer(readFileSync(resolve(__dirname, '../..', file), 'utf8'));
  const tokens = [];
  marked.walkTokens(blocks, token => tokens.push(token));
  return tokens;
}

test('the seats guide follows one epic from Lead request to release URL reply', () => {
  const guide = documentTokens('content/docs/agents/seats.md');
  const command = guide.findIndex(token => token.type === 'code' && token.text.includes('--role changelog'));
  assert.ok(command > 0, 'missing changelog request example');
  assert.equal(guide[command].text, 'collab seat request --from-issue <epic-key> --role changelog --title "Draft changelog for <epic-key>" --body-file request.md');

  const lead = guide.slice(0, command).findLast(token => token.type === 'paragraph');
  assert.match(lead.text, /Lead.*clos.*fully live.*customer-visible.*one related changelog request/is);
  assert.match(lead.text, /request\.md.*Task template.*shipped changes.*evidence/is);

  const end = guide.findIndex((token, i) => i > command && token.type === 'heading');
  const handoff = guide.slice(command + 1, end);
  const steps = handoff.filter(token => token.type === 'paragraph').map(token => token.text).join(' ');
  assert.match(steps, /Changelog Manager.*customer-facing draft.*comment.*done.*link/is);
  assert.match(steps, /person.*review.*edit.*publish.*main.*next app minor tag.*repl.*GitHub release URL.*completed request/is);
  assert.match(steps, /cli-v/);
  assert.ok(handoff.some(token => token.type === 'link' && token.href === releases + '/tag/v1.9.0'));
});

test('the archive points to GitHub Releases above 0.2.8', () => {
  const archive = documentTokens('CHANGELOG.md');
  const history = archive.findIndex(token => token.type === 'heading' && token.text.startsWith('[0.2.8]'));
  assert.ok(history > 0, 'missing 0.2.8 heading');
  const links = archive.filter(token => token.type === 'link' && token.href === releases);
  assert.equal(links.length, 1);
  assert.ok(archive.indexOf(links[0]) < history);
});
