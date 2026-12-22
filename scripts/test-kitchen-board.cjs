const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Load the real TypeScript modules with isolated database dependencies. These
// tests never connect to a database or change kitchen orders.
function loadModule(file, mocks = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (name) => {
      if (name in mocks) return mocks[name];
      throw new Error(`Unexpected import in test: ${name}`);
    },
    console: { log() {}, warn() {}, error() {} },
    Promise, Date, Error, Array, Object, JSON, Set, Map,
  }, { filename: file });
  return exports;
}

// Values created inside the sandbox have their own prototypes; copy them into
// this realm before deep comparisons.
const plain = (value) => JSON.parse(JSON.stringify(value));

const errors = loadModule('src/lib/errors/AppError.ts');
const { AppError } = errors;
const statusEnum = loadModule('src/models/enums/KitchenOrderStatus.ts');
const { KitchenOrderStatus } = statusEnum;

// A fake Supabase client that records each query's calls and returns the
// queued response for that query.
function fakeSupabase(responses) {
  const queries = [];
  return {
    queries,
    client: {
      from(table) {
        const query = { table, calls: [] };
        queries.push(query);
        const response = responses.shift() || { data: null, error: null };
        const builder = new Proxy({}, {
          get(_target, name) {
            if (name === 'then') return (resolve, reject) => Promise.resolve(response).then(resolve, reject);
            return (...args) => {
              query.calls.push([name, ...args]);
              return name === 'maybeSingle' || name === 'single' ? Promise.resolve(response) : builder;
            };
          },
        });
        return builder;
      },
    },
  };
}

function loadRepository(responses) {
  const db = fakeSupabase(responses);
  const { KitchenOrderRepository } = loadModule('src/data/repositories/KitchenOrderRepository.ts', {
    '../supabase/client': { supabase: {} },
    '../supabase/server-client': { supabaseAdmin: db.client },
    '@/models/enums/KitchenOrderStatus': statusEnum,
    '@/lib/errors/AppError': errors,
  });
  return { KitchenOrderRepository, queries: db.queries };
}

const callNamed = (query, name) => query.calls.filter((call) => call[0] === name);

// ---------------------------------------------------------------------------
// Repository: one conditional update per status tap
// ---------------------------------------------------------------------------

test('a status tap is one update that only applies if the ticket is still in the expected status', async () => {
  const row = { id: 't1', status: 'ready' };
  const { KitchenOrderRepository, queries } = loadRepository([{ data: row, error: null }]);

  const result = await KitchenOrderRepository.transitionStatus(
    't1', KitchenOrderStatus.PREPARING, KitchenOrderStatus.READY, { preparationNotes: 'extra spicy' }
  );

  assert.equal(result, row);
  assert.equal(queries.length, 1, 'no read before the update');
  const [update] = callNamed(queries[0], 'update');
  assert.equal(update[1].status, 'ready');
  assert.ok(update[1].ready_at, 'ready_at is set');
  assert.equal(update[1].preparation_notes, 'extra spicy');
  assert.deepEqual(plain(callNamed(queries[0], 'eq')), [['eq', 'id', 't1'], ['eq', 'status', 'preparing']]);
});

test('a status tap that did not apply returns null', async () => {
  const { KitchenOrderRepository } = loadRepository([{ data: null, error: null }]);

  const result = await KitchenOrderRepository.transitionStatus(
    't1', KitchenOrderStatus.PENDING, KitchenOrderStatus.PREPARING, { assignedTo: 'cook-1' }
  );

  assert.equal(result, null);
});

test('starting preparation records the cook and start time', async () => {
  const { KitchenOrderRepository, queries } = loadRepository([{ data: { id: 't1' }, error: null }]);

  await KitchenOrderRepository.transitionStatus(
    't1', KitchenOrderStatus.PENDING, KitchenOrderStatus.PREPARING, { assignedTo: 'cook-1' }
  );

  const [update] = callNamed(queries[0], 'update');
  assert.equal(update[1].assigned_to, 'cook-1');
  assert.ok(update[1].started_at);
});

// ---------------------------------------------------------------------------
// KitchenStatus: why a tap did not apply
// ---------------------------------------------------------------------------

function loadKitchenStatus({ transitioned, current }) {
  const calls = { transition: [], getRow: 0 };
  const KitchenOrderRepository = {
    async transitionStatus(...args) { calls.transition.push(args); return transitioned; },
    async getRowById() { calls.getRow++; return current; },
  };
  const { KitchenStatus } = loadModule('src/core/services/kitchen/KitchenStatus.ts', {
    '@/data/repositories/KitchenOrderRepository': { KitchenOrderRepository },
    '@/models/enums/KitchenOrderStatus': statusEnum,
    '@/lib/errors/AppError': errors,
  });
  return { KitchenStatus, calls };
}

test('mark ready makes one call when it applies', async () => {
  const updated = { id: 't1', status: 'ready' };
  const { KitchenStatus, calls } = loadKitchenStatus({ transitioned: updated });

  const result = await KitchenStatus.markReady('t1', 'no onions');

  assert.equal(result, updated);
  assert.equal(calls.getRow, 0);
  assert.deepEqual(plain(calls.transition), [['t1', 'preparing', 'ready', { preparationNotes: 'no onions' }]]);
});

