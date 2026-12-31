import { playerApi } from './player.mjs';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

const script = await readFile(new URL('../extension/helper.js', import.meta.url), 'utf8');
const meta = 'mainVideoDownloadStateEntity';
const status = 'downloadStatusEntity';
const deleted = 'DOWNLOAD_STATE_USER_DELETED';
const completed = 'DOWNLOAD_STATE_COMPLETE';
const pending = 'DOWNLOAD_STATE_PENDING_DOWNLOAD';
const id = 'abcD1234567';
const key = (video, type) => type + ':' + video;
const getKey = type => key(id, type);
const ro = { mode: 'readonly' },
  rw = { mode: 'readwrite' };

function setup({
  modify = () => {},
  onList = () => {},
  time = '20',
  state = pending,
  media = 1,
  actions = [],
  incomplete = false,
} = {}) {
  const rows = new Map(),
    writes = [],
    jobs = [],
    listeners = [],
    hooks = {};
  const db = {
    observe(fn) {
      listeners.push(fn);
      return () => listeners.splice(listeners.indexOf(fn), 1);
    },
  };
  const s = { key: getKey(status), downloadState: state };
  rows.set(s.key, s);
  rows.set(getKey(meta), {
    key: getKey(meta),
    addedTimestampMillis: time,
    [status]: structuredClone(s),
    extra: 'keep',
  });
  rows.set(getKey('transfer'), {
    key: getKey('transfer'),
    enqueuedTimestampMs: '10',
    cotn: 'test',
    transferState: incomplete ? 'TRANSFER_STATE_TRANSFERRING' : 'TRANSFER_STATE_COMPLETE',
  });
  const read = type => rows.get(getKey(type));
  const values = type =>
    type === 'offlineOrchestrationActionWrapperEntity' ? actions : [read(type)];
  const g = playerApi({
    db,
    read: key => structuredClone(rows.get(key)),
    list(type) {
      onList(type);
      return values(type);
    },
    media: () => ({ [id]: media }),
    write({ data, entityType }) {
      writes.push(entityType);
      rows.set(data.key || data.id, structuredClone(data));
      return data.key || data.id;
    },
  });
  const original = g.write;
  modify(g, db);
  const context = {
    structuredClone,
    queueMicrotask,
    window: {
      _yt_player: g,
      requestIdleCallback: f => jobs.push(f),
      addEventListener: (name, f) => (hooks[name] = f),
    },
    location: { pathname: '/feed/downloads' },
    document: {
      readyState: 'complete',
      addEventListener() {},
    },
  };
  runInNewContext(script, context);
  hooks.load();
  hooks.load();
  const drain = async () => {
    for (const job of jobs.splice(0)) job();
    await new Promise(r => setImmediate(r));
  };

  async function change(value) {
    const b = meta,
      f = getKey(meta),
      h = getKey(status);
    const [k, l] = await g.transact(db, ro, tx =>
      g.promises.all([g.read(tx, f, b), g.read(tx, h, 'downloadStatusEntity')])
    );
    l.downloadState = value;
    k[status] = l;
    return () =>
      g.transact(db, rw, function (transaction) {
        return g.promises.all([
          g.write(transaction, k, b),
          g.write(transaction, l, 'downloadStatusEntity'),
        ]);
      });
  }
  async function refresh(time = '20') {
    const v = { key: getKey(status), downloadState: pending };
    const f = { id: getKey('ytMainChannelEntity') };
    const m = { key: getKey('mainVideoEntity') };
    const k = { key: getKey('videoPlaybackPositionEntity'), lastPlaybackPositionSeconds: '0' };
    const h = { key: getKey(meta), addedTimestampMillis: time, [status]: v };
    return g.transact(db, rw, tx => {
      const channel = g.write(tx, f, 'ytMainChannelEntity');
      const metadata = g.write(tx, h, 'mainVideoDownloadStateEntity');
      const video = g.write(tx, m, 'mainVideoEntity');
      return g.promises.all([
        channel,
        metadata,
        video,
        g.write(tx, k, 'videoPlaybackPositionEntity'),
        g.write(tx, v, 'downloadStatusEntity'),
      ]);
    });
  }
  return { g, db, original, read, writes, rows, drain, change, refresh, listeners, jobs };
}

function checkPair(x, expected) {
  assert.equal(x.read(status).downloadState, expected);
  assert.equal(x.read(meta)[status].downloadState, expected);
}

