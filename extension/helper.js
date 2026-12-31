(() => {
  'use strict';

  // YouTube renames even exported functions between builds. Identify operations
  // by their storage schema and call relationships, without running candidates.
  const source = fn => Function.prototype.toString.call(fn);
  const compact = code =>
    code
      .replace(/\s+/g, '')
      .replaceAll("'", '"')
      .replace(/,(?=[\])])/g, '');
  const players = new WeakMap();

  function discover(raw) {
    const functions = [];
    for (const key of Object.keys(raw)) {
      const fn = Object.getOwnPropertyDescriptor(raw, key)?.value;
      if (typeof fn !== 'function' || fn.length > 3) continue;
      const code = source(fn);
      if (
        code.length > 3000 ||
        !/EntityStore|entityType|yt-player-lv|readonly|\|\||encodeURIComponent|openKeyCursor|\.cursor\.continue|addOnDisposeCallback/.test(code)
      )
        continue;
      functions.push({ key, fn, code: compact(code) });
    }
    function unique(test) {
      const matches = functions.filter(({ code, fn }) => test(code, fn));
      if (matches.length === 1) return matches[0];
    }
    const readMany = unique(s =>
      s.includes('.objectStore("EntityStore").index("entityType").getAll(')
    );
    const read = unique(
      s =>
        s.includes('.objectStore("EntityStore").get(') &&
        s.includes('.entityType') &&
        !s.includes('.put(')
    );
    const write = unique(
      s =>
        s.includes('.objectStore("EntityStore").put(') &&
        s.includes('entityType:') &&
        s.includes('.entityMetadata')
    );
    const encode = unique(s => s.includes('entityType:') && s.includes('encodeURIComponent('));
    const decode = unique(
      s => s.includes('decodeURIComponent(') && s.includes('entityType:') && s.includes('entityId:')
    );
    const media = unique(s => s.includes('.get("yt-player-lv")') && s.includes('JSON.parse('));
    const register = unique(s =>
      /\.addOnDisposeCallback\([\w$]+\.[\w$]+\([\w$]+\.[\w$]+,[\w$]+\)\);?}$/.test(s)
    );

    // The persistent store is a memoized zero-argument factory. Require a
    // unique match alongside the entity APIs. Never probe arbitrary getters.
    const factory = unique(
      (s, fn) => !fn.length && /\{([\w$]+)\|\|\(\1=[\w$]+\(\)\);return\1;?\}$/.test(s)
    );
    const reader = operation =>
      operation &&
      unique(s => s.includes('mode:"readonly"') && s.includes('.' + operation.key + '('));
    const single = reader(read);
    const list = reader(readMany);
    // Both public read wrappers also identify the transaction function when
    // the implementation of the transaction itself changes.
    const via = entry => entry?.code.match(/\.([\w$]+)\([\w$]+,\{mode:"readonly"/)?.[1];
    const common = via(single);
    const transaction =
      unique(
        s =>
          s.includes('"EntityStore"') &&
          s.includes('"EntityAssociationStore"') &&
          s.includes('.postMessage(')
      ) ||
      (common && common === via(list) && typeof raw[common] === 'function'
        ? { key: common, fn: raw[common] }
        : undefined);
    // IndexedDB callbacks need YouTube's synchronous promise implementation.
    const group = [readMany, write]
      .map(entry => entry?.code.match(/\.([\w$]+)\.all\(/)?.[1])
      .find(key => key && typeof raw[key]?.all === 'function');
    const cursor = unique(s => s.includes('.openKeyCursor(') && s.includes('.openCursor('));
    const field = cursor?.code.match(/\.([\w$]+)\.openKeyCursor\(/)?.[1];
    const wrap = cursor?.code.match(/return([\w$]+)\([\w$]+\)\.then\(/)?.[1];
    const advance =
      wrap &&
      unique(s =>
        s.includes('.cursor.continue(') && s.includes('return' + wrap + '(') && s.includes('.request)')
      );
    const bind = entry => entry?.fn.bind(raw);
    return {
      raw,
      register,
      cursor,
      field,
      advance,
      transaction,
      write,
      factory,
      list,
      single: bind(single),
      read: bind(read),
      readMany: bind(readMany),
      writeRow: bind(write),
      transact: bind(transaction),
      encode: bind(encode),
      decode: bind(decode),
      media: bind(media),
      all: group ? items => raw[group].all(items) : items => Promise.all(items),
      readKey: read?.key,
      readFn: read?.fn,
      group,
    };
  }

  // SABR supplies separate audio and video targets. The player stops at the
  // smaller one, subject to its own time and memory limits.
  const BUFFER_TARGET_MS = 45_000;
  const MAX_VIDEO_BYTES = 128 * 1024 * 1024;

  // Some builds store property names in a shared string table.
  function playerSource(raw, fn) {
    return source(fn).replace(/\[[\w$]+\.([\w$]+)\[(\d+)\]\]/g, (text, key, index) => {
      const table = Object.getOwnPropertyDescriptor(raw, key)?.value;
      return Array.isArray(table) ? '.' + table[index] : text;
    });
  }

  function bufferPolicyMethod(raw, controller) {
    const proto = Object.getPrototypeOf(controller);
    const candidates = Object.entries(Object.getOwnPropertyDescriptors(proto)).filter(([, desc]) => {
      if (typeof desc.value !== 'function' || desc.value.length !== 2) return false;
      const code = playerSource(raw, desc.value);
      return code.includes('.backoffTimeMs') && code.includes('.playbackCookie');
    });
    if (candidates.length === 1) return candidates[0][0];
  }

  function videoBudget(raw, controller) {
    const { policy, videoTrack } = controller;
    if (!policy || controller.loader.policy !== policy) return;
    // The policy initializes the video, audio and time limits together.
    // The track keeps the highest byte rate seen across quality switches.
    const init = compact(playerSource(raw, Object.getPrototypeOf(policy).constructor));
    const limits = init.match(/this\.([\w$]+)=20971520;this\.[\w$]+=8388608;this\.([\w$]+)=120;/);
    if (!limits) return;
    const [, bytes, seconds] = limits;
    const rates = new Set();
    const proto = Object.getPrototypeOf(videoTrack);
    for (const { value } of Object.values(Object.getOwnPropertyDescriptors(proto))) {
      if (typeof value !== 'function' || value.length !== 1) continue;
      const code = compact(playerSource(raw, value));
      const match = code.match(/this\.([\w$]+)=Math\.max\(this\.\1,[\w$]+\.info\.[\w$]+\.info\.\1\|\|0\)/);
      if (match) rates.add(match[1]);
    }
    if (rates.size !== 1) return;
    const [rate] = rates;
    // Some players also set a separate MiB cap for formats up to 1080p.
    // Leave disabled (zero) or ambiguous overrides alone.
    const overrides = [...init.matchAll(/this\.([\w$]+)=Number\([\w$]+\.[\w$]+\.[\w$]+\([\w$]+\)\)\*1048576;/g)];
    const hd = overrides.length === 1 ? overrides[0][1] : undefined;
    const hdLimit = hd && policy[hd];
    let hdApplied = hdLimit;
    const nativeSizes = [20, 35, 100].map(mib => mib * 1024 * 1024);
    let baseline = policy[bytes];
    let applied = baseline;
    let timeLimit = policy[seconds];
    if (!nativeSizes.includes(baseline) || !Number.isFinite(timeLimit)) return;

    return enabled => {
      const current = policy[bytes];
      // Quality changes can install a new native budget. A quota error
      // shrinks the budget or time limit. Never undo that reduction.
      if (
        policy[seconds] < timeLimit ||
        (current !== applied && !nativeSizes.includes(current)) ||
        (hdLimit > 0 && policy[hd] !== hdApplied)
      )
        return false;
      if (current !== applied) baseline = current;
      timeLimit = policy[seconds];
      const perSecond = videoTrack[rate];
      const duration = Math.min(BUFFER_TARGET_MS / 1000, timeLimit > 0 ? timeLimit : Infinity);
      const target = enabled && Number.isFinite(perSecond) && perSecond > 0
        ? Math.min(MAX_VIDEO_BYTES, Math.ceil(perSecond * duration))
        : 0;
      applied = Math.max(baseline, target);
      if (current !== applied) policy[bytes] = applied;
      if (hdLimit > 0 && hdLimit < MAX_VIDEO_BYTES) {
        const next = Math.max(hdLimit, target);
        if (next !== hdApplied) policy[hd] = hdApplied = next;
      }
      return true;
    };
  }

  function playingStream(data, policy) {
    const id = watchId();
    if (
      !id || data.videoId !== id || (policy.videoId && policy.videoId !== id) ||
      data.isLivePlayback || data.cotn || data.isAd() !== false
    )
      return;
    const player = getPlayer();
    const media = player?.querySelector('video');
    if (
      media && !media.paused && !media.ended && !media.seeking &&
      !player.classList.contains('ad-showing') && !player.getPlayerResponse()?.cotn &&
      player.getVideoData()?.video_id === id
    )
      return media;
  }

  function extendStreamBuffer(api, controller) {
    const method = bufferPolicyMethod(api.raw, controller);
    if (!method || Object.hasOwn(controller, method)) return;
    const original = controller[method];
    let budget;
    try {
      budget = videoBudget(api.raw, controller);
    } catch {
      // Time targets still work without a recognized byte limit.
    }
    let lastEnd;
    let stalled = 0;
    controller[method] = function (policy, request) {
      let extend = false;
      try {
        const data = this.videoData;
        const audio = policy?.targetAudioReadaheadMs;
        const video = policy?.targetVideoReadaheadMs;
        const valid = Number.isFinite(audio) && audio > 0 && Number.isFinite(video) && video > 0;
        const media = valid && playingStream(data, policy);
        if (media) {
          // A seek can leave several buffered ranges. Only count the one at
          // the playhead. Back off if extra requests aren't extending it.
          const ranges = media.buffered;
          const time = media.currentTime;
          let end = 0;
          for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) <= time && time <= ranges.end(i)) {
              end = ranges.end(i);
              break;
            }
          }
          stalled = end === lastEnd ? stalled + 1 : 0;
          lastEnd = end;
          extend = stalled < 3;
          if (extend && Math.min(audio, video) < BUFFER_TARGET_MS) {
            policy = {
              ...policy,
              targetAudioReadaheadMs: Math.max(audio, BUFFER_TARGET_MS),
              targetVideoReadaheadMs: Math.max(video, BUFFER_TARGET_MS),
            };
          }
          api.bufferId = extend ? data.videoId : undefined;
        } else if (data.videoId === api.bufferId) {
          api.bufferId = undefined;
        }
      } catch {
        // A changed player must still receive its original request policy.
      }
      if (budget) {
        try {
          if (!budget(extend)) budget = undefined;
        } catch {
          budget = undefined;
        }
      }
      return original.call(this, policy, request);
    };
  }

  // The player registers the request controller with its loader for disposal.
  // Only inspect objects that share both media tracks with their owner.
  function watchStreamControllers(api) {
    const { raw, register } = api;
    raw[register.key] = function (owner, child) {
      const result = register.fn.apply(this, arguments);
      try {
        if (
          child?.loader === owner && child?.videoData &&
          child.audioTrack && child.audioTrack === owner.audioTrack &&
          child.videoTrack && child.videoTrack === owner.videoTrack
        )
          extendStreamBuffer(api, child);
      } catch {
        // Leave unfamiliar or read-only controllers alone.
      }
      return result;
    };
    api.bufferHook = raw[register.key];
  }

  // YouTube's orphan cleanup visits every media chunk in a single transaction.
  // Read pages of keys through the player's own request/transaction machinery.
  // Its callback still decides which keys to delete, in the original order.
  function batchMediaKeys(api) {
    const { raw, cursor, field, advance } = api;
    const size = 1024;
    const item = { cursor: {} };
    const next = function (row) {
      if (row !== item) return advance.fn.apply(this, arguments);
    };
    raw[advance.key] = next;
    raw[cursor.key] = function (store, options, visit) {
      const media = store?.[field];
      if (
        media?.name !== 'media' ||
        media.transaction?.mode !== 'readwrite' ||
        typeof media.getAllKeys !== 'function' ||
        !options ||
        Object.keys(options).length ||
        raw[advance.key] !== next ||
        typeof visit !== 'function' ||
        !isCleanup(compact(source(visit)), advance.key)
      )
        return cursor.fn.apply(this, arguments);

      // The player unwraps request.result as row.cursor. Give it a page
      // instead of a single key and advance only once per page.
      api.batching = true;
      const pages = { openKeyCursor: () => media.getAllKeys(undefined, size) };
      return cursor.fn.call(this, { [field]: pages }, options, row => {
        const keys = row.cursor;
        for (const key of keys) {
          item.cursor.key = key;
          visit(item);
        }
        if (keys.length === size) {
          const range = IDBKeyRange.lowerBound(keys[size - 1], true);
          return advance.fn.call(raw, {
            cursor: { continue() {} },
            request: media.getAllKeys(range, size),
          });
        }
      });
    };
    api.cursorHook = raw[cursor.key];
    api.advanceHook = next;
  }

  function isCleanup(code, advance) {
    const head = code.match(/^(?:function\(([\w$]+)\)|\(?([\w$]+)\)?=>)\{(?:var|let|const)([\w$]+)=/);
    if (!head) return false;
    const row = head[1] || head[2];
    const id = head[3];
    const key = row + '.cursor.key';
    const body = code.slice(head[0].length);
    const parts = body.replace(/;?}$/, '').split(';');
    if (parts.length !== 3 || !parts[0].startsWith(key + '.match(')) return false;
    const api = parts[0].match(/\.match\(([\w$]+)\.[\w$]+\)$/)?.[1];
    if (!api || parts[2] !== 'return' + api + '.' + advance + '(' + row + ')') return false;
    const [test, remove, extra] = parts[1].split('||');
    const lookup = test.replace(/^\((.*)\)$/, '$1');
    return (
      extra === undefined &&
      lookup.replace(/&&[\w$]+\[/, '&&[') === id + '&&[' + id + '[1]]' &&
      remove?.replace(/^[\w$]+\./, '') === 'objectStore("media").delete(' + key + ')'
    );
  }

  // Observe the store itself. The transfer manager may already be registered
  // or may await other work before asking for the idle queue.
  function filterIdleScans(api) {
    const { raw, list } = api;
    const stores = new WeakMap();
    raw[list.key] = function (db, type, ids) {
      if (type !== 'transfer' || ids != null) return list.fn.apply(this, arguments);
      const site = new Error().stack?.split('\n')[2];
      if (!/\/s\/player\/[^\s)]+\/offline\.js(?:\?[^)\s]*)?:\d+:\d+/.test(site))
        return list.fn.apply(this, arguments);

      if (typeof db?.observe !== 'function') {
        api.observing = false;
        return list.fn.apply(this, arguments);
      }
      let state = stores.get(db);
      if (!state) {
        state = {};
        try {
          db.observe(changes => {
            const keys = Object.keys(changes || {});
            if (keys.length && keys.every(k => METADATA_ONLY.has(k))) state.progress = true;
            else {
              state.progress = false;
              state.cached = undefined;
            }
          });
        } catch {
          api.observing = false;
          return list.fn.apply(this, arguments);
        }
        stores.set(db, state);
      }
      api.observing = true;

      // Let all observers receive the change before deciding. Never reuse
      // a result after a transfer update, even if its read is still pending.
      return Promise.resolve().then(async () => {
        const cached = state.cached;
        if (state.progress) {
          queueMicrotask(() => { state.progress = false; });
          if (cached?.site === site && Date.now() < cached.until) {
            const snapshot = await cached.rows;
            if (snapshot && state.cached === cached) return structuredClone(snapshot);
          }
        }
        const rows = list.fn.apply(this, arguments);
        const entry = { site, until: Date.now() + 60_000 };
        state.cached = entry;
        entry.rows = rows.then(result =>
          state.cached === entry && result.every(row => row?.transferState === TRANSFER_COMPLETE)
            ? structuredClone(result)
            : null
        ).catch(() => null);
        return rows;
      });
    };
  }

  // Match the transaction parameter, the actual read/write export and the
  // entity sequence. Local names, whitespace and arrow syntax can change.
  function operationFor(api, mode, text) {
    const code = compact(text);
    const head = code.match(/^(?:function[\w$]*\(([\w$]+)\)|\(?([\w$]+)\)?=>)/);
    if (!head) return;
    const tx = head[1] || head[2];
    const body = code.slice(head[0].length);
    const method = mode === 'readonly' ? api.readKey : api.write.key;
    const calls = [
      ...body.matchAll(/([\w$]+)\.([\w$]+)\(([\w$]+),([\w$]+),("[\w$]+"|[\w$]+)\)/g),
    ].filter(match => match[2] === method);
    if (!calls.length || calls.some(call => call[1] !== calls[0][1] || call[3] !== tx)) return;
    const prefix = calls[0][1] + '.';
    if (calls.length === 2 && calls[1][5] === '"downloadStatusEntity"') {
      const expression = prefix + api.group + '.all([' + calls[0][0] + ',' + calls[1][0] + '])';
      if (
        body === expression ||
        body === '{return' + expression + '}' ||
        body === '{return' + expression + ';}'
      )
        return mode === 'readonly' ? 'read' : 'status';
    }
    if (mode !== 'readwrite' || calls.length < 3) return;
    const types = calls.map(call => call[5]);
    if (
      types[0] === '"ytMainChannelEntity"' &&
      types[1] === '"mainVideoDownloadStateEntity"' &&
      types[2] === '"mainVideoEntity"' &&
      (types.includes('"downloadStatusEntity"') ||
        types.includes('"videoPlaybackPositionEntity"')) &&
      body.includes(prefix + api.group + '.all(')
    )
      return 'refresh';
  }

  const METADATA_TYPE = 'mainVideoDownloadStateEntity';
  const STATUS_TYPE = 'downloadStatusEntity';
  const ACTION_TYPE = 'offlineOrchestrationActionWrapperEntity';
  const POSITION_TYPE = 'videoPlaybackPositionEntity';
  const REFRESH_TYPES = new Set([
    'ytMainChannelEntity',
    METADATA_TYPE,
    'mainVideoEntity',
    POSITION_TYPE,
    STATUS_TYPE,
  ]);
  const PENDING = 'DOWNLOAD_STATE_PENDING_DOWNLOAD';
  const COMPLETE = 'DOWNLOAD_STATE_COMPLETE';
  const USER_DELETED = 'DOWNLOAD_STATE_USER_DELETED';
  const isComplete = transfer =>
    transfer?.transferState === 'TRANSFER_STATE_COMPLETE' && !!transfer.cotn;
  const isVideoId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
  const hasTimestamp = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;

  function downloadTime(metadata, transfer) {
    if (hasTimestamp(metadata.addedTimestampMillis)) return metadata.addedTimestampMillis;
    return hasTimestamp(transfer?.enqueuedTimestampMs) ? String(transfer.enqueuedTimestampMs) : '0';
  }

  const METADATA_ONLY = new Set([
    METADATA_TYPE,
    STATUS_TYPE,
    POSITION_TYPE,
    'offlineVideoStreams',
    'ytMainChannelEntity',
    'mainVideoEntity',
  ]);

  function readDownload(api, tx, id, includeTransfer = true) {
    const types = [METADATA_TYPE, STATUS_TYPE];
    if (includeTransfer) types.push('transfer');
    return api.all(types.map(type => api.read(tx, api.encode(id, type), type)));
  }

  function repairRecord(api, tx, candidate, media) {
    const id = api.decode(candidate.key).entityId;
    if (!isVideoId(id) || candidate.key !== api.encode(id, METADATA_TYPE)) return;
    return readDownload(api, tx, id).then(([metadata, record, transfer]) => {
      if (
        !metadata ||
        !record ||
        record.key !== api.encode(id, STATUS_TYPE) ||
        metadata[STATUS_TYPE]?.key !== record.key ||
        metadata[STATUS_TYPE].downloadState !== record.downloadState ||
        ![PENDING, COMPLETE].includes(record.downloadState) ||
        !isComplete(transfer) ||
        (media && media[id] !== 1)
      )
        return;
      const fixStatus = record.downloadState === PENDING && media?.[id] === 1;
      const time = downloadTime(metadata, transfer);
      if (!fixStatus && time === metadata.addedTimestampMillis) return;
      const next = fixStatus ? { ...record, downloadState: COMPLETE } : record;
      const writes = [
        api.writeRow(
          tx,
          { ...metadata, addedTimestampMillis: time, [STATUS_TYPE]: next },
          METADATA_TYPE
        ),
      ];
      if (fixStatus) writes.push(api.writeRow(tx, next, STATUS_TYPE));
      return api.all(writes);
    });
  }

  // Only repair a demonstrably stale pair. Never infer that a missing status
  // means complete, and never write transfer, policy, or media records.
  function repair(api, db) {
    return api.listRows(db, METADATA_TYPE).then(rows => {
      const candidates = rows.filter(
        metadata =>
          !hasTimestamp(metadata.addedTimestampMillis) ||
          metadata[STATUS_TYPE]?.downloadState === PENDING
      );
      if (!candidates.length || location.pathname !== '/feed/downloads') return;
      return api.transact(db, { mode: 'readwrite' }, tx =>
        api.readMany(tx, ACTION_TYPE).then(actions => {
          if (!Array.isArray(actions) || actions.length) return;
          const media = api.media?.();
          return api.all(candidates.map(candidate => repairRecord(api, tx, candidate, media)));
        })
      );
    });
  }

  function refreshPlan(api, tx, operation, id) {
    return api
      .all([
        readDownload(api, tx, id),
        api.read(tx, api.encode(id, ACTION_TYPE), ACTION_TYPE),
        api.read(tx, api.encode(id, POSITION_TYPE), POSITION_TYPE),
      ])
      .then(([[metadata, record, transfer], task, saved]) => {
        const action = task?.actionProto;
        const videoAction = action?.entityKey === api.encode(id, 'mainVideoEntity');
        if (videoAction && action.actionType === 'OFFLINE_ORCHESTRATION_ACTION_TYPE_ADD') return;
        const refreshing =
          videoAction && action.actionType === 'OFFLINE_ORCHESTRATION_ACTION_TYPE_REFRESH';
        if (refreshing && (!metadata || !record)) return { skip: true };
        const entity = operation.metadata;
        if (!metadata || !record || !entity) return;
        if (
          hasTimestamp(metadata.addedTimestampMillis) &&
          metadata.addedTimestampMillis !== entity.addedTimestampMillis
        )
          return refreshing ? { skip: true } : undefined;
        if (record.downloadState === USER_DELETED) return { skip: true };
        if (entity[STATUS_TYPE]?.downloadState !== PENDING) return { saved };
        const updated =
          record.downloadState === PENDING && isComplete(transfer) && api.media?.()?.[id] === 1
            ? { ...record, downloadState: COMPLETE }
            : record;
        const time = downloadTime(metadata, transfer);
        return {
          metadata: { ...entity, addedTimestampMillis: time, [STATUS_TYPE]: updated },
          record: updated,
          saved,
        };
      });
  }

  function protectWrites(api) {
    const before = new WeakMap(),
      transactions = new WeakMap();
    const patterns = new Map();
    const { raw, transaction, write: writer } = api;
    const transact = transaction.fn,
      write = writer.fn;
    raw[transaction.key] = function (db, options, callback) {
      const mode = options?.mode;
      if (typeof callback !== 'function' || (mode !== 'readonly' && mode !== 'readwrite'))
        return transact.apply(this, arguments);
      const code = source(callback);
      if (!code.includes(STATUS_TYPE) && !code.includes(POSITION_TYPE))
        return transact.apply(this, arguments);
      const key = mode + code;
      if (!patterns.has(key)) {
        if (patterns.size >= 64) patterns.clear();
        patterns.set(key, operationFor(api, mode, code));
      }
      const kind = patterns.get(key);
      if (!kind) return transact.apply(this, arguments);
      if (kind === 'read') {
        return transact.apply(this, arguments).then(pair => {
          if (pair?.[0]?.key) before.set(pair[0], pair[1]?.downloadState);
          return pair;
        });
      }
      return transact.call(this, db, options, tx => {
        transactions.set(tx, { refresh: kind === 'refresh' });
        return callback(tx);
      });
    };
    raw[writer.key] = function (tx, entity, type) {
      const operation = transactions.get(tx);
      if (!operation) return write.apply(this, arguments);
      if (operation.refresh) {
        if (type === 'ytMainChannelEntity') {
          const id = api.decode(entity.id).entityId;
          if (!isVideoId(id) || entity.id !== api.encode(id, type))
            return write.apply(this, arguments);
          operation.id = id;
          operation.plan = refreshPlan(api, tx, operation, id);
        }
        if (
          !operation.plan ||
          !REFRESH_TYPES.has(type) ||
          (entity.key || entity.id) !== api.encode(operation.id, type)
        )
          return write.apply(this, arguments);
        if (type === METADATA_TYPE) operation.metadata = entity;
        return operation.plan.then(plan => {
          if (
            plan?.skip ||
            (type === POSITION_TYPE && plan?.saved && entity.lastPlaybackPositionSeconds === '0')
          )
            return entity.key || entity.id;
          const value =
            type === METADATA_TYPE
              ? plan?.metadata
              : type === STATUS_TYPE
                ? plan?.record
                : undefined;
          return write.call(this, tx, value || entity, type);
        });
      }
      if (type !== METADATA_TYPE && type !== STATUS_TYPE) return write.apply(this, arguments);
      if (type === METADATA_TYPE && entity?.[STATUS_TYPE]?.key && before.has(entity)) {
        const id = api.decode(entity.key).entityId;
        if (
          isVideoId(id) &&
          entity.key === api.encode(id, METADATA_TYPE) &&
          entity[STATUS_TYPE].key === api.encode(id, STATUS_TYPE)
        ) {
          operation.key = entity[STATUS_TYPE].key;
          operation.plan = readDownload(api, tx, id, false).then(([metadata, record]) => {
            const next = entity[STATUS_TYPE];
            // A removal or Undo may have won the race since the separate read.
            const old = before.get(entity);
            if (
              !metadata ||
              metadata.addedTimestampMillis !== entity.addedTimestampMillis ||
              (old !== record?.downloadState &&
                next.downloadState !== USER_DELETED &&
                (old === USER_DELETED || record?.downloadState === USER_DELETED || !record))
            )
              return { skip: true };
            return { metadata: { ...metadata, [STATUS_TYPE]: next }, record: next };
          });
        }
      }
      if (!operation.plan || (type === STATUS_TYPE && entity.key !== operation.key))
        return write.apply(this, arguments);
      return operation.plan.then(plan => {
        if (plan?.skip) return entity.key;
        return write.call(
          this,
          tx,
          plan ? (type === METADATA_TYPE ? plan.metadata : plan.record) : entity,
          type
        );
      });
    };
  }

  function resolvePlayer() {
    const raw = window._yt_player;
    if (!raw || typeof raw !== 'object') return;
    const cached = players.get(raw);
    if (cached) return cached;
    const api = discover(raw);
    // Mark an unsuccessful inspection, but retry on later player events.
    const writable = entry => entry && Object.getOwnPropertyDescriptor(raw, entry.key)?.writable;
    const canBatch = api.field && writable(api.cursor) && writable(api.advance);
    if (!api.transaction && !api.single && !api.list && !canBatch && !writable(api.register)) {
      players.set(raw, null);
      return;
    }
    players.set(raw, api);
    const readable = api.read && api.encode && api.decode;
    if (canBatch) batchMediaKeys(api);
    if (writable(api.register)) watchStreamControllers(api);
    if (writable(api.list)) filterIdleScans(api);
    if (readable && writable(api.transaction) && writable(api.write) && api.group) {
      protectWrites(api);
      api.writeHook = raw[api.write.key];
    }
    if (readable && (api.transaction || api.single)) {
      if (api.factory) {
        api.getStore = () => raw[api.factory.key]();
      } else if (writable(api.transaction)) {
        // If the factory changed, learn the store from a normal YouTube call.
        api.waitingForStore = true;
        const key = api.transaction.key;
        const transact = raw[key];
        raw[key] = function (db) {
          if (typeof db?.observe === 'function' && api.db !== db) {
            api.db = db;
            api.waitingForStore = false;
            api.getStore = () => Promise.resolve(api.db);
            queueMicrotask(install);
          }
          return transact.apply(this, arguments);
        };
      }
      if (api.list) api.listRows = (db, type) => raw[api.list.key](db, type);
      else if (api.readMany && api.transaction)
        api.listRows = (db, type) =>
          api.transact(db, { mode: 'readonly' }, tx => api.readMany(tx, type));
    }
    if (api.writeHook) api.transactionHook = raw[api.transaction.key];
    if (api.list && raw[api.list.key] !== api.list.fn) api.scanHook = raw[api.list.key];
    return api;
  }

  const canRepair = api =>
    !!(api?.getStore && api.transaction && api.write && api.group && api.readMany && api.listRows);
  const canRead = api => !!api?.getStore && api.raw[api.readKey] === api.readFn;
  const canPlay = (api, player) =>
    !!api?.media && typeof player?.loadVideoByPlayerVars === 'function';

  // Report enabled fixes without opening the store or inspecting a video.
  document.addEventListener('oqh-query', () => {
    const raw = window._yt_player;
    const api = players.get(raw);
    const player = getPlayer();
    const starting = document.readyState !== 'complete' || !players.has(raw);
    const waiting = api?.waitingForStore;
    const playerReady = typeof player?.getPlayerResponse === 'function';
    const status = (active, pending) => {
      if (active) return 'Active';
      return starting || pending ? 'Loading' : 'Blocked';
    };
    const writes =
      !!api?.writeHook &&
      api.raw[api.write.key] === api.writeHook &&
      api.raw[api.transaction.key] === api.transactionHook;
    const retry =
      typeof player?.queueOfflineAction === 'function' &&
      ((canRead(api) && api.listRows) || typeof player.updateDownloadState === 'function');
    const repair = writes || canRepair(api);
    const scan = api?.scanHook && api.raw[api.list.key] === api.scanHook;
    const cleanup =
      api?.cursorHook &&
      api.raw[api.cursor.key] === api.cursorHook &&
      api.raw[api.advance.key] === api.advanceHook;
    const onDemand = (installed, used, pending) =>
      installed && used === undefined && !starting && !pending
        ? 'Idle'
        : status(installed && used, installed && pending);
    const fixes = {
      deletion: status(writes || retry, !playerReady || waiting),
      playback: status(
        canRead(api) && canPlay(api, player),
        !playerReady || (waiting && api.media)
      ),
      resume: status(writes),
      buffer: onDemand(
        api?.bufferHook && api.raw[api.register.key] === api.bufferHook,
        api?.bufferId && api.bufferId === watchId() ? true : undefined
      ),
      cpu: onDemand(scan, api?.observing, waiting),
      cleanup: onDemand(cleanup, api?.batching),
      pending: status(repair && api.media, waiting && api.media && api.write),
      order: status(repair, waiting && api.write),
    };
    document.dispatchEvent(new CustomEvent('oqh-status', { detail: JSON.stringify(fixes) }));
  });

  let checked;
  function install() {
    const api = resolvePlayer();
    if (
      !canRepair(api) ||
      checked === api ||
      location.pathname !== '/feed/downloads' ||
      document.readyState !== 'complete'
    )
      return;
    checked = api;
    window.requestIdleCallback(() => {
      if (location.pathname !== '/feed/downloads' || window._yt_player !== api.raw) {
        checked = undefined;
        return;
      }
      api
        .getStore()
        .then(db => db && repair(api, db))
        .catch(() => {});
    });
  }
  document.addEventListener(
    'load',
    event => {
      if (
        event.target?.tagName === 'SCRIPT' &&
        /\/s\/player\/.*\/(?:base|offline)\.js(?:[?#]|$)/.test(event.target.src)
      )
        install();
    },
    true
  );
  window.addEventListener('load', install);
  document.addEventListener('yt-navigate-finish', install);

  const UNDO_DELAY_MS = 20_000;
  const STARTUP_TIMEOUT_MS = 15_000;
  const TRANSFER_COMPLETE = 'TRANSFER_STATE_COMPLETE';
  const getPlayer = () => document.getElementById('movie_player');

  async function connect() {
    const api = resolvePlayer();
    if (!canRead(api)) return;
    const db = await api.getStore();
    if (!db || window._yt_player !== api.raw) return;
    function key(id, type) {
      const encoded = api.encode(id, type);
      const decoded = api.decode(encoded);
      if (decoded.entityId !== id || decoded.entityType !== type) throw Error('Unknown key');
      return encoded;
    }
    function read(id, ...types) {
      if (!api.transaction)
        return Promise.all(types.map(type => api.single(db, key(id, type), type)));
      return api.transact(db, { mode: 'readonly' }, tx =>
        api.all(types.map(type => api.read(tx, key(id, type), type)))
      );
    }
    return { api, db, key, read };
  }

  function watchId() {
    if (location.pathname !== '/watch') return;
    const id = new URL(location.href).searchParams.get('v');
    if (isVideoId(id)) return id;
  }

  let session;
  function reset() {
    session?.unsubscribe?.();
    session?.clearFallback?.();
    session = undefined;
  }

  function isCurrentVideo(state) {
    const { player, video } = state;
    return (
      session === state &&
      watchId() === state.id &&
      player === getPlayer() &&
      player.querySelector('video') === video &&
      !video.paused &&
      !video.ended &&
      !player.classList.contains('ad-showing') &&
      player.getVideoData()?.video_id === state.id
    );
  }

  // Restore the original playable response once if the local startup fails.
  // Never retry on a navigation, a user pause, or an already-offline page.
  function switchSource(state, response, original) {
    const { player, video, id } = state;
    const start = video.currentTime;
    const rate = player.getPlaybackRate();
    if (!Number.isFinite(start) || start < 0) return;
    const args = raw_player_response => ({
      raw_player_response,
      video_id: id,
      start: String(start),
    });
    state.switched = true;
    state.store.api.bufferId = undefined;
    state.unsubscribe?.();
    const clear = () => {
      clearTimeout(timer);
      video.removeEventListener('playing', started);
      player.removeEventListener('onError', failed);
      state.clearFallback = null;
    };
    const started = () => {
      if (!player.getPlayerResponse()?.cotn) return;
      clear();
      if (isCurrentVideo(state) && rate > 0 && player.getPlaybackRate() !== rate)
        player.setPlaybackRate(rate);
    };
    const failed = () => {
      if (!state.clearFallback) return;
      clear();
      if (
        navigator.onLine &&
        session === state &&
        watchId() === id &&
        player === getPlayer() &&
        player.getPlayerResponse()?.cotn === response.cotn &&
        !video.paused
      )
        player.loadVideoByPlayerVars(args(original));
    };
    const timer = setTimeout(clear, STARTUP_TIMEOUT_MS);
    state.clearFallback = clear;
    video.addEventListener('playing', started);
    player.addEventListener('onError', failed);
    player.loadVideoByPlayerVars(args(response));
  }

  async function checkPlayback(state) {
    if (session !== state || state.switched || state.checked) return;
    if (state.busy) {
      state.changed = true;
      return;
    }
    state.busy = true;
    try {
      const store = (state.store ||= await connect());
      if (!store || session !== state) return;
      const { api, db, read, key } = store;
      const id = state.id;
      if (!canPlay(api, state.player)) return;
      if (!state.unsubscribe && typeof db.observe === 'function') {
        const transfer = key(id, 'transfer');
        const status = key(id, 'downloadStatusEntity');
        const policy = key(id, 'offlineVideoPolicy');
        const data = key(id, 'playbackData');
        // Observe just this video's metadata. No stream progress, timer or grid scan.
        state.unsubscribe = db.observe(changes => {
          if (
            changes.transfer?.has(transfer) ||
            changes.downloadStatusEntity?.has(status) ||
            changes.offlineVideoPolicy?.has(policy) ||
            changes.playbackData?.has(data)
          ) {
            state.checked = false;
            if (isCurrentVideo(state)) void checkPlayback(state);
          }
        });
      }
      const [transfer] = await read(id, 'transfer');
      if (transfer?.transferState !== TRANSFER_COMPLETE || !transfer.cotn)
        return rememberUnavailable(state);
      const [status, policy, data, current] = await read(
        id,
        'downloadStatusEntity',
        'offlineVideoPolicy',
        'playbackData',
        'transfer'
      );
      if (
        session !== state ||
        state.changed ||
        (await api.getStore()) !== db ||
        window._yt_player !== api.raw ||
        !isCurrentVideo(state)
      )
        return;
      if (
        current?.transferState !== TRANSFER_COMPLETE ||
        current.cotn !== transfer.cotn ||
        status?.downloadState === USER_DELETED ||
        policy?.action !== 'OFFLINE_VIDEO_POLICY_ACTION_OK' ||
        !(Number(policy.expirationTimestamp) > Date.now() / 1000) ||
        !data?.playerResponseJson
      )
        return rememberUnavailable(state);
      if (api.media?.()?.[id] !== 1) return rememberUnavailable(state, true);
      const original = state.player.getPlayerResponse();
      if (
        !original ||
        original.cotn ||
        original.videoDetails?.videoId !== id ||
        original.playabilityStatus?.status !== 'OK' ||
        original.videoDetails.isLive
      )
        return;
      let saved;
      try {
        saved = JSON.parse(data.playerResponseJson);
      } catch {
        return rememberUnavailable(state);
      }
      if (saved?.videoDetails?.videoId !== id || saved.playabilityStatus?.status !== 'OK')
        return rememberUnavailable(state);
      // Keep the live playhead rather than an older saved position.
      saved.cotn = current.cotn;
      switchSource(state, saved, original);
    } catch {
      // Leave normal playback alone on unsupported APIs or unavailable storage.
    } finally {
      state.busy = false;
      if (state.changed && session === state) {
        state.changed = false;
        state.checked = false;
        void checkPlayback(state);
      }
    }
  }

  // Changes to the media index don't always produce an entity notification.
  // Retry on a later playback event, without a timer or a background poll.
  function rememberUnavailable(state, missingMedia = false) {
    state.checked = true;
    state.retryAt = missingMedia || !state.unsubscribe ? Date.now() + 30_000 : undefined;
  }

  function onPlaybackEvent(event) {
    const id = watchId();
    const player = getPlayer();
    const video = player?.querySelector('video');
    if (
      session &&
      (session.id !== id ||
        session.player !== player ||
        session.video !== video ||
        (session.store && session.store.api.raw !== window._yt_player))
    )
      reset();
    if (!id || !video || (event.target?.tagName === 'VIDEO' && event.target !== video)) return;
    if (session?.switched || session?.busy) return;
    if (session?.checked) {
      if (!session.retryAt || (event.type !== 'offline' && Date.now() < session.retryAt)) return;
      session.checked = false;
    }
    if (
      video.paused ||
      video.ended ||
      player.classList.contains('ad-showing') ||
      player.getVideoData?.()?.video_id !== id ||
      player.getPlayerResponse?.()?.cotn
    )
      return;
    session ||= { id, player, video };
    void checkPlayback(session);
  }
  for (const name of ['yt-navigate-finish', 'loadedmetadata', 'playing', 'waiting'])
    document.addEventListener(name, onPlaybackEvent, true);
  window.addEventListener('pageshow', onPlaybackEvent);
  window.addEventListener('offline', onPlaybackEvent);

  const removals = new Map();
  let removalTimer;
  let removing = false;
  let monitor;

  // The desktop app sends the player an entity key with the video ID in
  // field 2. Read only that field when the player's key helpers are missing.
  function videoFromKey(key) {
    try {
      const bytes = atob(decodeURIComponent(key).replaceAll('-', '+').replaceAll('_', '/'));
      if (bytes.charCodeAt(0) === 18 && bytes.charCodeAt(1) === 11) return bytes.slice(2, 13);
    } catch {
      // Unknown key format. A menu click alone never confirms deletion.
    }
  }

  // Independent of _yt_player. Observe the page's own deletion and Undo
  // requests only while a removal is pending, without changing their results.
  function watchRemovals(player) {
    if (monitor?.player === player) return monitor;
    monitor?.restore();
    const update = player?.updateDownloadState;
    const queue = player?.queueOfflineAction;
    if (typeof update !== 'function' || typeof queue !== 'function') return;
    function onUpdate(key, state) {
      const entry = removals.get(videoFromKey(key));
      if (entry && state !== USER_DELETED) entry.cancelled = true;
      const result = update.apply(this, arguments);
      if (entry && state === USER_DELETED && typeof result?.then === 'function')
        result.then(
          () => {
            entry.confirmed = true;
          },
          () => {
            entry.cancelled = true;
          }
        );
      return result;
    }
    function onQueue(id, type, action) {
      if (id === '!*$_ALL_ENTITIES_!*$') {
        for (const entry of removals.values()) entry.cancelled = true;
      } else {
        const entry = removals.get(id);
        if (
          entry &&
          type === 'mainVideoEntity' &&
          action !== 'OFFLINE_ORCHESTRATION_ACTION_TYPE_REFRESH'
        )
          entry.cancelled = true;
      }
      return queue.apply(this, arguments);
    }
    function restore() {
      if (player.updateDownloadState === onUpdate) player.updateDownloadState = update;
      if (player.queueOfflineAction === onQueue) player.queueOfflineAction = queue;
      monitor = undefined;
    }
    try {
      player.updateDownloadState = onUpdate;
      player.queueOfflineAction = onQueue;
      monitor = { player, restore, onUpdate, onQueue };
      return monitor;
    } catch {
      restore();
    }
  }

  function scheduleRemoval() {
    clearTimeout(removalTimer);
    if (!removals.size) return monitor?.restore();
    if (removing) return;
    const latest = Math.max(...Array.from(removals.values(), x => x.after));
    removalTimer = setTimeout(finishRemovals, Math.max(0, latest - Date.now()));
  }

  document.addEventListener(
    'click',
    event => {
      if (!event.isTrusted || location.pathname !== '/feed/downloads') return;
      const menu = event
        .composedPath()
        .find(el => el.tagName === 'YTD-MENU-SERVICE-ITEM-DOWNLOAD-RENDERER');
      if (!menu || menu.primaryAction !== 'ACTION_REMOVE' || menu.hasSecondaryContent) return;
      const id = menu.data?.serviceEndpoint?.offlineVideoEndpoint?.videoId;
      if (!isVideoId(id)) return;
      const player = getPlayer();
      const entry = {
        player,
        store: connect().catch(() => null),
        after: Date.now() + UNDO_DELAY_MS,
      };
      removals.set(id, entry);
      entry.monitor = watchRemovals(player);
      scheduleRemoval();
    },
    true
  );

  window.addEventListener('pagehide', () => {
    reset();
    removals.clear();
    scheduleRemoval();
  });

  async function stillDeleted(id, initial) {
    const current = await connect();
    if (!current || initial.db !== current.db) return;
    const { api, db, read } = current;
    if (!api.listRows) return;
    const actions = await api.listRows(db, 'offlineOrchestrationActionWrapperEntity');
    if (
      !Array.isArray(actions) ||
      actions.some(
        a =>
          !a?.key ||
          !a.actionProto?.entityKey ||
          a.rootActionId === id ||
          api.decode(a.key).entityId === id ||
          [id, '!*$_ALL_ENTITIES_!*$'].includes(api.decode(a.actionProto.entityKey).entityId)
      )
    )
      return;
    const [transfer, status] = await read(id, 'transfer', 'downloadStatusEntity');
    return (
      transfer?.transferState === TRANSFER_COMPLETE &&
      status?.downloadState === USER_DELETED &&
      (await connect())?.db === db
    );
  }

  async function finishRemoval(id, entry) {
    const { player } = entry;
    if (
      entry.cancelled ||
      document.hidden ||
      location.pathname !== '/feed/downloads' ||
      typeof player?.queueOfflineAction !== 'function'
    )
      return;
    const initial = await entry.store;
    if (initial?.api.listRows) {
      if (!(await stillDeleted(id, initial))) return;
    } else if (
      !entry.confirmed ||
      !monitor ||
      entry.monitor !== monitor ||
      player.updateDownloadState !== monitor.onUpdate ||
      player.queueOfflineAction !== monitor.onQueue
    ) {
      return;
    }
    if (
      entry.cancelled ||
      removals.get(id) !== entry ||
      document.hidden ||
      location.pathname !== '/feed/downloads' ||
      player !== getPlayer() ||
      Array.from(document.querySelectorAll('a#video-title-link[href]')).some(
        a => new URL(a.href).searchParams.get('v') === id && a.getClientRects().length
      )
    )
      return;
    await player.queueOfflineAction(
      id,
      'mainVideoEntity',
      'OFFLINE_ORCHESTRATION_ACTION_TYPE_DELETE',
      { offlineLoggingData: { offlineDeleteReason: 'OFFLINE_DELETE_REASON_USER_INITIATED' } }
    );
  }

  async function finishRemovals() {
    removing = true;
    try {
      for (const [id, entry] of [...removals]) {
        if (Date.now() < entry.after || removals.get(id) !== entry) continue;
        try {
          await finishRemoval(id, entry);
        } catch {
          // One failed request must not block other removals.
        } finally {
          if (removals.get(id) === entry) removals.delete(id);
        }
      }
    } finally {
      removing = false;
      scheduleRemoval();
    }
  }
})();
