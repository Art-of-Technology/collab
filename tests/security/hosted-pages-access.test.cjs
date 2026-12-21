const { assert, test, load } = require('./helpers.cjs');
const { mayReadPage, mayManagePage, mayReplacePage } = load('src/lib/hosted-page-access.ts');
for (const visibility of ['PRIVATE', 'PEOPLE', 'WORKSPACE']) test(visibility + ' access matrix', () => {
  const page = { visibility, ownerId: 'owner', createdById: 'seat', sharedUserIds: ['named'] };
  for (const id of ['owner','seat','named','other']) {
    const author = ['owner','seat'].includes(id);
    assert.equal(mayReadPage(id, false, page), false);
    assert.equal(mayReadPage(id, true, page), author || visibility === 'WORKSPACE' || (visibility === 'PEOPLE' && id === 'named'));
    assert.equal(mayManagePage(id, false, page), id === 'owner');
    assert.equal(mayManagePage(id, true, page), true);
    assert.equal(mayReplacePage(id, page), author);
  }
});
