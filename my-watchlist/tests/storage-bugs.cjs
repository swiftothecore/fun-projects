/* Deterministic cloud-sync regressions. Uses isolated in-memory storage, DOM,
 * timers and Supabase fixtures; no browser, account or network is accessed.
 * WATCHLIST_APP_ROOT can point to a pre-fix app to verify each reproduction.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.WATCHLIST_APP_ROOT || path.resolve(__dirname, '..');
const tests = [];
const test = (name, run) => tests.push({ name, run });
const copy = (data) => JSON.parse(JSON.stringify(data));
const film = { id: 'local', title: 'Local film', streaming: {} };
const user = { id: 'fixture-user', email: 'test@example.com' };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
function makeApp({ connected = true, pending = false, read } = {}) {
  const storage = new Map(
    Object.entries({
      watchlist_v2: JSON.stringify([film]),
      _sb_url: 'https://fixture.invalid',
      _sb_key: 'fixture-key',
      _sb_email: user.email,
      ...(pending ? { _sb_pending: '1' } : {}),
    })
  );
  const elements = new Map();
  const timers = [];
  const writes = [];
  const signins = [];
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        value: '',
        style: {},
        title: '',
        textContent: '',
        className: '',
        addEventListener() {},
        querySelector() {
          return null;
        },
        appendChild() {},
      });
    return elements.get(id);
  };
  let authStore;
  // The cloud row persists resolved writes, like the real table.
  const cloud = { row: { data: { watchlist: [copy(film)] } } };
  const client = {
    auth: {
      async getSession() {
        return { data: { session: connected ? { user } : null } };
      },
      async signInWithPassword(credentials) {
        signins.push(credentials);
        return { data: { user: { ...user, email: credentials.email } } };
      },
      stopAutoRefresh() {},
    },
    // Like PostgREST: a filtered update only changes a row matching every filter.
    from() {
      const filters = {};
      let pendingUpdate = null;
      const write = (op, row) => {
        const completion = deferred();
        writes.push({ op, row: copy(row), filters: { ...filters }, completion });
        return completion.promise.then((result) => {
          if (result?.error) return result;
          if (op === 'insert' && cloud.row) return { error: { code: '23505', message: 'dup' } };
          const matches =
            op !== 'update' ||
            (cloud.row &&
              Object.entries(filters).every(([k, v]) => k === 'user_id' || (cloud.row[k] ?? null) === v));
          if (!matches) return { data: [], error: null };
          cloud.row = { data: copy(row.data), updated_at: row.updated_at };
          return { data: [{ user_id: user.id }], error: null };
        });
      };
      const query = {
        select() {
          return pendingUpdate ? write('update', pendingUpdate) : this;
        },
        eq(column, value) {
          filters[column] = value;
          return this;
        },
        is(column, value) {
          filters[column] = value;
          return this;
        },
        maybeSingle() {
          return read ? read() : Promise.resolve({ data: cloud.row && copy(cloud.row) });
        },
        update(row) {
          pendingUpdate = row;
          return this;
        },
        insert: (row) => write('insert', row),
        upsert: (row) => write('upsert', row),
      };
      return query;
    },
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    document: {
      getElementById: element,
      createElement: () => element('created'),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: {},
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    setInterval: (fn, delay) => {
      timers.push({ fn, delay, interval: true });
      return timers.length;
    },
    supabase: {
      createClient(url, key, options) {
        authStore = options.auth.storage;
        return client;
      },
    },
    render() {},
    scheduleBackfills() {},
    exitSelectMode() {},
    closeDetail() {},
    closeAddModal() {},
    dismissToast() {},
  });
  context.window = context;
  context.scrollTo = () => {};
  for (const name of ['storage-sync.js', 'state.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, name), 'utf8'), context, { filename: name });
  }
  const run = (code) => vm.runInContext(code, context);
  return {
    context,
    cloud,
    storage,
    timers,
    writes,
    signins,
    element,
    run,
    authStore: () => authStore,
    start: () => run('_sbRun()'),
    edit(title) {
      run(`state.movies[0].title = ${JSON.stringify(title)}; save();`);
    },
    async connect(email = user.email) {
      element('_sb_url_in').value = 'https://fixture.invalid';
      element('_sb_key_in').value = 'fixture-key';
      element('_sb_email_in').value = email;
      element('_sb_pass_in').value = 'fixture-password';
      return element('_sb_save_btn').onclick();
    },
  };
}

test('cloud writes are serialized and queued saves use the newest state', async () => {
  const app = makeApp();
  await app.start();
  app.edit('First edit');
  await settle();
  app.edit('Second edit');
  await settle();
  assert.equal(app.writes.length, 1, 'only one cloud request may be in flight');
  app.writes[0].completion.resolve({});
  await settle();
  assert.equal(app.writes.length, 2);
  assert.equal(app.writes[1].row.data.watchlist[0].title, 'Second edit');
  app.writes[1].completion.resolve({});
  await settle();
  assert.equal(app.storage.has('_sb_pending_watchlist'), false);
});

test('an older save cannot clear the pending marker for a newer edit', async () => {
  const app = makeApp();
  await app.start();
  app.edit('First edit');
  await settle();
  app.edit('Second edit');
  app.writes[0].completion.resolve({});
  await settle();
  assert.equal(app.storage.get('_sb_pending_watchlist'), '1');
  app.writes[1].completion.resolve({});
  await settle();
  assert.equal(app.storage.has('_sb_pending_watchlist'), false);
});

test('manual reconnect preserves pending local edits over older cloud data', async () => {
  const app = makeApp({ connected: false, pending: true });
  await app.start();
  app.run('state.movies[0].title = "Unsynced local edit"');
  const connection = app.connect();
  await settle();
  assert.equal(app.run('state.movies[0].title'), 'Unsynced local edit');
  assert.equal(app.writes.length, 1);
  app.writes[0].completion.resolve({});
  await connection;
});

test('edits made during a manual cloud pull survive its stale response', async () => {
  const pull = deferred();
  let reads = 0;
  const app = makeApp({
    connected: false,
    read: () => (reads++ ? Promise.resolve({ data: copy(app.cloud.row) }) : pull.promise),
  });
  await app.start();
  const connection = app.connect();
  await settle();
  app.edit('Edited while loading');
  await settle();
  app.writes[0].completion.resolve({});
  await settle();
  pull.resolve({ data: { data: { watchlist: [film] } } });
  await settle();
  assert.equal(app.run('state.movies[0].title'), 'Edited while loading');
  for (const write of app.writes) write.completion.resolve({});
  await connection;
});

test('failed initial cloud reads never overwrite a possibly existing remote row', async () => {
  const app = makeApp({ connected: false, read: async () => ({ error: { message: 'Offline' } }) });
  await app.start();
  const connection = app.connect();
  await settle();
  assert.equal(app.writes.length, 0, 'a read error is not an empty remote watchlist');
  await connection;
  assert.match(app.element('_sb_status').textContent, /Could not load/);
});

test('a thrown startup read error retains cloud retries', async () => {
  const app = makeApp({
    read: async () => {
      throw new Error('Offline');
    },
  });
  await assert.doesNotReject(app.start());
  assert(app.timers.some((timer) => timer.interval && timer.delay === 5000));
  assert(app.timers.some((timer) => !timer.interval && timer.delay === 5000));
});

test('a restored session uploads local data when no cloud row exists', async () => {
  const app = makeApp();
  app.cloud.row = null;
  const startup = app.start();
  await settle();
  assert.equal(app.writes.length, 1);
  app.writes[0].completion.resolve({});
  await startup;
  assert.equal(app.writes[0].op, 'insert');
  assert.deepEqual(app.cloud.row.data.watchlist.map((m) => m.id), ['local']);
});

test('changing the configured email authenticates the requested account', async () => {
  const app = makeApp();
  await app.start();
  await app.connect('another@example.com');
  assert.equal(app.signins.length, 1);
  assert.equal(app.signins[0].email, 'another@example.com');
});

test('updated in-memory auth values take precedence when storage writes fail', async () => {
  const app = makeApp();
  await app.start();
  app.storage.set('auth-fixture', 'stale-token');
  app.context.localStorage.setItem = () => {
    throw new Error('Storage full');
  };
  app.authStore().setItem('auth-fixture', 'refreshed-token');
  assert.equal(app.authStore().getItem('auth-fixture'), 'refreshed-token');
});

test('a full shared storage quota is reported once instead of silently keeping an old copy', async () => {
  const app = makeApp();
  await app.start();
  const shown = [];
  app.context.document.getElementById('toastContainer').appendChild = (t) => shown.push(t);
  app.context.localStorage.setItem = () => {
    const e = new Error('The quota has been exceeded.');
    e.name = 'QuotaExceededError';
    throw e;
  };
  app.run("save('normal'); save('normal');");
  assert.equal(shown.length, 1, 'one notice per visit');
  assert.equal(app.run("writeStorage('x', 'y')"), false);
  app.context.localStorage.setItem = () => {
    throw new Error('The operation is insecure.');
  };
  assert.equal(shown.length, 1, 'blocked storage is not reported as full');
});

test('removed auth values cannot reappear when storage removal fails', async () => {
  const app = makeApp();
  await app.start();
  app.storage.set('auth-fixture', 'removed-token');
  app.context.localStorage.removeItem = () => {
    throw new Error('Storage blocked');
  };
  app.authStore().removeItem('auth-fixture');
  assert.equal(app.authStore().getItem('auth-fixture'), null);
});

test('persisted auth values still observe token changes and sign-out in another tab', async () => {
  const app = makeApp();
  await app.start();
  app.authStore().setItem('auth-fixture', 'first-token');
  app.storage.set('auth-fixture', 'other-tab-token');
  assert.equal(app.authStore().getItem('auth-fixture'), 'other-tab-token');
  app.storage.delete('auth-fixture');
  assert.equal(app.authStore().getItem('auth-fixture'), null);
});

async function flush(app) {
  for (let i = 0; i < 10; i++) {
    await settle();
    for (const write of app.writes) write.completion.resolve({});
  }
  await settle();
}

test('a stale tab adding a film keeps a change another device made since', async () => {
  const app = makeApp();
  await app.start();
  // Another device marks the film watched after this tab loaded.
  app.cloud.row = { data: { watchlist: [{ ...film, watched: true }] } };
  app.run(`state.lists.normal.push({ id: 'new', title: 'New film', streaming: {} }); save();`);
  await flush(app);
  const saved = app.cloud.row.data.watchlist;
  assert.deepEqual(
    saved.map((m) => m.id),
    ['local', 'new']
  );
  assert.equal(saved[0].watched, true, 'the other device\'s change must survive');
  assert.equal(app.run('state.lists.normal[0].watched'), true, 'and show in this tab');
});

test('films deleted on another device are not resurrected by a stale tab', async () => {
  const app = makeApp();
  await app.start();
  app.cloud.row = { data: { watchlist: [] } };
  app.run(`state.lists.normal.push({ id: 'new', title: 'New film', streaming: {} }); save();`);
  await flush(app);
  assert.deepEqual(
    app.cloud.row.data.watchlist.map((m) => m.id),
    ['new']
  );
});

test('both devices editing different fields of one film keep both edits', async () => {
  const app = makeApp();
  await app.start();
  app.cloud.row = { data: { watchlist: [{ ...film, watched: true }] } };
  app.edit('Renamed here');
  await flush(app);
  const saved = app.cloud.row.data.watchlist[0];
  assert.equal(saved.watched, true);
  assert.equal(saved.title, 'Renamed here');
});

test('a save racing another device\'s write re-merges instead of overwriting it', async () => {
  const app = makeApp();
  app.cloud.row = {
    data: { watchlist: [{ ...film, watchingSoon: true }] },
    updated_at: '2026-11-30T00:00:00.000Z',
  };
  await app.start();
  // This device takes the film off Watching Soon; its write is in flight...
  app.run('state.lists.normal[0].watchingSoon = false; save();');
  await settle();
  assert.equal(app.writes.length, 1);
  // ...when another device, which read the same version, adds a film first.
  app.cloud.row = {
    data: {
      watchlist: [
        { ...film, watchingSoon: true },
        { id: 'other', title: 'Other film', streaming: {}, watchingSoon: true },
      ],
    },
    updated_at: '2026-11-30T00:00:01.000Z',
  };
  await flush(app);
  const saved = app.cloud.row.data.watchlist;
  assert.deepEqual(saved.map((m) => m.id), ['local', 'other'], 'the other device\'s film survives');
  assert.equal(saved[0].watchingSoon, false, 'the removal is not undone');
  assert.equal(saved[1].watchingSoon, true);
  assert.equal(app.run('state.lists.normal.length'), 2, 'and this tab shows the merge');
  assert.equal(app.storage.has('_sb_pending_watchlist'), false);
});

test('a version check that can never match still saves after retrying', async () => {
  const app = makeApp({
    read: async () => ({ data: { ...copy(app.cloud.row), updated_at: 'unmatchable' } }),
  });
  await app.start();
  app.edit('Saved anyway');
  await flush(app);
  assert.equal(app.cloud.row.data.watchlist[0].title, 'Saved anyway');
  assert.equal(app.writes.at(-1).op, 'upsert');
  assert.equal(app.storage.has('_sb_pending_watchlist'), false);
});

test('returning to a pinned tab pulls changes from other devices', async () => {
  const app = makeApp();
  const listeners = [];
  app.context.document.addEventListener = (type, fn) => listeners.push({ type, fn });
  app.context.addEventListener = (type, fn) => listeners.push({ type, fn });
  await app.start();
  app.cloud.row = { data: { watchlist: [{ ...film, watched: true }] } };
  const focus = listeners.find((l) => l.type === 'focus');
  assert(focus, 'focus listener registered');
  await focus.fn();
  await settle();
  assert.equal(app.run('state.lists.normal[0].watched'), true);
  assert.equal(app.writes.length, 0, 'a pure refresh does not write');
});

(async () => {
  let failures = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      console.log('PASS ' + name);
    } catch (error) {
      failures++;
      console.error('FAIL ' + name + ' — ' + error.message);
    }
  }
  console.log(`${tests.length - failures}/${tests.length} storage regressions passed`);
  if (failures) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
