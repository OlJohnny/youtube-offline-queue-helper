import { playerApi } from './player.mjs';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

const helper = await readFile(new URL('../extension/helper.js', import.meta.url), 'utf8');

const id = 'abcdefghijk';
const watch = 'https://www.youtube.com/watch?v=' + id;
const downloads = 'https://www.youtube.com/feed/downloads';

function setup(url = downloads) {
  let now = 1000000,
    next = 0,
    listener;
  const timers = new Map(),
    calls = [],
    cards = [];
  const hooks = {},
    events = {},
    loads = [],
    watchers = new Set();
  const fire = async name => {
    hooks[name]?.({ target: video, type: name });
    await new Promise(resolve => setImmediate(resolve));
  };
  const idKey = (entityId, entityType) => entityType + ':' + entityId;
  const response = { videoDetails: { videoId: id }, playabilityStatus: { status: 'OK' } };
  const video = {
    paused: false,
    addEventListener: (k, cb) => (events[k] = cb),
    removeEventListener: k => delete events[k],
    currentTime: 123.45,
  };
  const player = {
    getPlayerResponse: () => player.raw || response,
    getPlaybackRate: () => 1,
    loadVideoByPlayerVars: args => {
      loads.push(args);
      player.raw = args.raw_player_response;
    },
    addEventListener: (k, cb) => (events[k] = cb),
    removeEventListener: k => delete events[k],
    getVideoData: () => ({ video_id: id }),
    async updateDownloadState() {},
    querySelector: () => video,
    classList: { contains: () => false },
    queueOfflineAction(...args) {
      calls.push(args);
      delete state.transfer;
    },
  };
  const doc = {
    readyState: 'complete',
    dispatchEvent: event => hooks[event.type]?.(event),
    addEventListener(type, cb) {
      if (type === 'click') listener = cb;
      else hooks[type] = cb;
    },
    getElementById: () => player,
    querySelectorAll: () => cards,
  };
  const state = {
    transfer: { cotn: 'local', transferState: 'TRANSFER_STATE_COMPLETE' },
    downloadStatusEntity: { downloadState: 'DOWNLOAD_STATE_USER_DELETED' },
    offlineVideoPolicy: { action: 'OFFLINE_VIDEO_POLICY_ACTION_OK', expirationTimestamp: '2000' },
    playbackData: { playerResponseJson: JSON.stringify(response) },
    db: {
      observe: cb => {
        watchers.add(cb);
        return () => watchers.delete(cb);
      },
    },
    actions: [],
    reads: 0,
  };
  const makeApi = () =>
    playerApi({
      db: state.db,
      read(key) {
        state.reads++;
        const [type, video] = key.split(':');
        return video === id ? state[type] : undefined;
      },
      list: () => state.actions,
      media: () => ({ [id]: state.missing ? 0 : 1 }),
    });
  const g = makeApi();
  const loc = new URL(url);
  const schedule = (fn, delay) => {
    timers.set(++next, { fn, at: now + delay });
    return next;
  };
  const w = { _yt_player: g, addEventListener: (k, cb) => (hooks[k] = cb) };
  runInNewContext(helper, {
    structuredClone,
    window: w,
    document: doc,
    CustomEvent,
    URL,
    atob,
    queueMicrotask,
    location: loc,
    navigator: { onLine: true },
    Date: { now: () => now },
    setTimeout: schedule,
    clearTimeout: key => timers.delete(key),
  });
  async function advance(ms) {
    const end = now + ms;
    while (timers.size) {
      const [key, t] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (t.at > end) break;
      now = t.at;
      timers.delete(key);
      await t.fn();
    }
    now = end;
  }
  function click(trusted = true, videoId = id, overrides = {}) {
    listener({
      isTrusted: trusted,
      composedPath: () => [
        {
          tagName: 'YTD-MENU-SERVICE-ITEM-DOWNLOAD-RENDERER',
          primaryAction: 'ACTION_REMOVE',
          data: { serviceEndpoint: { offlineVideoEndpoint: { videoId } } },
          ...overrides,
        },
      ],
    });
  }
  return {
    g,
    w,
    makeApi,
    advance,
    click,
    calls,
    cards,
    doc,
    loc,
    state,
    player,
    video,
    timers,
    fire,
    loads,
    events,
    watchers,
    response,
    notify: (type, videoId = id) => {
      for (const cb of [...watchers]) cb({ [type]: new Set([idKey(videoId, type)]) });
    },
  };
}

