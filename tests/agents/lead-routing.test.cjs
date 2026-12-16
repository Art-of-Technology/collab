const { test } = require('node:test');
const assert = require('node:assert/strict');
const { contract, defaults, cases } = require('./lead-routing.v1.json');

for (const [group, name] of Object.entries({
  race: 'protect eligible turns',
  fallback: 'refuse unsafe fallback',
  recovery: 'bound recovery across restart',
})) {
  test(name, () => {
    assert.equal(contract, 'RouteObservation@1');
    const vectors = cases.filter(c => c.group === group);
    assert.ok(vectors.length);
    for (const { id, input, expected, observations, ledger } of vectors) {
      const result = replay(id, structuredClone({ ...defaults, ...input }));
      assert.deepEqual(result.rows.map(event => {
        const row = {};
        for (const key of Object.keys(expected[0])) row[key] = event[key];
        return row;
      }), expected, id);
      if (ledger) assert.deepEqual(result.ledger, ledger, id);
      assert.deepEqual(result.rows, observations, id);
    }
  });
}

function replay() {
  return { rows: [], ledger: [] };
}