test('repairs both pending flags and preserves existing dates', async () => {
  const fixed = setup();
  assert.equal(fixed.jobs.length, 1);
  await fixed.drain();
  checkPair(fixed, completed);
  assert.equal(fixed.read(meta).extra, 'keep');
  assert.equal(fixed.read(meta).addedTimestampMillis, '20');
  assert.deepEqual(fixed.writes, [meta, status]);
  await fixed.refresh();
  checkPair(fixed, completed);
});

test('rejects stale writes and permits Undo and a new download', async () => {
  const other = setup({ state: completed });
  const stale = await other.change('DOWNLOAD_STATE_PAUSED');
  await (
    await other.change(deleted)
  )();
  await stale();
  checkPair(other, deleted);
  await other.refresh();
  checkPair(other, deleted);
  await (
    await other.change(completed)
  )();
  checkPair(other, completed);
  await (
    await other.change(deleted)
  )();
  await other.refresh('100');
  checkPair(other, pending);
});

test('rejects a late refresh after deletion and permits an explicit add', async () => {
  const erased = setup();
  const late = await erased.change(completed);
  erased.rows.clear();
  await late();
  assert.equal(erased.rows.size, 0);
  const task = getKey('offlineOrchestrationActionWrapperEntity');
  const queued = type => ({
    actionProto: {
      entityKey: getKey('mainVideoEntity'),
      actionType: 'OFFLINE_ORCHESTRATION_ACTION_TYPE_' + type,
    },
  });
  erased.rows.set(task, queued('REFRESH'));
  await erased.refresh();
  assert.equal(erased.writes.length, 0);
  erased.rows.set(task, queued('ADD'));
  await erased.refresh();
  checkPair(erased, pending);
});

test('preserves the playhead on refresh', async () => {
  const resume = setup({ state: completed });
  const playhead = getKey('videoPlaybackPositionEntity');
  resume.rows.set(playhead, { key: playhead, lastPlaybackPositionSeconds: '133' });
  await resume.refresh();
  assert.equal(resume.rows.get(playhead).lastPlaybackPositionSeconds, '133');
  checkPair(resume, completed);
});

test('skips incomplete media, busy queues and nonpending records', async () => {
  for (const opts of [
    { state: deleted },
    { state: completed },
    { actions: [{}] },
    { incomplete: true },
    { media: 0 },
  ]) {
    const x = setup(opts);
    await x.drain();
    assert.equal(x.writes.length, 0);
  }
});

test('uses queue time when the added date is invalid', async () => {
  const missing = setup({ time: 'bad', state: completed });
  await missing.drain();
  assert.equal(missing.read(meta).addedTimestampMillis, '10');
});

test('a refresh cannot restore a download deleted after a status repair', async () => {
  const x = setup();
  await x.drain();
  checkPair(x, completed);
  await (
    await x.change(deleted)
  )();
  await x.refresh();
  checkPair(x, deleted);
});

test('an ambiguous writer is left untouched', async () => {
  const x = setup({
    modify: g => {
      g.alternative = g.write;
    },
  });
  assert.equal(x.g.write, x.original);
  assert.equal(x.jobs.length, 0);
});

test('an unknown media API leaves status alone but still protects dates and deletions', async () => {
  const x = setup({
    time: '0',
    modify: g => {
      delete g.media;
    },
  });
  await x.drain();
  assert.equal(x.read(meta).addedTimestampMillis, '10');
  checkPair(x, pending);
  await (
    await x.change(deleted)
  )();
  await x.refresh('10');
  checkPair(x, deleted);
});

function queue({ early = false, deferred = false, file = '/s/player/test/offline.js' } = {}) {
  let scans = 0;
  let scan;
  const x = setup({
    modify(g, db) {
      delete g.write;
      delete g.decode;
      scan = runInNewContext(
        'async db => { if (deferred) await Promise.resolve(); return g.list(db, "transfer") }',
        { g, deferred },
        { filename: file }
      );
      if (early) db.observe(() => scan(db));
    },
    onList: () => scans++,
  });
  const register = async () => {
    await x.g.store();
    if (!early) x.db.observe(() => scan(x.db));
  };
  const progress = { videoPlaybackPositionEntity: new Set(['other']) };
  const notify = async (changes = progress) => {
    const [rows] = await Promise.all([...x.listeners].map(listener => listener(changes)));
    return rows;
  };
  return { ...x, register, notify, scans: () => scans, progress };
}