const card = { href: watch + '&list=PPSV', getClientRects: () => [1] };
const action = { key: { entityId: 'child' }, actionProto: { entityKey: { entityId: id } } };
function ready() {
  const x = setup(watch + '&list=somePlaylist');
  x.state.downloadStatusEntity.downloadState = 'DOWNLOAD_STATE_PENDING_DOWNLOAD';
  return x;
}

test('waits for Undo after the most recent removal', async () => {
  const good = setup();
  good.click();
  await good.advance(19000);
  assert.equal(good.calls.length, 0);
  good.click();
  await good.advance(19000);
  assert.equal(good.calls.length, 0);
  await good.advance(1000);
  assert.deepEqual(good.calls[0].slice(0, 3), [
    id,
    'mainVideoEntity',
    'OFFLINE_ORCHESTRATION_ACTION_TYPE_DELETE',
  ]);
  await good.advance(20000);
  assert.equal(good.calls.length, 1);
  assert.equal(good.timers.size, 0);
});

test('submits at most one cleanup request', async () => {
  const stalled = setup();
  stalled.state.actions.push({
    key: { entityId: 'unrelated' },
    actionProto: { entityKey: { entityId: 'other' } },
  });
  stalled.player.queueOfflineAction = (...args) => stalled.calls.push(args);
  stalled.click();
  await stalled.advance(3600000);
  assert.equal(stalled.calls.length, 1);
  assert.equal(stalled.timers.size, 0);
});

test('skips unconfirmed removals, stale stores and duplicate actions', async () => {
  for (const mutate of [
    x => delete x.state.downloadStatusEntity,
    x => (x.state.downloadStatusEntity.downloadState = 'DOWNLOAD_STATE_COMPLETE'),
    x => delete x.state.transfer,
    x => (x.state.transfer.transferState = 'TRANSFER_STATE_PAUSED'),
    x => {
      x.state.db = {};
      x.w._yt_player = x.makeApi();
    },
    x => x.state.actions.push(action),
    x =>
      x.state.actions.push({
        ...action,
        actionProto: { entityKey: { entityId: '!*$_ALL_ENTITIES_!*$' } },
      }),
    x =>
      x.state.actions.push({
        ...action,
        rootActionId: id,
        actionProto: { entityKey: { entityId: 'other' } },
      }),
    x => x.state.actions.push({}),
    x => x.cards.push(card),
    x => (x.doc.hidden = true),
    x => delete x.g.read,
    x => (x.loc.href = watch),
  ]) {
    const x = setup();
    x.click();
    mutate(x);
    await x.advance(60000);
    assert.equal(x.calls.length, 0, mutate.toString());
  }
});

test('ignores untrusted events and unrelated menu actions', async () => {
  const ignore = setup();
  ignore.click(false);
  ignore.click(true, 'bad');
  ignore.click(true, id, { hasSecondaryContent: true });
  ignore.click(true, id, { primaryAction: 'ACTION_ADD' });
  assert.equal(ignore.timers.size, 0);
});

test('switches once and preserves position and playlist', async () => {
  const local = ready();
  await local.fire('playing');
  assert.equal(local.loads.length, 1);
  assert.equal(local.loads[0].raw_player_response.cotn, 'local');
  assert.equal(local.loads[0].start, '123.45');
  assert.equal(local.loc.href, watch + '&list=somePlaylist');
  local.events.playing();
  assert.equal(local.timers.size, 0);
  assert.equal(local.watchers.size, 0);
  await local.fire('playing');
  await local.fire('yt-navigate-finish');
  assert.equal(local.loads.length, 1);
});

