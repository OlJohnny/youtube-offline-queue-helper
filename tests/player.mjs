// A small in-memory entity store. Use different export names from YouTube so
// the tests exercise discovery as well as playback and download behavior.
export function playerApi({ db, read, list, write, media }) {
  const open = () => Promise.resolve(db);
  let cached;
  const storage = { get: () => JSON.stringify(media()) };
  const transaction = {
    objectStore: () => ({
      get: key => Promise.resolve(read(key)),
      put: value => Promise.resolve(write(value)),
      index: () => ({ getAll: type => Promise.resolve(list(type)) }),
    }),
  };
  const g = {
    promises: Promise,
    store() {
      cached || (cached = open());
      return cached;
    },
    encode(id, type) {
      if (!type) throw Error('EntityKeyHelperError', { entityType: type });
      return type + ':' + encodeURIComponent(id);
    },
    decode(key) {
      if (typeof key !== 'string') return key;
      const [type, id] = key.split(':');
      if (!type) throw Error('EntityKeyHelperError');
      return { entityType: type, entityId: decodeURIComponent(id) };
    },
    media() {
      return JSON.parse(storage.get('yt-player-lv'));
    },
    async transact(store, options, callback) {
      const result = await callback(transaction);
      store.channel?.postMessage(['EntityStore', 'EntityAssociationStore']);
      return result;
    },
    async read(tx, key, type) {
      const item = await tx.objectStore('EntityStore').get(key);
      if (item?.entityType && item.entityType !== type) throw Error('Incorrect entity type');
      return item;
    },
    readMany(tx, type, ids) {
      if (ids) return g.promises.all(ids.map(id => g.read(tx, id, type)));
      return tx.objectStore('EntityStore').index('entityType').getAll(type);
    },
    single(store, key, type) {
      return g.transact(store, { mode: 'readonly' }, tx => g.read(tx, key, type));
    },
    list(store, type, ids) {
      return g.transact(store, { mode: 'readonly' }, tx => g.readMany(tx, type, ids));
    },
    write(tx, value, type) {
      const row = {
        entityType: type,
        data: value,
        metadata: value.entityMetadata,
      };
      return g.promises.all([tx.objectStore('EntityStore').put(row)]).then(([key]) => key);
    },
  };
  return g;
}