test('a second tablet tapping the same button gets success without changing the ticket', async () => {
  const current = { id: 't1', status: 'ready', ready_at: '2026-12-19T10:00:00Z' };
  const { KitchenStatus } = loadKitchenStatus({ transitioned: null, current });

  const result = await KitchenStatus.markReady('t1');

  assert.equal(result, current, 'returns the existing row; ready_at not overwritten');
});

test('an invalid transition still fails with the current status', async () => {
  const { KitchenStatus } = loadKitchenStatus({ transitioned: null, current: { id: 't1', status: 'pending' } });

  await assert.rejects(KitchenStatus.markServed('t1'), (error) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.message, 'Cannot mark as served. Current status is pending');
    return true;
  });
});

test('a missing ticket is 404', async () => {
  const { KitchenStatus } = loadKitchenStatus({ transitioned: null, current: null });

  await assert.rejects(KitchenStatus.markPreparing('t1', 'cook-1'), (error) => {
    assert.equal(error.statusCode, 404);
    return true;
  });
});

test('each button moves from the right status', async () => {
  const { KitchenStatus, calls } = loadKitchenStatus({ transitioned: { id: 't1' } });

  await KitchenStatus.markPreparing('t1', 'cook-1');
  await KitchenStatus.markReady('t1');
  await KitchenStatus.markServed('t1');

  assert.deepEqual(plain(calls.transition.map((args) => [args[1], args[2]])), [
    ['pending', 'preparing'],
    ['preparing', 'ready'],
    ['ready', 'served'],
  ]);
  assert.equal(calls.transition[0][3].assignedTo, 'cook-1');
});

// ---------------------------------------------------------------------------
// Clear All
// ---------------------------------------------------------------------------

test('clear all completes pending/preparing tickets and deletes cancelled ones, only among the given IDs', async () => {
  const { KitchenOrderRepository, queries } = loadRepository([
    { data: [{ id: 'a' }, { id: 'b' }], error: null },
    { data: [{ id: 'c' }], error: null },
  ]);

  const result = await KitchenOrderRepository.clearBoard('kitchen', ['a', 'b', 'c', 'd']);

  assert.deepEqual(plain(result), { completedIds: ['a', 'b'], removedIds: ['c'] });
  assert.equal(queries.length, 2);

  const [complete, remove] = queries;
  const [update] = callNamed(complete, 'update');
  assert.equal(update[1].status, 'served');
  assert.ok(update[1].served_at);
  assert.deepEqual(plain(callNamed(complete, 'in')), [
    ['in', 'id', ['a', 'b', 'c', 'd']],
    ['in', 'destination', ['kitchen', 'both']],
    ['in', 'status', ['pending', 'preparing']],
  ]);

  assert.equal(callNamed(remove, 'delete').length, 1);
  assert.deepEqual(plain(callNamed(remove, 'in')), [
    ['in', 'id', ['a', 'b', 'c', 'd']],
    ['in', 'destination', ['kitchen', 'both']],
  ]);
  assert.deepEqual(plain(callNamed(remove, 'eq')), [['eq', 'status', 'cancelled']]);
});

test('clear all with nothing on the board makes no query', async () => {
  const { KitchenOrderRepository, queries } = loadRepository([]);

  const result = await KitchenOrderRepository.clearBoard('bartender', []);

  assert.deepEqual(plain(result), { completedIds: [], removedIds: [] });
  assert.equal(queries.length, 0);
});

test('clear all reports a database error', async () => {
  const { KitchenOrderRepository } = loadRepository([
    { data: null, error: { message: 'boom' } },
    { data: [], error: null },
  ]);

  await assert.rejects(KitchenOrderRepository.clearBoard('kitchen', ['a']), /boom/);
});

function loadClearAllRoute() {
  const calls = [];
  const route = loadModule('src/app/api/kitchen/orders/clear-all/route.ts', {
    'next/server': {
      NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) },
    },
    '@/core/services/kitchen/KitchenStatus': {
      KitchenStatus: {
        async clearBoard(destination, ids) {
          calls.push([destination, ids]);
          return { completedIds: ids.slice(0, 1), removedIds: ids.slice(1) };
        },
      },
    },
    '@/lib/errors/AppError': errors,
  });
  const request = (body) => ({ json: async () => body });
  return { route, calls, request };
}

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

test('clear-all endpoint clears the given tickets for the station', async () => {
  const { route, calls, request } = loadClearAllRoute();

  const response = await route.POST(request({ destination: 'bartender', ids: [ID1, ID2] }));

  assert.equal(response.status, 200);
  assert.equal(response.body.count, 2);
  assert.deepEqual(plain(response.body.completed_ids), [ID1]);
  assert.deepEqual(plain(response.body.removed_ids), [ID2]);
  assert.deepEqual(plain(calls), [['bartender', [ID1, ID2]]]);
});

test('clear-all endpoint rejects a bad station or bad IDs without touching the board', async () => {
  const { route, calls, request } = loadClearAllRoute();
  const bad = [
    { destination: 'both', ids: [ID1] },
    { destination: 'kitchen),status.neq.x', ids: [ID1] },
    { destination: 'kitchen' },
    { destination: 'kitchen', ids: ['not-a-uuid'] },
    { destination: 'kitchen', ids: [ID1, 42] },
    { destination: 'kitchen', ids: Array(501).fill(ID1) },
    null,
  ];

  for (const body of bad) {
    const response = await route.POST(request(body));
    assert.equal(response.status, 400, JSON.stringify(body)?.slice(0, 80));
    assert.equal(response.body.success, false);
  }
  assert.equal(calls.length, 0);
});