test('leaves ineligible playback alone', async () => {
  for (const mutate of [
    x => (x.state.missing = true),
    x => delete x.state.transfer,
    x => (x.state.downloadStatusEntity.downloadState = 'DOWNLOAD_STATE_USER_DELETED'),
    x => delete x.state.transfer.cotn,
    x => (x.state.offlineVideoPolicy.expirationTimestamp = 999),
    x => (x.state.offlineVideoPolicy.action = 'OFFLINE_VIDEO_POLICY_ACTION_DISABLE'),
    x => (x.response.playabilityStatus.status = 'ERROR'),
    x => (x.response.cotn = 'already-local'),
    x => (x.state.playbackData.playerResponseJson = 'bad'),
    x =>
      (x.state.playbackData.playerResponseJson = x.state.playbackData.playerResponseJson.replace(
        id,
        'other'
      )),
    x => (x.video.paused = true),
    x => (x.video.ended = true),
    x => (x.player.classList.contains = () => true),
    x => (x.player.getVideoData = () => ({ video_id: 'different' })),
    x => (x.loc.href = downloads),
    x => delete x.g.read,
  ]) {
    const x = ready();
    mutate(x);
    await x.fire('playing');
    assert.equal(x.loads.length, 0, mutate.toString());
  }
});

test('watches only the active download', async () => {
  const pending = ready();
  const saved = pending.state.transfer;
  delete pending.state.transfer;
  await pending.fire('playing');
  pending.notify('transfer', 'other');
  pending.notify('offlineVideoStreams');
  await pending.fire('waiting');
  assert.equal(pending.state.reads, 1);
  pending.state.transfer = saved;
  pending.notify('transfer');
  await pending.fire('playing');
  assert.equal(pending.loads.length, 1);
  await pending.advance(30000);
  assert.equal(pending.timers.size, 0);
});

test('buffering does not retry unavailable downloads until their metadata changes', async () => {
  for (const [type, field, invalid] of [
    ['downloadStatusEntity', 'downloadState', 'DOWNLOAD_STATE_USER_DELETED'],
    ['offlineVideoPolicy', 'expirationTimestamp', 999],
    ['playbackData', 'playerResponseJson', 'bad'],
  ]) {
    const x = ready();
    const original = x.state[type][field];
    x.state[type][field] = invalid;
    await x.fire('playing');
    x.notify(type, 'other');
    for (let i = 0; i < 100; i++) await x.fire(i % 2 ? 'waiting' : 'playing');
    assert.equal(x.state.reads, 5);
    assert.equal(x.loads.length, 0);
    x.state[type][field] = original;
    x.notify(type);
    await x.fire('playing');
    assert.equal(x.loads.length, 1);
  }
});

test('missing media can recover without a metadata notification or background polling', async () => {
  for (const event of ['offline', 'waiting']) {
    const x = ready();
    x.state.missing = true;
    await x.fire('playing');
    for (let i = 0; i < 100; i++) await x.fire('waiting');
    x.state.missing = false;
    if (event === 'waiting') await x.advance(30000);
    assert.equal(x.timers.size, 0);
    assert.equal(x.state.reads, 5);
    await x.fire(event);
    assert.equal(x.loads.length, 1);
  }
});

test('cancels work on navigation', async () => {
  const stale = ready();
  const starting = stale.fire('playing');
  stale.loc.href = downloads;
  await starting;
  await stale.fire('yt-navigate-finish');
  assert.equal(stale.watchers.size, 0);
  assert.equal(stale.loads.length, 0);
});

test('restores the stream only once on local startup failure', async () => {
  const fallback = ready();
  await fallback.fire('playing');
  fallback.events.onError();
  assert.equal(fallback.loads.length, 2);
  assert.equal(fallback.loads[1].raw_player_response, fallback.response);
  await fallback.fire('playing');
  assert.equal(fallback.loads.length, 2);
});

