const { assert, test, load } = require('../security/helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');

// The Agents pages as the docs site serves them (CLB-1619): setup's default is six seats since CLB-1618.
const root = path.resolve(__dirname, '../..');
const docs = load('src/lib/docs.ts', { 'node:fs': fs, 'node:path': path, marked: require('marked'), entities: require('entities') }, { process: { cwd: () => root } });
const pages = ['switch-to-seats', 'create-a-seat', 'seats', 'bring-your-own-runner', 'admit-a-runner', 'lead-seat'];
const page = slug => {
  const found = docs.docPage(`agents/${slug}`);
  assert.ok(found, `agents/${slug} is served`);
  return found;
};
// A paragraph or list item of the page, as a reader sees it together: a link reads as its text.
const blocks = slug => page(slug).markdown.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.) )/)
  .map(block => block.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' '));

test('no Agents page says setup gives four seats', () => {
  for (const slug of pages) {
    for (const block of blocks(slug)) {
      assert.doesNotMatch(block, /four seats|four roles only/i, `agents/${slug}: ${block}`);
      assert.doesNotMatch(block, /lead seat, and a seat you run by hand with its own token, are made in the web app/i, `agents/${slug}: ${block}`);
    }
  }
  for (const slug of ['switch-to-seats', 'bring-your-own-runner', 'seats']) {
    assert.ok(blocks(slug).some(block => /six seats/i.test(block) && /developer/.test(block) && /reviewer/.test(block) && /release/.test(block)
      && /security/.test(block) && /lead/.test(block) && /planner/.test(block)), `agents/${slug} names the six seats`);
    assert.ok(blocks(slug).some(block => /planner/i.test(block) && /one seat (?:shared by|for) the (?:whole )?workspace/i.test(block) && /made once/i.test(block)
      && /own planner keeps it/i.test(block)), `agents/${slug} says the planner is shared, made once, and a project's own planner stays`);
  }
});

test('the pages say how an existing project gets its lead and the planner', () => {
  for (const slug of ['switch-to-seats', 'create-a-seat']) {
    assert.ok(blocks(slug).some(block => /collab seat setup PREFIX --yes/.test(block) && /again/i.test(block) && /lead/.test(block)
      && /planner/.test(block) && /nothing else/i.test(block)), `agents/${slug} says running setup again adds the lead and the planner`);
  }
  for (const slug of ['lead-seat', 'seats']) {
    assert.ok(blocks(slug).some(block => /collab seat setup/.test(block) && /own lead/i.test(block) && /workspace Lead no longer leads it/i.test(block)),
      `agents/${slug} says a project set up this way is led by its own lead`);
  }
});
