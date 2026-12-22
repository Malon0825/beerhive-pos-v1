const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { NextRequest, NextResponse } = require('next/server');

// Loads the real TypeScript modules. No server, database or network is used.
const root = path.join(__dirname, '..');
const env = { SUPABASE_SERVICE_ROLE_KEY: 'test-secret', NODE_ENV: 'test' };

function loadModule(file, mocks = {}, globals = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInThisContext(
    `(function (exports, require, process, console, ${Object.keys(globals).join(', ')}) {${outputText}\n})`,
    { filename: file }
  )(
    exports,
    (name) => {
      if (name in mocks) return mocks[name];
      throw new Error(`Unexpected import in test: ${name}`);
    },
    { env },
    { log() {}, warn() {}, error() {} },
    ...Object.values(globals)
  );
  return exports;
}

const token = loadModule('src/lib/auth/sessionToken.ts');
const access = loadModule('src/lib/auth/apiAccess.ts');
const header = loadModule('src/lib/auth/sessionHeader.ts');
const roleEnum = loadModule('src/models/enums/UserRole.ts');
const { middleware } = loadModule('src/middleware.ts', {
  'next/server': { NextResponse },
  '@/lib/utils/roleBasedAccess': loadModule('src/lib/utils/roleBasedAccess.ts', {
    '@/models/enums/UserRole': roleEnum,
  }),
  '@/lib/auth/sessionToken': token,
  '@/lib/auth/apiAccess': access,
  '@/lib/auth/sessionHeader': header,
});

const USER = '11111111-1111-4111-8111-111111111111';

async function call(url, { method = 'GET', roles, cookie, headers = {} } = {}) {
  const cookies = [];
  if (roles) cookies.push(`${token.SESSION_COOKIE}=${await token.createSessionToken(USER, roles)}`);
  if (cookie) cookies.push(cookie);
  return middleware(
    new NextRequest(`http://localhost${url}`, {
      method,
      headers: { ...headers, ...(cookies.length ? { cookie: cookies.join('; ') } : {}) },
    })
  );
}
const passed = (response) => response.headers.get('x-middleware-next') === '1';
const forwardedUser = (response) => response.headers.get('x-middleware-request-x-user-id');

function apiRoutes(dir = path.join(root, 'src/app/api')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return apiRoutes(full);
    if (entry.name !== 'route.ts') return [];
    const url = path
      .relative(path.join(root, 'src/app'), dir)
      .replace(/\\/g, '/')
      .replace(/\[[^\]]+\]/g, USER);
    const methods = [...fs.readFileSync(full, 'utf8').matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)/g)];
    return methods.map((match) => ({ url: `/${url}`, method: match[1] }));
  });
}

test('every API route refuses callers who are not signed in, except the public ones', async () => {
  const routes = apiRoutes();
  assert.ok(routes.length > 87, `found ${routes.length} route methods`);
  const open = [];
  for (const { url, method } of routes) {
    const response = await call(url, { method });
    if (passed(response)) open.push(`${method} ${url}`);
    else {
      assert.equal(response.status, 401, `${method} ${url}`);
      assert.equal(response.headers.get(header.SESSION_REQUIRED_HEADER), '1');
    }
  }
  assert.deepEqual(open.sort(), [
    'GET /api/auth/session',
    'GET /api/cron/inventory-monitor',
    'GET /api/health',
    'POST /api/auth/login',
    'POST /api/auth/logout',
    'POST /api/cron/inventory-monitor',
  ]);
});

test('admins reach every route', async () => {
  for (const { url, method } of apiRoutes()) {
    assert.ok(passed(await call(url, { method, roles: ['admin'] })), `${method} ${url}`);
  }
});