test('respects a pause during startup', async () => {
  const paused = ready();
  await paused.fire('playing');
  paused.video.paused = true;
  paused.events.onError();
  assert.equal(paused.loads.length, 1);
});

test('releases the fallback timer on page exit', async () => {
  const left = ready();
  await left.fire('playing');
  await left.fire('pagehide');
  assert.equal(left.timers.size, 0);
  assert.equal(left.events.onError, undefined);
});

test('coalesces overlapping playback events', async () => {
  const concurrent = ready();
  await Promise.all(
    ['playing', 'loadedmetadata', 'yt-navigate-finish', 'waiting'].map(concurrent.fire)
  );
  assert.equal(concurrent.loads.length, 1);
});

test('ignores progress notifications and resumes on play', async () => {
  const background = ready();
  background.state.transfer.transferState = 'TRANSFER_STATE_TRANSFERRING';
  await background.fire('playing');
  for (let i = 0; i < 1000; i++) background.notify('offlineVideoStreams');
  await background.fire('waiting');
  assert.equal(background.state.reads, 1);
  assert.equal(background.timers.size, 0);
  background.video.paused = true;
  background.state.transfer.transferState = 'TRANSFER_STATE_COMPLETE';
  background.notify('transfer');
  assert.equal(background.loads.length, 0);
  background.video.paused = false;
  await background.fire('playing');
  assert.equal(background.loads.length, 1);
});

function statusReader(x) {
  let fixes;
  x.doc.addEventListener('oqh-status', event => {
    fixes = JSON.parse(event.detail);
  });
  return () => {
    x.doc.dispatchEvent(new Event('oqh-query'));
    return fixes;
  };
}

async function streaming({
  indexed = false,
  ambiguous = false,
  hd = 0,
  rate = 0,
  seconds = 120,
  unknownTrack = false,
} = {}) {
  const x = setup(watch);
  const { g, video } = x;
  delete x.state.transfer;
  g.bind = (fn, child) => () => fn(child);
  g.dispose = child => child.dispose();
  g.register = function (owner, child) {
    owner.addOnDisposeCallback(g.bind(g.dispose, child));
  };
  g.names = ['backoffTimeMs', 'playbackCookie'];
  class Controller {
    receive(policy, number) {
      this.delay = policy.backoffTimeMs;
      this.cookie = policy.playbackCookie;
      this.number = number;
      return policy;
    }
  }
  if (indexed) {
    Controller.prototype.receive = function (policy, number) {
      this.delay = policy[g.names[0]];
      this.cookie = policy[g.names[1]];
      this.number = number;
      return policy;
    };
  }
  if (ambiguous) Controller.prototype.other = Controller.prototype.receive;
  class Limits {
    constructor(config, key) {
      this.videoBytes = 20971520;
      this.audioBytes = 8388608;
      this.seconds = 120;
      this.hdBytes = Number(config.flags.get(key)) * 1048576;
    }
  }
  class VideoTrack {
    constructor() { this.byteRate = rate; }
    update(chunk) {
      this.byteRate = Math.max(this.byteRate, chunk.info.stream.info.byteRate || 0);
    }
  }
  const limits = new Limits({ flags: new Map([['hd', hd]]) }, 'hd');
  limits.seconds = seconds;
  let dispose;
  const loader = {
    policy: limits,
    audioTrack: {},
    videoTrack: unknownTrack ? { byteRate: rate } : new VideoTrack(),
    addOnDisposeCallback(fn) { dispose = fn; },
  };
  const data = { videoId: id, isAd: () => false, isLivePlayback: false };
  const controller = Object.assign(new Controller(), {
    loader, policy: limits, audioTrack: loader.audioTrack, videoTrack: loader.videoTrack, videoData: data,
    dispose() { this.disposed = true; },
  });
  video.buffered = { length: 1, start: () => 120, end: () => 135 };
  const policy = Object.freeze({
    videoId: id,
    targetAudioReadaheadMs: 10000,
    targetVideoReadaheadMs: 12000,
    playbackCookie: new Uint8Array([9]),
    backoffTimeMs: 1500,
  });
  await x.fire('load');
  g.register(loader, controller);
  const send = (input = policy) => controller.receive(input, 17);
  return { ...x, controller, data, limits, policy, send, dispose, status: statusReader(x) };
}

