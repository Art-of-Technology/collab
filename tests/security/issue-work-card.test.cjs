const { assert, test, load } = require('./helpers.cjs');

// The card is read from the description as people see it, so the real renderer is used.
const { commentHtml } = load('src/lib/comment-html.ts', { 'isomorphic-dompurify': { default: require('isomorphic-dompurify') }, marked: require('marked') });
const { WORK_CARD_FIELDS, readWorkCard } = load('src/lib/issue-work-card.ts', { '@/lib/comment-html': { commentHtml } });

const trusted = { issueKey: 'CLB-1', revision: 'r7', repositoryId: 'repo-A' };
// The module runs in its own context, so its results are copied before they are compared.
const read = (description, by = trusted) => JSON.parse(JSON.stringify(readWorkCard(description, by)));

const lines = {
  context: '- Context: issues. May change: `src/lib/issue-work-card.ts` (new), `tests/security/issue-work-card.test.cjs` (new). Nothing else.',
  wave: '- Wave: 1 of CLB-981',
  needs: '- Needs: CLB-12 merged, because it adds the renderer',
  consumes: '- Consumes: `Plan@1` from `docs/plan-to-issues.md`, "The Work card"',
  produces: '- Produces: `Card@1`: the `WorkCardV1` type',
  shares: '- Shares a file with: none',
  tests: '- Tests, written first:\n  - `tests/security/issue-work-card.test.cjs` › "exports Card v1" (criterion 1)\n  - `tests/security/issue-work-card.test.cjs` › "prose is no heading" (criterion 2)',
  security: '- Security review: yes, because the text is untrusted',
  person: '- Person-only: no',
  size: '- Size: 2',
};
const card = (replace = {}) => '## Work card\n' + Object.keys(lines).map(key => key in replace ? replace[key] : lines[key])
  .filter(line => line !== null).join('\n') + '\n\n## What\n\nA reader.\n';
const expected = {
  version: 1, issueKey: 'CLB-1', revision: 'r7', repositoryId: 'repo-A',
  context: 'issues', mode: 'write', paths: ['src/lib/issue-work-card.ts', 'tests/security/issue-work-card.test.cjs'],
  needs: ['CLB-12'], consumes: ['Plan@1'], produces: ['Card@1'],
  tests: [
    { file: 'tests/security/issue-work-card.test.cjs', name: 'exports Card v1' },
    { file: 'tests/security/issue-work-card.test.cjs', name: 'prose is no heading' },
  ],
  size: 2,
};

test('exports Card v1', () => {
  assert.deepEqual([...WORK_CARD_FIELDS], ['context', 'needs', 'tests', 'size']);
  assert.deepEqual(read(card()), { ok: true, card: expected });

  // Lines that claim another identity change nothing: issue, revision and repository come from the caller.
  const claims = card({ size: '- Size: 2\n- Issue: CLB-2\n- Revision: r9\n- Repository: repo-B\n- Repository ID: repo-B\n- Version: 2' });
  assert.deepEqual(read(claims), { ok: true, card: expected });
  assert.deepEqual(read(claims, { issueKey: 'CLB-3', revision: 'r8', repositoryId: 'repo-C' }).card,
    { ...expected, issueKey: 'CLB-3', revision: 'r8', repositoryId: 'repo-C' });

  // "May change" that says nothing in the repository is a card that writes nothing.
  const noWrite = read(card({ context: '- Context: trials. May change: nothing in the repository', needs: '- Needs: nothing', consumes: '- Consumes: nothing', produces: '- Produces: nothing' }));
  assert.deepEqual(noWrite, { ok: true, card: { ...expected, context: 'trials', mode: 'no-write', paths: [], needs: [], consumes: [], produces: [] } });

  // The same card typed in the web editor reads the same.
  const html = '<h2>Work card</h2><ul><li><p>Context: issues. May change: <code>src/lib/issue-work-card.ts</code>, <code>tests/security/issue-work-card.test.cjs</code></p></li>'
    + '<li><p>Needs: CLB-12 merged</p></li><li><p>Consumes: Plan@1</p></li><li><p>Produces: Card@1</p></li>'
    + '<li><p>Tests, written first:</p><ul><li><p>tests/security/issue-work-card.test.cjs › “exports Card v1” (criterion 1)</p></li>'
    + '<li><p>tests/security/issue-work-card.test.cjs › "prose is no heading" (criterion 2)</p></li></ul></li>'
    + '<li><p>Size: 2 points</p></li></ul><h2>What</h2><p>A reader.</p>';
  assert.deepEqual(read(html), { ok: true, card: expected });

  // Every supported issue key in "Needs" is read, the PREFIX-TYPE+NUMBER form too, in a mixed list.
  assert.deepEqual(read(card({ needs: '- Needs: CLB-12 merged, DNN1-T2 merged, because both add the renderer' })).card.needs, ['CLB-12', 'DNN1-T2']);
});

