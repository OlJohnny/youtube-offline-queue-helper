import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../extension/helper.js', import.meta.url), 'utf8');

function setup(count) {
  const keys = Array.from({ length: count }, (_, n) =>
    (n % 3 ? 'saved' : 'orphan') + '|1|0|' + String(n).padStart(10, '0')
  ).sort();
  const deleted = [];
  let pages = 0, cursors = 0, load;
  const media = {
    name: 'media',
    transaction: { mode: 'readwrite' },
    getAllKeys(range, size) {
      pages++;
      const start = range ? keys.indexOf(range.lower) + 1 : 0;
      return keys.slice(start, start + size);
    },
    openKeyCursor() {
      cursors++;
      return null;
    },
  };
  const store = { native: media };
  const tx = { objectStore: () => ({ delete: key => deleted.push(key) }) };
  const index = { saved: true };
  const unwrap = request => Promise.resolve(request && { cursor: request, request });
  const g = {
    format: /^(\w+)\|/,
    iterate(table, options, visit) {
      const request = table.native.openKeyCursor
        ? table.native.openKeyCursor(options.query)
        : table.native.openCursor(options.query);
      return unwrap(request).then(async row => {
        while (row) row = await visit(row);
      });
    },
    advance(row) {
      row.cursor.continue();
      return unwrap(row.request);
    },
  };
  const cleanup = row => {
    const match = row.cursor.key.match(g.format);
    (match && index[match[1]]) || tx.objectStore('media').delete(row.cursor.key);
    return g.advance(row);
  };
  const doc = new EventTarget();
  doc.readyState = 'complete';
  doc.getElementById = () => null;
  let fixes;
  doc.addEventListener('oqh-status', event => { fixes = JSON.parse(event.detail); });
  runInNewContext(script, {
    CustomEvent,
    IDBKeyRange: { lowerBound: (lower, open) => {
      assert.equal(open, true);
      return { lower };
    } },
    window: { _yt_player: g, addEventListener(name, fn) { if (name === 'load') load = fn; } },
    document: doc,
  });
  load();
  return {
    media, keys, deleted,
    status() {
      doc.dispatchEvent(new Event('oqh-query'));
      return fixes;
    },
    g,
    run: (options = {}, visit = cleanup) => g.iterate(store, options, visit),
    counts: () => ({ pages, cursors }),
  };
}

test('cleanup reports its own status independently of queue scans', async () => {
  const x = setup(4);
  assert.equal(x.status().cleanup, 'Idle');
  await x.run({ query: 'subset' });
  assert.equal(x.status().cleanup, 'Idle');
  await x.run();
  assert.equal(x.status().cleanup, 'Active');
  assert.equal(x.status().cpu, 'Blocked');
  delete x.g.advance;
  assert.equal(x.status().cleanup, 'Blocked');
});

test('orphan cleanup checks every key once, including exact page boundaries', async () => {
  for (const count of [0, 1, 1024, 4200]) {
    const x = setup(count);
    await x.run();
    assert.deepEqual(x.counts(), { pages: Math.floor(count / 1024) + 1, cursors: 0 });
    assert.deepEqual(x.deleted, x.keys.filter(key => key.startsWith('orphan|')));
  }
});

test('other cursors and unsupported stores keep the native implementation', async () => {
  const x = setup(4);
  await x.run({ query: 'subset' });
  await x.run({}, row => row.cursor.key);
  x.media.transaction.mode = 'readonly';
  await x.run();
  x.media.transaction.mode = 'readwrite';
  delete x.media.getAllKeys;
  await x.run();
  assert.deepEqual(x.counts(), { pages: 0, cursors: 4 });
});