test('sizes the video budget from bytes per second without changing audio or longer time limits', async () => {
  const x = await streaming({ rate: 250000, hd: 8 });
  x.send();
  assert.equal(x.limits.videoBytes, 20 * 1024 ** 2);
  assert.equal(x.limits.hdBytes, 250000 * 45);
  x.controller.videoTrack.byteRate = 2500000;
  x.limits.videoBytes = 35 * 1024 ** 2;
  x.send();
  assert.equal(x.limits.videoBytes, 112500000);
  x.controller.videoTrack.byteRate = 6000000;
  x.send();
  assert.equal(x.limits.videoBytes, 128 * 1024 ** 2);
  assert.equal(x.limits.hdBytes, 128 * 1024 ** 2);
  assert.equal(x.limits.audioBytes, 8 * 1024 ** 2);
  assert.equal(x.limits.seconds, 120);
});

test('respects native budget reductions for the rest of the stream', async () => {
  for (const field of ['videoBytes', 'seconds', 'hdBytes']) {
    const x = await streaming({ rate: 2000000, hd: 8 });
    x.send();
    assert.equal(x.limits.videoBytes, 90000000);
    x.limits[field] *= 0.8;
    const reduced = { ...x.limits };
    x.controller.videoTrack.byteRate *= 2;
    x.send();
    x.send();
    assert.deepEqual({ ...x.limits }, reduced);
  }
});

test('limits the extra memory to the configured duration and skips unrecognized tracks', async () => {
  const short = await streaming({ rate: 2000000, seconds: 25 });
  short.send();
  assert.equal(short.limits.videoBytes, 50000000);
  assert.equal(short.limits.seconds, 25);
  const unknown = await streaming({ rate: 2000000, unknownTrack: true });
  assert.equal(unknown.send().targetVideoReadaheadMs, 45000);
  assert.equal(unknown.limits.videoBytes, 20971520);
});

test('uses the native video budget for unavailable rates and paused playback', async () => {
  const x = await streaming({ rate: NaN });
  x.send();
  assert.equal(x.limits.videoBytes, 20971520);
  x.controller.videoTrack.byteRate = 2000000;
  x.send();
  assert.equal(x.limits.videoBytes, 90000000);
  assert.equal(x.limits.hdBytes, 0);
  x.video.paused = true;
  x.send();
  assert.equal(x.limits.videoBytes, 20971520);
});

test('raises only short SABR targets and preserves timing, metadata and disposal', async () => {
  for (const indexed of [false, true]) {
    const x = await streaming({ indexed });
    assert.equal(x.status().buffer, 'Idle');
    const changed = x.send();
    assert.equal(changed.targetAudioReadaheadMs, 45000);
    assert.equal(changed.targetVideoReadaheadMs, 45000);
    assert.equal(x.policy.targetAudioReadaheadMs, 10000);
    assert.equal(x.controller.cookie, x.policy.playbackCookie);
    assert.equal(x.controller.delay, 1500);
    assert.equal(x.controller.number, 17);
    assert.equal(x.status().buffer, 'Active');
    const longer = { ...x.policy, targetAudioReadaheadMs: 60000 };
    assert.equal(x.send(longer).targetAudioReadaheadMs, 60000);
    longer.targetVideoReadaheadMs = 90000;
    assert.equal(x.send(longer), longer);
    x.loc.href = downloads;
    assert.equal(x.status().buffer, 'Idle');
    x.dispose();
    assert.equal(x.controller.disposed, true);
  }
});