test('reuses idle reads for early and deferred queue listeners', async () => {
  for (const options of [{}, { early: true }, { deferred: true }, { early: true, deferred: true }]) {
    const x = queue(options);
    await x.register();
    for (let i = 0; i < 1000; i++) await x.notify();
    assert.equal(x.scans(), 1);
    await x.notify({ transfer: new Set(['x']), ...x.progress });
    await x.notify({ unknown: new Set(['x']) });
    assert.equal(x.scans(), 3);
  }
});

test('queue changes invalidate snapshots and active transfers always use fresh rows', async () => {
  const x = queue();
  await x.register();
  await x.notify();
  const copy = await x.notify();
  copy[0].cotn = 'mutated';
  assert.equal((await x.notify())[0].cotn, 'test');
  x.read('transfer').transferState = 'TRANSFER_STATE_TRANSFER_IN_QUEUE';
  const update = await x.notify({ transfer: new Set(['x']) });
  assert.equal(update[0].transferState, 'TRANSFER_STATE_TRANSFER_IN_QUEUE');
  await x.notify();
  assert.equal(x.scans(), 3);
});

test('a burst of progress notifications shares the same pending queue read', async () => {
  const x = queue({ early: true });
  await x.register();
  await Promise.all(Array.from({ length: 100 }, () => x.notify()));
  assert.equal(x.scans(), 1);
  await x.notify({ transfer: new Set(['other']) });
  assert.equal(x.scans(), 2);
});

test('leaves other scripts and explicit transfer reads untouched', async () => {
  const x = queue({ file: 'other.js' });
  await x.register();
  await x.notify();
  await x.notify();
  assert.equal(x.scans(), 2);
  const y = queue();
  await y.register();
  await y.notify();
  await y.g.list(y.db, 'transfer');
  await y.g.list(y.db, 'transfer');
  assert.equal(y.scans(), 3);
});

test('progress survives a refresh that no longer writes download status', async () => {
  const x = setup({ state: completed });
  const position = getKey('videoPlaybackPositionEntity');
  x.rows.set(position, { key: position, lastPlaybackPositionSeconds: '42' });
  const channel = { id: getKey('ytMainChannelEntity') };
  const entry = x.read(meta);
  const video = { key: getKey('mainVideoEntity') };
  const zero = { key: position, lastPlaybackPositionSeconds: '0' };
  const { g } = x;
  await g.transact(x.db, rw, function saveVideo(transaction) {
    return g.promises.all([
      g.write(transaction, channel, 'ytMainChannelEntity'),
      g.write(transaction, entry, 'mainVideoDownloadStateEntity'),
      g.write(transaction, video, 'mainVideoEntity'),
      g.write(transaction, zero, 'videoPlaybackPositionEntity'),
    ]);
  });
  assert.equal(x.rows.get(position).lastPlaybackPositionSeconds, '42');
  assert.ok(x.rows.has(video.key));
});

test('missing bulk reads do not disable deletion protection or progress', async () => {
  const x = setup({
    state: completed,
    modify(g) {
      delete g.readMany;
      delete g.list;
    },
  });
  const position = getKey('videoPlaybackPositionEntity');
  x.rows.set(position, { key: position, lastPlaybackPositionSeconds: '42' });
  await x.refresh();
  assert.equal(x.rows.get(position).lastPlaybackPositionSeconds, '42');
  await (
    await x.change(deleted)
  )();
  await x.refresh();
  checkPair(x, deleted);
});

test('an unrelated transaction writing a position can still reset it', async () => {
  const x = setup({ state: completed });
  const position = getKey('videoPlaybackPositionEntity');
  x.rows.set(position, { key: position, lastPlaybackPositionSeconds: '42' });
  const zero = { key: position, lastPlaybackPositionSeconds: '0' };
  await x.g.transact(x.db, rw, tx => x.g.write(tx, zero, 'videoPlaybackPositionEntity'));
  assert.equal(x.rows.get(position).lastPlaybackPositionSeconds, '0');
});

test('the two read wrappers identify a changed transaction implementation', async () => {
  const x = setup({
    modify(g) {
      const original = g.transact;
      g.transact = (...args) => original(...args);
    },
  });
  await x.drain();
  checkPair(x, completed);
  await (
    await x.change(deleted)
  )();
  await x.refresh();
  checkPair(x, deleted);
});