test('a cashier can run the till', async () => {
  for (const [method, url] of [
    ['GET', '/api/products'], ['GET', '/api/categories'], ['GET', '/api/packages'],
    ['GET', `/api/packages/${USER}`], ['GET', `/api/packages/${USER}/availability`],
    ['GET', '/api/happy-hours/active'], ['GET', '/api/settings'], ['GET', '/api/events'],
    ['POST', `/api/events/${USER}/redeem`], ['POST', '/api/orders'], ['PATCH', `/api/orders/${USER}/confirm`],
    ['GET', `/api/orders/${USER}/receipt`], ['POST', `/api/orders/${USER}/void`], ['GET', '/api/tables'],
    ['POST', '/api/order-sessions'], ['POST', `/api/order-sessions/${USER}/close`],
    ['POST', '/api/customers'], ['GET', '/api/customers/search'], ['POST', '/api/current-orders'],
    ['GET', '/api/inventory/low-stock'], ['POST', '/api/inventory/validate-stock'],
    ['GET', '/api/notifications'], ['PATCH', '/api/profile'], ['GET', '/api/tabs/dashboard'],
  ]) {
    assert.ok(passed(await call(url, { method, roles: ['cashier'] })), `${method} ${url}`);
  }
});

test('kitchen, bar and waiter screens keep working for their own staff', async () => {
  for (const role of ['kitchen', 'bartender', 'waiter']) {
    for (const [method, url] of [
      ['GET', '/api/kitchen/orders'], ['PATCH', `/api/kitchen/orders/${USER}/status`],
      ['DELETE', `/api/kitchen/orders/${USER}/delete`], ['POST', '/api/kitchen/orders/clear-all'],
      ['DELETE', '/api/kitchen/orders/clear-cancelled'], ['GET', '/api/waiter/orders'],
    ]) {
      assert.ok(passed(await call(url, { method, roles: [role] })), `${role} ${method} ${url}`);
    }
  }
});

test('management routes refuse other staff', async () => {
  for (const [method, url] of [
    ['GET', '/api/reports/sales'], ['GET', '/api/users'], ['PATCH', `/api/users/${USER}`],
    ['GET', '/api/suppliers'], ['POST', '/api/purchase-orders'], ['POST', '/api/products'],
    ['DELETE', `/api/products/${USER}`], ['PUT', `/api/categories/${USER}`], ['POST', '/api/packages'],
    ['PUT', '/api/settings/tax'], ['POST', '/api/happy-hours'], ['POST', '/api/events'],
  ]) {
    const response = await call(url, { method, roles: ['cashier', 'waiter'] });
    assert.equal(response.status, 403, `${method} ${url}`);
    assert.equal(response.headers.get(header.SESSION_REQUIRED_HEADER), null);
    assert.ok(passed(await call(url, { method, roles: ['manager'] })), `manager ${method} ${url}`);
    assert.ok(passed(await call(url, { method, roles: ['cashier', 'manager'] })), `multi-role ${method} ${url}`);
  }
  for (const url of ['/api/audit-logs', '/api/test-db', '/api/packages/debug']) {
    assert.equal((await call(url, { roles: ['manager'] })).status, 403, url);
  }
});

test('old or made-up login cookies and headers are not accepted', async () => {
  const forged = await call('/api/orders', {
    cookie: `user-id=${USER}; auth-token=x; user-roles=["admin"]`,
    headers: { 'x-user-id': USER, authorization: 'Bearer x' },
  });
  assert.equal(forged.status, 401);
});

test('the handler receives the signed-in user, never the ID the caller sent', async () => {
  const other = '22222222-2222-4222-8222-222222222222';
  const response = await call('/api/orders', { roles: ['cashier'], headers: { 'x-user-id': other } });
  assert.equal(forwardedUser(response), USER);
  const open = await call('/api/health', { headers: { 'x-user-id': other } });
  assert.equal(forwardedUser(open), null);
});