test('leaves other playback modes, changed controllers and invalid policies alone', async () => {
  const ambiguous = await streaming({ ambiguous: true });
  assert.equal(ambiguous.send(), ambiguous.policy);
  const normal = await streaming();
  for (const change of [
    { targetAudioReadaheadMs: 0 },
    { targetVideoReadaheadMs: undefined },
    { targetVideoReadaheadMs: Infinity },
    { videoId: 'other' },
  ]) {
    const input = { ...normal.policy, ...change };
    assert.equal(normal.send(input), input);
  }
  for (const mutate of [
    x => (x.data.isLivePlayback = true),
    x => (x.data.isAd = () => true),
    x => (x.data.cotn = 'local'),
    x => (x.response.cotn = 'local'),
    x => (x.player.classList.contains = () => true),
    x => (x.data.videoId = 'other'),
    x => (x.loc.pathname = '/shorts'),
    x => (x.video.paused = true),
    x => (x.video.seeking = true),
    x => (x.video.buffered = null),
  ]) {
    const x = await streaming({ rate: 2500000 });
    mutate(x);
    assert.equal(x.send(), x.policy, mutate.toString());
    assert.equal(x.limits.videoBytes, 20971520, mutate.toString());
  }
});

test('falls back to the native target until the buffer at the playhead grows', async () => {
  const x = await streaming({ rate: 2500000 });
  let end = 140;
  x.video.buffered = { length: 2, start: i => i ? 200 : 100, end: i => i ? 220 : end };
  for (let i = 0; i < 3; i++) assert.equal(x.send().targetAudioReadaheadMs, 45000);
  assert.equal(x.send(), x.policy);
  assert.equal(x.limits.videoBytes, 20971520);
  assert.equal(x.status().buffer, 'Idle');
  end += 5;
  assert.equal(x.send().targetAudioReadaheadMs, 45000);
  assert.equal(x.limits.videoBytes, 112500000);
  assert.equal(x.timers.size, 0);
});

test('the popup waits for player discovery without triggering it', async () => {
  const x = ready();
  const status = statusReader(x);
  x.doc.readyState = 'loading';
  delete x.w._yt_player;
  assert.equal(status().deletion, 'Active');
  assert.equal(status().playback, 'Loading');
  x.w._yt_player = x.g;
  x.doc.readyState = 'complete';
  assert.equal(status().resume, 'Loading');
  await x.fire('load');
  const { cpu, cleanup, buffer, ...other } = status();
  assert.equal(buffer, 'Blocked');
  assert.equal(cpu, 'Idle');
  assert.equal(cleanup, 'Blocked');
  assert.deepEqual(Object.values(other), Array(5).fill('Active'));
  assert.equal(x.state.reads, 0);
  assert.equal(x.timers.size, 0);
  assert.equal(x.calls.length, 0);
  assert.equal(x.loads.length, 0);
});

test('a replacement player reports unsupported fixes only after inspection', async () => {
  const x = ready();
  const status = statusReader(x);
  await x.fire('load');
  x.w._yt_player = {};
  assert.equal(status().resume, 'Loading');
  await x.fire('yt-navigate-finish');
  assert.deepEqual(status(), {
    deletion: 'Active',
    playback: 'Blocked',
    resume: 'Blocked',
    buffer: 'Blocked',
    cpu: 'Blocked',
    cleanup: 'Blocked',
    pending: 'Blocked',
    order: 'Blocked',
  });
  delete x.player.updateDownloadState;
  assert.equal(status().deletion, 'Blocked');
});

test('only fixes waiting for the store show Loading while the fallback learns it', async () => {
  const x = ready();
  const status = statusReader(x);
  delete x.g.store;
  await x.fire('load');
  assert.equal(status().playback, 'Loading');
  assert.equal(status().cpu, 'Loading');
  assert.equal(status().resume, 'Active');
  await x.g.transact(x.state.db, { mode: 'readonly' }, () => {});
  assert.equal(status().cpu, 'Idle');
  await runInNewContext('g.list(db, "transfer")', { g: x.g, db: x.state.db }, {
    filename: '/s/player/test/offline.js',
  });
  const { cleanup, buffer, ...other } = status();
  assert.equal(buffer, 'Blocked');
  assert.equal(cleanup, 'Blocked');
  assert.deepEqual(Object.values(other), Array(6).fill('Active'));
});