test('prose is no heading', () => {
  const prose = [
    'They carry no Work card; 28 of 172 carried a `## Work card`.',
    'A seat starts only when its issue has a ## Work card section.',
    '**Work card**',
    '```\n## Work card\n' + Object.values(lines).join('\n') + '\n```',
    '<p>## Work card</p>',
    '## Work card notes\n\n' + Object.values(lines).join('\n'),
  ];
  for (const text of prose) {
    assert.deepEqual(read(`## Background\n\n${text}\n\n## Scope\n\nThe tasks.\n`), { ok: false, reason: 'no-card', missing: [] }, text);
  }
  assert.deepEqual(read(''), { ok: false, reason: 'no-card', missing: [] });
  // A real heading line in the same description is read; a hidden one is not.
  assert.deepEqual(read(`## Background\n\n${prose[0]}\n\n${card()}`), { ok: true, card: expected });
  assert.deepEqual(read(card().replace('## Work card\n', '### work card:\n')), { ok: true, card: expected });
  assert.deepEqual(read('<div hidden><h2>Work card</h2></div><p>Nothing here.</p>'), { ok: false, reason: 'no-card', missing: [] });
});

test('lists missing context, needs, tests and size', () => {
  const variants = {
    context: { absent: null, empty: '- Context:', placeholder: '- Context: <name>. May change: <paths>' },
    needs: { absent: null, empty: '- Needs:', placeholder: '- Needs: <KEY> merged, because <what it uses from it>' },
    tests: { absent: null, empty: '- Tests, written first:', placeholder: '- Tests, written first:\n  - <test file> › "<test name>" (criterion <n>)' },
    size: { absent: null, empty: '- Size:', placeholder: '- Size: <points>' },
  };
  for (const field of Object.keys(variants)) {
    for (const [kind, line] of Object.entries(variants[field])) {
      assert.deepEqual(read(card({ [field]: line })), { ok: false, reason: 'incomplete', missing: [field] }, `${field} ${kind}`);
    }
  }
  for (const kind of ['absent', 'empty', 'placeholder']) {
    const all = Object.fromEntries(Object.keys(variants).map(field => [field, variants[field][kind]]));
    assert.deepEqual(read(card(all)), { ok: false, reason: 'incomplete', missing: ['context', 'needs', 'tests', 'size'] }, kind);
  }
  // The template in docs/plan-to-issues.md, outside its code fence, is a card with nothing filled.
  const template = '## Work card\n- Context: <name>. May change: <paths>\n- Wave: <n> of <epic key>\n- Needs: <KEY> merged, because <what it uses from it> | nothing\n'
    + '- Consumes: <contract, as file and heading> | nothing\n- Produces: <names and types later issues use> | nothing\n'
    + '- Shares a file with: none | <KEY>: <file>, order: <KEY> first\n- Tests, written first:\n  - <test file> › "<test name>" (criterion <n>)\n'
    + '- Security review: no | yes, because <reason>\n- Person-only: no | <what>, by <who>, reply `<word>`\n- Size: <points>\n';
  assert.deepEqual(read(template), { ok: false, reason: 'incomplete', missing: ['context', 'needs', 'tests', 'size'] });
  assert.deepEqual(read('## Work card\n\n## What\n\nA reader.\n'), { ok: false, reason: 'incomplete', missing: ['context', 'needs', 'tests', 'size'] });
  // "Needs: nothing" is filled, and so are the optional lines when they are left out.
  assert.deepEqual(read(card({ needs: '- Needs: nothing', consumes: null, produces: null, wave: null })).card,
    { ...expected, needs: [], consumes: [], produces: [] });
});