test('differently written paths cannot get around the rules', async () => {
  for (const url of ['/%61pi/orders', '/API/orders', '/api//orders', '/api/orders/']) {
    assert.equal((await call(url)).status, 401, url);
  }
  assert.equal((await call('/api/%72eports/sales', { roles: ['cashier'] })).status, 403);
  for (const url of ['/api/health/../orders', '/api/healthz', '/api/auth/login/x', '/api/auth']) {
    assert.equal((await call(url)).status, 401, url);
  }
});

test('sessions that are altered, expired or signed with another secret are refused', async () => {
  const now = Date.now();
  const good = await token.createSessionToken(USER, ['cashier'], now);
  assert.deepEqual((await token.verifySessionToken(good, now)).roles, ['cashier']);

  const [payload, signature] = good.split('.');
  const admin = Buffer.from(JSON.stringify({ userId: USER, roles: ['admin'], expiresAt: 9e9 })).toString('base64url');
  for (const bad of [`${admin}.${signature}`, `${payload}.AAAA`, payload, `${good}.x`, '.', '%%%.%%%', '']) {
    assert.equal(await token.verifySessionToken(bad, now), null, bad);
  }
  assert.equal(await token.verifySessionToken(good, now + token.SESSION_MAX_AGE_SECONDS * 1000), null);

  env.SUPABASE_SERVICE_ROLE_KEY = 'another-secret';
  assert.equal(await token.verifySessionToken(good, now), null);
  env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret';
});

test('without a signing secret the API stays closed', async () => {
  delete env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    const response = await call('/api/orders');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'AUTH_NOT_CONFIGURED');
  } finally {
    env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret';
  }
});

// --- Recovery on screens left open past the session's end ---

function browser({ signedIn = true, renews = true } = {}) {
  let valid = false;
  const calls = [];
  const window = {
    location: { pathname: '/kitchen', assign: (url) => calls.push(`goto ${url}`) },
    fetch: async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push(`${init.method || 'GET'} ${url}`);
      if (url === '/api/auth/session') {
        valid = renews;
        return new Response('{}', { status: renews ? 200 : 401 });
      }
      if (url === '/api/handler-401') return new Response('{}', { status: 401 });
      return valid
        ? new Response(`{"echo":${init.body || 'null'}}`)
        : new Response('{}', { status: 401, headers: { [header.SESSION_REQUIRED_HEADER]: '1' } });
    },
  };
  const { installApiSessionRecovery } = loadModule(
    'src/lib/auth/apiSessionRecovery.ts',
    {
      '@/data/supabase/client': {
        supabase: { auth: { getSession: async () => ({ data: { session: signedIn ? { access_token: 't' } : null } }) } },
      },
      '@/lib/auth/sessionHeader': header,
    },
    { window }
  );
  installApiSessionRecovery();
  return { window, calls };
}

test('an expired screen renews its session once and repeats the calls', async () => {
  const { window, calls } = browser();
  const [first, second] = await Promise.all([
    window.fetch('/api/orders', { method: 'POST', body: '{"a":1}' }),
    window.fetch('/api/tables'),
  ]);
  assert.deepEqual(await first.json(), { echo: { a: 1 } });
  assert.equal(second.status, 200);
  assert.equal(calls.filter((entry) => entry.includes('/api/auth/session')).length, 1);
  assert.equal(calls.filter((entry) => entry === 'POST /api/orders').length, 2);
});

test('a 401 from a route handler is passed through and never repeated', async () => {
  const { window, calls } = browser();
  assert.equal((await window.fetch('/api/handler-401', { method: 'POST' })).status, 401);
  assert.deepEqual(calls, ['POST /api/handler-401']);
});

test('a screen that cannot renew goes to the login page', async () => {
  for (const options of [{ signedIn: false }, { renews: false }]) {
    const { window, calls } = browser(options);
    assert.equal((await window.fetch('/api/orders')).status, 401);
    assert.equal(calls.at(-1), 'goto /login?reason=session_expired');
    assert.equal(calls.filter((entry) => entry === 'GET /api/orders').length, 1);
  }
});