test('a queue without change notifications reports Blocked and leaves playback available', async () => {
  const x = ready();
  delete x.state.db.observe;
  const status = statusReader(x);
  await x.fire('load');
  await runInNewContext('g.list(db, "transfer")', { g: x.g, db: x.state.db }, {
    filename: '/s/player/test/offline.js',
  });
  assert.equal(status().cpu, 'Blocked');
  assert.equal(status().playback, 'Active');
});

const entityKey = video => encodeURIComponent(btoa('\x12\x0b' + video + '\x20\x01\x28\x01'));
const removed = 'DOWNLOAD_STATE_USER_DELETED';

test('finishes a confirmed deletion without any private player functions', async () => {
  const x = setup();
  delete x.w._yt_player;
  const { queueOfflineAction, updateDownloadState } = x.player;
  x.click();
  await x.player.updateDownloadState(entityKey(id), removed);
  await x.advance(20000);
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0][0], id);
  assert.equal(x.player.queueOfflineAction, queueOfflineAction);
  assert.equal(x.player.updateDownloadState, updateDownloadState);
});

test('the fallback respects Undo, another action, failed updates and a different video', async () => {
  for (const reason of ['undo', 'add', 'rejected', 'wrong', 'unknown', 'visible', 'leave']) {
    const x = setup();
    x.w._yt_player = {};
    if (reason === 'rejected')
      x.player.updateDownloadState = async () => {
        throw Error('failed');
      };
    x.click();
    const key = reason === 'unknown' ? 'bad%' : entityKey(reason === 'wrong' ? 'XXXXXXXXXXX' : id);
    await x.player.updateDownloadState(key, removed).catch(() => {});
    if (reason === 'undo') await x.player.updateDownloadState(key, 'DOWNLOAD_STATE_COMPLETE');
    if (reason === 'add')
      x.player.queueOfflineAction(id, 'mainVideoEntity', 'OFFLINE_ORCHESTRATION_ACTION_TYPE_ADD');
    if (reason === 'visible') x.cards.push(card);
    if (reason === 'leave') await x.fire('pagehide');
    await x.advance(30000);
    assert.equal(x.calls.length, reason === 'add' ? 1 : 0, reason);
    assert.equal(x.timers.size, 0);
  }
});

test('playback works without writes, bulk reads, a queue, or a store observer', async () => {
  const x = ready();
  delete x.g.write;
  delete x.g.readMany;
  delete x.g.list;
  delete x.state.db.observe;
  await x.fire('playing');
  assert.equal(x.loads.length, 1);
});

test('deletion works without playback or the repair APIs', async () => {
  const x = setup();
  delete x.g.write;
  delete x.g.media;
  delete x.player.loadVideoByPlayerVars;
  x.click();
  await x.advance(20000);
  assert.equal(x.calls.length, 1);
});

test('a normal transaction can supply the store if its factory changes', async () => {
  const x = ready();
  delete x.g.store;
  await x.fire('playing');
  assert.equal(x.loads.length, 0);
  await x.g.transact(x.state.db, { mode: 'readonly' }, () => {});
  await x.fire('playing');
  assert.equal(x.loads.length, 1);
});

test('a replacement player is discovered independently', async () => {
  const x = ready();
  x.w._yt_player = {};
  await x.fire('playing');
  assert.equal(x.loads.length, 0);
  x.w._yt_player = x.g;
  await x.fire('playing');
  assert.equal(x.loads.length, 1);
});

test('playback can use the single-row API if the underlying transaction changes', async () => {
  const x = ready();
  const original = x.g.transact;
  x.g.transact = (...args) => original(...args);
  delete x.g.list;
  await x.fire('playing');
  assert.equal(x.loads.length, 1);
});

test('read-only player exports still allow playback', async () => {
  const x = ready();
  Object.freeze(x.g);
  await x.fire('playing');
  assert.equal(x.loads.length, 1);
});
