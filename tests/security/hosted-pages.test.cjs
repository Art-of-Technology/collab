const { test, assert } = require('./helpers.cjs');
const { fixture } = require('./hosted-pages-fixture.cjs');

test('private default, membership revocation, dormant shares and trash', async () => {
  const { lib, members, input } = fixture();
  const { page } = await lib.publishPage('seat', input);
  assert.equal(page.visibility, 'private');
  assert.ok(!('storageUrl' in page));
  await assert.rejects(lib.readPage('reader', page.id), { status: 404 });
  await lib.updatePage('owner', page.id, { visibility: 'people', shareWith: ['reader'] });
  await lib.readPage('reader', page.id);
  members.delete('reader');
  await assert.rejects(lib.readPage('reader', page.id), { status: 404 });
  members.add('reader');
  const hidden = await lib.updatePage('owner', page.id, { visibility: 'private' });
  assert.deepEqual([...hidden.sharedWith], ['reader']);
  await assert.rejects(lib.readPage('reader', page.id), { status: 404 });
  await lib.trashPage('owner', page.id);
  await assert.rejects(lib.readPage('owner', page.id), { status: 404 });
});
for (const [field, value, code] of [['shareWith',['outsider'],'not_a_member'],['title','x'.repeat(201),'invalid_title'],['visibility','public','invalid_visibility']]) {
  test('rejects ' + code, async () => {
    const { lib, input, objects } = fixture();
    await assert.rejects(lib.publishPage('seat', { ...input, [field]: value }), { status: 400, code });
    assert.equal(objects.size, 0);
  });
}
test('failed database write removes bytes and unconfigured storage returns 503', async () => {
  const { lib, input, prisma, objects, storage } = fixture();
  prisma.hostedPage.create = async () => { assert.equal(objects.size, 1); throw new Error('failed'); };
  await assert.rejects(lib.publishPage('seat', input), /failed/);
  assert.equal(objects.size, 0);
  storage.fileStorageConfigured = () => false;
  await assert.rejects(lib.publishPage('seat', input), { status: 503 });
});
test('replacement changes version, removes old bytes and hides storage', async () => {
  const { lib, input, objects } = fixture();
  const { page } = await lib.publishPage('seat', input);
  const next = await lib.replacePageContent('seat', page.id, Buffer.from('<html>v2'));
  assert.equal(next.page.version, 2);
  assert.ok(!('storageUrl' in next.page));
  assert.deepEqual([...objects.keys()], ['pages/1']);
});

test('a concurrent replacement returns a conflict and discards only the losing upload', async () => {
  const { lib, input, prisma, objects } = fixture();
  const { page } = await lib.publishPage('seat', input);
  prisma.hostedPage.update = async () => { throw Object.assign(new Error('stale'), { code: 'P2025' }); };
  await assert.rejects(lib.replacePageContent('seat', page.id, input.bytes), { status: 409, code: 'version_conflict' });
  assert.deepEqual([...objects.keys()], ['pages/0']);
});
