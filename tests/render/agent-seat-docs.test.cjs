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

test('the runner prompt accepts a planner skipped for want of permission', () => {
  const prompt = page('bring-your-own-runner').markdown.split('```text')[1].split('```')[0];
  const check = prompt.split(/\n7\. /)[1].split(/\n8\. /)[0].replace(/\s+/g, ' ');
  assert.doesNotMatch(check, /all six seats must now exist/i);
  assert.match(check, /five project seats \(developer, reviewer, release, security and lead\) must now exist/);
  assert.match(check, /planner must exist too, unless the preview says it was not created because I may not manage the workspace's permissions/);
});

test('running setup again adds every default seat a project lacks, not only the lead and the planner', () => {
  for (const slug of ['switch-to-seats', 'create-a-seat', 'seats']) {
    const rerun = blocks(slug).find(block => /collab seat setup PREFIX --yes/.test(block) && /again/i.test(block));
    assert.ok(rerun, `agents/${slug} has the rerun paragraph`);
    assert.match(rerun, /set up when setup gave a developer, reviewer, release and security seat/, `agents/${slug}: ${rerun}`);
    assert.match(rerun, /A project that lacks another of the six seats gets that one too/, `agents/${slug}: ${rerun}`);
    assert.match(rerun, /planner is skipped\b.* when you may not manage the workspace's permissions/, `agents/${slug}: ${rerun}`);
  }
});
