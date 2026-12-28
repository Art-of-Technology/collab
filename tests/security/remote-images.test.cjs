const { assert, test } = require('./helpers.cjs');
const { execFileSync } = require('node:child_process');
const { readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');

// Only our own pictures go through the image service. Pictures from outside are loaded by the browser.
const root = process.env.SECURITY_TEST_ROOT || resolve(__dirname, '../../');

test('the image service accepts no outside address', () => {
  const config = JSON.parse(execFileSync(process.execPath, ['-e',
    "Promise.resolve(require('./next.config.js')).then(c => console.log('CONFIG' + JSON.stringify((c.default || c).images)))"],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('CONFIG')[1]);
  assert.deepEqual(config.remotePatterns, []);
  assert.equal(config.domains, undefined);
});

test('a picture whose address is not in the code is loaded by the browser', () => {
  let checked = 0;
  for (const file of readdirSync(join(root, 'src'), { recursive: true })) {
    if (!/\.tsx$/.test(file)) continue;
    const source = readFileSync(join(root, 'src', file), 'utf8');
    if (!/from ['"]next\/image['"]/.test(source)) continue;
    for (const [element] of source.matchAll(/<Image\b[\s\S]*?\/>/g)) {
      if (!/src=\{(?!`\/)/.test(element)) continue;
      checked += 1;
      assert.match(element, /\bunoptimized\b/, `${file}: ${element.slice(0, 120)}`);
    }
  }
  assert.ok(checked > 10, `only ${checked} pictures found`);
});