test('returns only field names on invalid input', () => {
  const names = new Set(WORK_CARD_FIELDS);
  const reasons = new Set(['no-card', 'unreadable', 'incomplete']);
  const onlyNames = (result, label) => {
    assert.deepEqual(Object.keys(result).sort(), ['missing', 'ok', 'reason'], label);
    assert.equal(result.ok, false, label);
    assert.ok(reasons.has(result.reason), label);
    for (const name of result.missing) assert.ok(names.has(name), `${label}: ${name}`);
    const serialized = JSON.stringify(result);
    for (const text of ['PRIVATE', 'ctx-zeta', 'zeta.ts', 'ZETA-9', 'Zeta@1', 'zeta name']) assert.ok(!serialized.includes(text), `${label}: ${text}`);
  };
  const tricky = { toString: () => card() };
  for (const value of [undefined, null, 42, true, {}, [card()], tricky]) {
    let result;
    assert.doesNotThrow(() => { result = read(value); });
    assert.deepEqual(result, { ok: false, reason: 'unreadable', missing: [] }, String(typeof value));
  }
  const private_ = {
    context: '- Context: ctx-zeta. May change: `src/zeta.ts`',
    needs: '- Needs: ZETA-9',
    consumes: '- Consumes: Zeta@1',
    produces: '- Produces: Zeta@1',
    tests: '- Tests, written first:\n  - `tests/zeta.test.cjs` › "zeta name" (criterion 1)',
  };
  const long = card(private_) + '\n' + 'PRIVATE-MARKER '.repeat(7000);
  onlyNames(read(long), 'over-long');
  assert.deepEqual(read(long).reason, 'unreadable');

  const size = read(card({ ...private_, size: '- Size: PRIVATE-MARKER' }));
  onlyNames(size, 'size');
  assert.deepEqual(size.missing, ['size']);

  const unknown = read(card({ ...private_, size: '- PRIVATE-LABEL: PRIVATE-VALUE\n- Size: PRIVATE-MARKER' }));
  onlyNames(unknown, 'unknown line');
  assert.deepEqual(unknown.missing, ['size']);

  const several = read(card({ ...private_, context: '- Context: PRIVATE-MARKER zeta', needs: '- Needs: PRIVATE-MARKER', tests: '- Tests, written first:\n  - PRIVATE-MARKER', size: '- Size: PRIVATE-MARKER' }));
  onlyNames(several, 'every field');
  assert.deepEqual(several.missing, ['context', 'needs', 'tests', 'size']);

  // An unknown line in a filled card is left out of the card.
  const filled = read(card({ shares: '- PRIVATE-LABEL: PRIVATE-VALUE' }));
  assert.deepEqual(filled, { ok: true, card: expected });
  assert.ok(!JSON.stringify(filled).includes('PRIVATE'));

  // A label that names a property every object has is still an unknown line.
  for (const label of ['Constructor', 'toString', 'Has own property', '__proto__']) {
    assert.deepEqual(read(card({ shares: `- ${label}: PRIVATE-VALUE` })), { ok: true, card: expected }, label);
  }

  // Every declared path is read and checked, in code or not.
  assert.deepEqual(read(card({ context: '- Context: issues. May change: `src/a.ts` (new), src/b.ts, src/agent-{seats,tokens}.ts (the reader). Nothing else.' })).card.paths,
    ['src/a.ts', 'src/b.ts', 'src/agent-{seats,tokens}.ts']);
  // A root file without an extension is a path, beside other paths too.
  assert.deepEqual(read(card({ context: '- Context: deploy. May change: `src/a.ts`, Dockerfile (the build), `Makefile`. Nothing else.' })).card.paths,
    ['src/a.ts', 'Dockerfile', 'Makefile']);

  // A declared path or dependency that cannot be read spoils its field; it is never left out quietly.
  for (const path of ['`src/a.ts`, `src/PRIVATE$.ts`', 'src/a.ts, PRIVATE#MARKER', '`src/a.ts`, `src/PRIVATE.ts;rm`']) {
    const malformed = read(card({ context: `- Context: issues. May change: ${path}` }));
    onlyNames(malformed, path);
    assert.deepEqual(malformed.missing, ['context'], path);
  }
  // "Nothing" beside a declared path contradicts itself: the path is never dropped for a no-write card.
  for (const change of ['nothing, `src/PRIVATE.ts`', 'nothing in the repository, src/PRIVATE.ts', 'Nothing else, Dockerfile']) {
    const contradiction = read(card({ context: `- Context: issues. May change: ${change}` }));
    onlyNames(contradiction, change);
    assert.deepEqual(contradiction.missing, ['context'], change);
  }
  // Every interface written like one is read; one that is not a supported Name@N spoils the card.
  assert.deepEqual(read(card({ produces: '- Produces: Card@1 and Plan@2.' })).card.produces, ['Card@1', 'Plan@2']);
  // A module path is no interface.
  assert.deepEqual(read(card({ consumes: '- Consumes: Plan@1 through `@/lib/comment-html` and `@types/node`' })).card.consumes, ['Plan@1']);
  for (const line of ['- Consumes: Zeta@1, PRIVATE@1234567', '- Produces: Zeta@1, PRIVATE@1.2', '- Produces: PRIVATE@v2',
    '- Consumes: x.PRIVATE@1', '- Produces: Zeta@1 or PRIVATE_MARKER@1',
    // An incomplete interface, with no version or no name, beside a valid one.
    '- Produces: Zeta@1, PRIVATE@', '- Consumes: Zeta@1 and `PRIVATE@`.', '- Produces: Zeta@1, PRIVATE@ 1', '- Consumes: Zeta@1, PRIVATE @1',
    '- Produces: Zeta@1, @1']) {
    const malformed = read(card({ ...private_, [line.startsWith('- Consumes') ? 'consumes' : 'produces']: line }));
    onlyNames(malformed, line);
    assert.deepEqual(malformed, { ok: false, reason: 'unreadable', missing: [] }, line);
  }
  for (const needs of ['- Needs: ZETA-9 merged, PRIVATE-12345678 merged', '- Needs: ZETA-9, Private-9 merged', '- Needs: ZETA-9, PRIVATE-ABCDE9']) {
    const malformed = read(card({ ...private_, needs }));
    onlyNames(malformed, needs);
    assert.deepEqual(malformed.missing, ['needs'], needs);
  }

  // A path that leaves the repository, a second context line or a second card is not read as a card.
  for (const path of ['`../PRIVATE.ts`', '`/etc/PRIVATE`', '`src/../../PRIVATE.ts`', '`https://example.test/PRIVATE.ts`', '`src\\PRIVATE.ts`',
    '`src/a.ts`, ../PRIVATE.ts', '`src/a.ts`, src/..', 'src/a.ts, `src/...`']) {
    const escape = read(card({ context: `- Context: issues. May change: ${path}` }));
    onlyNames(escape, path);
    assert.deepEqual(escape.missing, ['context'], path);
  }
  for (const file of ['`tests/..`', '`tests/...`', '`../PRIVATE.test.cjs`', '`/tmp/PRIVATE.test.cjs`']) {
    const escape = read(card({ tests: `- Tests, written first:\n  - ${file} › "PRIVATE name"` }));
    onlyNames(escape, file);
    assert.deepEqual(escape.missing, ['tests'], file);
  }
  const twice = read(card({ wave: '- Context: PRIVATE-MARKER. May change: `src/PRIVATE.ts`' }));
  onlyNames(twice, 'two context lines');
  assert.deepEqual(twice.missing, ['context']);
  const twoCards = read(card() + '\n' + card({ context: '- Context: PRIVATE-MARKER. May change: `src/PRIVATE.ts`' }));
  onlyNames(twoCards, 'two cards');
  assert.equal(twoCards.reason, 'unreadable');
});
