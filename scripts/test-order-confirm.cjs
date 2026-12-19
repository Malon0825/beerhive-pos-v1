const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Load the real TypeScript modules with isolated database dependencies. These
// tests never connect to a database or change orders/inventory.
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
    setTimeout, clearTimeout, Promise, Map, Set, Date, Math, Error, Array, JSON,
  }, { filename: file });
  return exports;
}

// Values created inside the sandbox have their own Array/Object prototypes;
// copy them into this realm before deep comparisons.
const plain = (value) => JSON.parse(JSON.stringify(value));

const errors = loadModule('src/lib/errors/AppError.ts');
const { AppError } = errors;
const orderStatus = loadModule('src/models/enums/OrderStatus.ts');
const customerTier = loadModule('src/models/enums/CustomerTier.ts');
const orderCalculation = loadModule('src/core/services/orders/OrderCalculation.ts', {
  '@/lib/errors/AppError': errors,
});

// ---------------------------------------------------------------------------
// OrderService.confirmOrder
// ---------------------------------------------------------------------------

function loadOrderService({ rpcResult, rpcError, order, routeError }) {
  const calls = { confirm: [], getById: 0, route: [] };
  const OrderRepository = {
    async confirmAtomically(orderId, userId) {
      calls.confirm.push([orderId, userId]);
      if (rpcError) throw rpcError;
      return rpcResult;
    },
    async getById() {
      calls.getById++;
      return order;
    },
  };
  const KitchenRouting = {
    async routeOrder(orderId, items) {
      calls.route.push([orderId, items]);
      if (routeError) throw routeError;
    },
  };
  const { OrderService } = loadModule('src/core/services/orders/OrderService.ts', {
    '@/data/repositories/OrderRepository': { OrderRepository },
    '@/models/enums/OrderStatus': orderStatus,
    '@/core/services/kitchen/KitchenRouting': { KitchenRouting },
    '@/lib/errors/AppError': errors,
  });
  return { OrderService, calls };
}

const confirmedOrder = {
  id: 'order-1',
  status: 'confirmed',
  order_items: [{ id: 'item-1', product_id: 'beer', quantity: 2 }],
};

test('confirm makes one atomic call, then loads and routes the order once', async () => {
  const { OrderService, calls } = loadOrderService({
    rpcResult: { success: true, already_confirmed: false, stock_products_adjusted: 1 },
    order: confirmedOrder,
  });

  const result = await OrderService.confirmOrder('order-1', 'user-1');

  assert.deepEqual(calls.confirm, [['order-1', 'user-1']]);
  assert.equal(calls.getById, 1);
  assert.equal(calls.route.length, 1);
  assert.equal(calls.route[0][1], confirmedOrder.order_items);
  assert.equal(result.order, confirmedOrder);
  assert.equal(result.kitchenRouted, true);
  assert.equal(result.alreadyConfirmed, false);
});

test('a second confirm (double tap or retry) never routes to the kitchen again', async () => {
  const { OrderService, calls } = loadOrderService({
    rpcResult: { success: true, already_confirmed: true, stock_products_adjusted: 0 },
    order: confirmedOrder,
  });

  const result = await OrderService.confirmOrder('order-1', 'user-1');

  assert.equal(calls.route.length, 0);
  assert.equal(result.alreadyConfirmed, true);
});

test('a kitchen routing failure is reported, not hidden and not thrown', async () => {
  const { OrderService } = loadOrderService({
    rpcResult: { success: true, already_confirmed: false, stock_products_adjusted: 1 },
    order: confirmedOrder,
    routeError: new Error('insert failed'),
  });

  const result = await OrderService.confirmOrder('order-1', 'user-1');

  assert.equal(result.kitchenRouted, false);
  assert.equal(result.alreadyConfirmed, false);
});

test('a rejected confirmation (e.g. not enough stock) keeps its message and status', async () => {
  const shortage = new AppError('Insufficient stock to confirm order: Beer (available 1, required 2)', 400);
  const { OrderService, calls } = loadOrderService({ rpcError: shortage, order: confirmedOrder });

  await assert.rejects(OrderService.confirmOrder('order-1', 'user-1'), (error) => {
    assert.equal(error, shortage);
    return true;
  });
  assert.equal(calls.getById, 0);
  assert.equal(calls.route.length, 0);
});

// ---------------------------------------------------------------------------
// OrderRepository.confirmAtomically: database errors -> HTTP status
// ---------------------------------------------------------------------------

function loadOrderRepository(rpcResponse) {
  const rpcCalls = [];
  const supabaseAdmin = {
    async rpc(name, args) {
      rpcCalls.push([name, args]);
      return rpcResponse;
    },
  };
  const { OrderRepository } = loadModule('src/data/repositories/OrderRepository.ts', {
    '../supabase/client': { supabase: {} },
    '../supabase/server-client': { supabaseAdmin },
    '@/models/enums/OrderStatus': orderStatus,
    '@/lib/errors/AppError': errors,
  });
  return { OrderRepository, rpcCalls };
}

test('confirmAtomically calls confirm_order_atomic with the order and user', async () => {
  const { OrderRepository, rpcCalls } = loadOrderRepository({
    data: { success: true, already_confirmed: false },
    error: null,
  });

  const result = await OrderRepository.confirmAtomically('order-1', 'user-1');

  assert.deepEqual(plain(rpcCalls), [['confirm_order_atomic', { p_order_id: 'order-1', p_performed_by: 'user-1' }]]);
  assert.equal(result.already_confirmed, false);
});

test('confirmAtomically maps database errors to clear HTTP statuses', async () => {
  const cases = [
    [{ code: 'PGRST202', message: 'Could not find the function public.confirm_order_atomic' }, 503],
    [{ code: 'P0001', message: 'Insufficient stock to confirm order: Beer (available 0, required 1)' }, 400],
    [{ code: 'P0001', message: 'Cannot confirm order with status: completed' }, 400],
    [{ code: 'P0002', message: 'Order not found' }, 404],
    [{ code: '08006', message: 'connection failure' }, 500],
  ];

  for (const [error, status] of cases) {
    const { OrderRepository } = loadOrderRepository({ data: null, error });
    await assert.rejects(OrderRepository.confirmAtomically('order-1', 'user-1'), (thrown) => {
      assert.equal(thrown.statusCode, status, error.message);
      return true;
    });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders with payment: a failed confirmation must not report success
// ---------------------------------------------------------------------------

function loadOrdersRoute({ confirm, currentStatus }) {
  const calls = { voided: [], released: [], confirm: 0 };
  const createdOrder = { id: 'order-9', table_id: 'table-3', session_id: null, status: 'pending' };
  const OrderRepository = {
    async getById() { return { ...createdOrder, status: currentStatus }; },
    async void(id, by, reason) { calls.voided.push({ id, by, reason }); },
  };
  const mocks = {
    'next/server': {
      NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) },
    },
    '@/core/use-cases/orders/CreateOrder': { CreateOrder: { execute: async () => createdOrder } },
    '@/data/repositories/OrderRepository': { OrderRepository },
    '@/data/repositories/UserRepository': {
      UserRepository: { getDefaultPOSUser: async () => ({ id: 'pos-user', username: 'pos' }) },
    },
    '@/lib/errors/AppError': errors,
    '@/core/services/orders/OrderService': {
      OrderService: {
        async confirmOrder() { calls.confirm++; return confirm(); },
      },
    },
    '@/data/repositories/TableRepository': {
      TableRepository: { async releaseTable(id) { calls.released.push(id); } },
    },
  };
  const route = loadModule('src/app/api/orders/route.ts', mocks);
  const request = {
    json: async () => ({ items: [{ product_id: 'beer', quantity: 1 }], payment_method: 'cash' }),
    headers: { get: () => null },
  };
  return { route, request, calls, createdOrder };
}

test('paid POS order that is sent to the kitchen returns 201 with the confirmed order', async () => {
  const order = { id: 'order-9', status: 'confirmed' };
  const { route, request, calls } = loadOrdersRoute({
    confirm: async () => ({ order, kitchenRouted: true, alreadyConfirmed: false }),
    currentStatus: 'confirmed',
  });

  const response = await route.POST(request);

  assert.equal(response.status, 201);
  assert.equal(response.body.success, true);
  assert.equal(response.body.data, order);
  assert.equal(response.body.kitchen_routed, true);
  assert.equal(calls.voided.length, 0);
});

test('paid POS order that cannot be confirmed fails, is voided and frees its table', async () => {
  const { route, request, calls } = loadOrdersRoute({
    confirm: async () => { throw new AppError('Insufficient stock to confirm order: Beer (available 0, required 1)', 400); },
    currentStatus: 'pending',
  });

  const response = await route.POST(request);

  assert.equal(response.status, 400);
  assert.equal(response.body.success, false);
  assert.match(response.body.error, /Insufficient stock/);
  assert.equal(calls.voided.length, 1);
  assert.equal(calls.voided[0].id, 'order-9');
  assert.match(calls.voided[0].reason, /Auto-confirm failed/);
  assert.deepEqual(calls.released, ['table-3']);
});

test('an order the database did confirm is never voided, even if a later step failed', async () => {
  const { route, request, calls } = loadOrdersRoute({
    confirm: async () => { throw new Error('reload failed'); },
    currentStatus: 'confirmed',
  });

  const response = await route.POST(request);

  assert.equal(response.status, 201);
  assert.equal(response.body.success, true);
  assert.equal(response.body.kitchen_routed, false);
  assert.equal(calls.voided.length, 0);
});

test('a kitchen routing failure on a paid POS order is returned to the caller', async () => {
  const { route, request } = loadOrdersRoute({
    confirm: async () => ({ order: { id: 'order-9' }, kitchenRouted: false, alreadyConfirmed: false }),
    currentStatus: 'confirmed',
  });

  const response = await route.POST(request);

  assert.equal(response.status, 201);
  assert.equal(response.body.kitchen_routed, false);
  assert.match(response.body.message, /could not be sent to the kitchen/);
});

// ---------------------------------------------------------------------------
// CreateOrder: one query per kind of data, not per item
// ---------------------------------------------------------------------------

function loadCreateOrder({ stockValid = true, missingProduct = false } = {}) {
  const calls = {
    productsByIds: [], packagesByIds: [], productById: 0, packageById: 0,
    happyHours: 0, priceArgs: [], stockChecks: 0, created: null, assign: 0, visit: 0,
  };
  const products = [
    { id: 'beer', name: 'Beer', base_price: 100, vip_price: 90 },
    { id: 'fries', name: 'Fries', base_price: 80, vip_price: null },
  ].filter((product) => !(missingProduct && product.id === 'fries'));
  const happyHours = [{ id: 'hh-1' }];

  const mocks = {
    '@/data/repositories/OrderRepository': {
      OrderRepository: {
        async create(orderData, items) { calls.created = { orderData, items }; return { id: 'order-1' }; },
        async getById() { return { id: 'order-1', status: 'pending' }; },
      },
    },
    '@/data/repositories/CustomerRepository': {
      CustomerRepository: {
        async getById(id) { return id === 'vip' ? { id: 'vip', tier: 'vip_gold' } : null; },
        async updateVisitInfo() { calls.visit++; },
      },
    },
    '@/data/repositories/TableRepository': {
      TableRepository: {
        async getById(id) { return id === 'table-1' ? { id: 'table-1', table_number: 1 } : null; },
        async assignOrder() { calls.assign++; return { id: 'table-1' }; },
      },
    },
    '@/data/repositories/ProductRepository': {
      ProductRepository: {
        async getByIds(ids) { calls.productsByIds.push(ids); return products; },
        async getById() { calls.productById++; return null; },
      },
    },
    '@/data/repositories/PackageRepository': {
      PackageRepository: {
        async getByIds(ids) {
          calls.packagesByIds.push(ids);
          return [{ id: 'bucket', name: 'Beer Bucket', base_price: 500, vip_price: 450 }];
        },
        async getById() { calls.packageById++; return null; },
      },
    },
    '@/core/services/orders/OrderService': {
      OrderService: { validateOrder: () => ({ isValid: true, errors: [] }) },
    },
    '@/core/services/orders/OrderCalculation': orderCalculation,
    '@/core/services/pricing/PricingService': {
      PricingService: {
        async getActiveHappyHourPricing() { calls.happyHours++; return happyHours; },
        async getProductPrice(product, customer, quantity, activeHappyHours) {
          calls.priceArgs.push(activeHappyHours);
          return { unitPrice: product.base_price, isVIPPrice: false };
        },
      },
    },
    '@/core/services/inventory/StockValidationService': {
      StockValidationService: {
        async validateOrderStock(items) {
          calls.stockChecks++;
          return stockValid
            ? { valid: true, unavailableItems: [], warnings: [] }
            : {
                valid: false,
                unavailableItems: [{ productId: 'beer', productName: 'Beer', requested: 3, available: 1 }],
                warnings: [],
              };
        },
      },
    },
    '@/lib/errors/AppError': errors,
    '@/data/supabase/server-client': { supabaseAdmin: {} },
  };
  const { CreateOrder } = loadModule('src/core/use-cases/orders/CreateOrder.ts', mocks);
  return { CreateOrder, calls, happyHours };
}

const orderDto = () => ({
  customer_id: 'vip',
  table_id: 'table-1',
  items: [
    { product_id: 'beer', quantity: 2 },
    { product_id: 'fries', quantity: 1 },
    { product_id: 'beer', quantity: 1 },
    { package_id: 'bucket', quantity: 1 },
  ],
});

test('order creation loads products, packages and happy hours once for all items', async () => {
  const { CreateOrder, calls, happyHours } = loadCreateOrder();

  await CreateOrder.execute(orderDto(), 'cashier-1');

  assert.equal(calls.stockChecks, 1);
  assert.equal(calls.productsByIds.length, 1);
  assert.deepEqual(plain(calls.productsByIds[0]), ['beer', 'fries', 'beer']);
  assert.equal(calls.packagesByIds.length, 1);
  assert.equal(calls.productById, 0, 'no per-item product queries');
  assert.equal(calls.packageById, 0, 'no per-item package queries');
  assert.equal(calls.happyHours, 1);
  assert.equal(calls.priceArgs.length, 3);
  assert.ok(calls.priceArgs.every((arg) => arg === happyHours), 'every price uses the preloaded happy hours');
  assert.equal(calls.assign, 1);
  assert.equal(calls.visit, 1);
});

test('order creation keeps item order, names, prices and VIP package pricing', async () => {
  const { CreateOrder, calls } = loadCreateOrder();

  await CreateOrder.execute(orderDto(), 'cashier-1');

  const items = calls.created.items;
  assert.deepEqual(plain(items.map((item) => item.item_name)), ['Beer', 'Fries', 'Beer', 'Beer Bucket']);
  assert.deepEqual(plain(items.map((item) => item.unit_price)), [100, 80, 100, 450]);
  assert.equal(items[3].is_vip_price, true);
  assert.equal(calls.created.orderData.customer_id, 'vip');
  assert.equal(calls.created.orderData.table_id, 'table-1');
});

test('unknown customer and table are dropped, as before', async () => {
  const { CreateOrder, calls } = loadCreateOrder();
  const dto = { ...orderDto(), customer_id: 'nobody', table_id: 'no-table' };

  await CreateOrder.execute(dto, 'cashier-1');

  assert.equal(calls.created.orderData.customer_id, null);
  assert.equal(calls.created.orderData.table_id, null);
  assert.equal(calls.assign, 0);
  assert.equal(calls.visit, 0);
});

test('insufficient drink stock blocks creation before anything is written', async () => {
  const { CreateOrder, calls } = loadCreateOrder({ stockValid: false });

  await assert.rejects(CreateOrder.execute(orderDto(), 'cashier-1'), /Insufficient stock: Beer/);
  assert.equal(calls.created, null);
});

test('an unknown product still fails with 404', async () => {
  const { CreateOrder, calls } = loadCreateOrder({ missingProduct: true });

  await assert.rejects(CreateOrder.execute(orderDto(), 'cashier-1'), (error) => {
    assert.equal(error.statusCode, 404);
    return true;
  });
  assert.equal(calls.created, null);
});

// ---------------------------------------------------------------------------
// StockValidationService.validateOrderStock: one query, same food/drink rules
// ---------------------------------------------------------------------------

function loadStockValidation(rows) {
  const queries = [];
  const supabaseAdmin = {
    from(table) {
      const query = { table, filters: [] };
      queries.push(query);
      return {
        select() { return this; },
        in(column, values) { query.filters.push([column, values]); return Promise.resolve({ data: rows, error: null }); },
      };
    },
  };
  const { StockValidationService } = loadModule('src/core/services/inventory/StockValidationService.ts', {
    '@/data/supabase/server-client': { supabaseAdmin },
    '@/lib/errors/AppError': errors,
  });
  return { StockValidationService, queries };
}

test('stock validation reads all products in one query and keeps drink/food rules', async () => {
  const { StockValidationService, queries } = loadStockValidation([
    { id: 'beer', name: 'Beer', current_stock: 2, is_active: true, category: { name: 'Beer' } },
    { id: 'fries', name: 'Fries', current_stock: 0, is_active: true, category: { name: 'Snacks' } },
  ]);

  const result = await StockValidationService.validateOrderStock([
    { product_id: 'beer', quantity: 2 },
    { product_id: 'fries', quantity: 1 },
    { product_id: 'beer', quantity: 1 },
  ]);

  assert.equal(queries.length, 1);
  assert.deepEqual(plain(queries[0].filters), [['id', ['beer', 'fries']]]);
  assert.equal(result.valid, false, 'beer total 3 > stock 2');
  assert.deepEqual(plain(result.unavailableItems.map((item) => [item.productId, item.requested])), [['beer', 3]]);
  assert.deepEqual(plain(result.warnings.map((item) => item.productId)), ['fries'], 'food at 0 stock is allowed with a warning');
});

test('stock validation still reports an unknown product as 404', async () => {
  const { StockValidationService } = loadStockValidation([]);

  await assert.rejects(
    StockValidationService.validateOrderStock([{ product_id: 'ghost', quantity: 1 }]),
    (error) => { assert.equal(error.statusCode, 404); return true; }
  );
});

// ---------------------------------------------------------------------------
// PricingService: preloaded happy hours give the same price without a query
// ---------------------------------------------------------------------------

test('happy hour pricing with preloaded happy hours makes no query and keeps the rules', async () => {
  const supabase = { from() { throw new Error('must not query'); } };
  const { PricingService } = loadModule('src/core/services/pricing/PricingService.ts', {
    '@/models/enums/CustomerTier': customerTier,
    '@/data/supabase/client': { supabase },
    '@/lib/errors/AppError': errors,
  });
  const allDays = [1, 2, 3, 4, 5, 6, 7];
  const happyHours = [{ days_of_week: allDays, happy_hour_products: [{ product_id: 'beer', custom_price: 70 }] }];
  const beer = { id: 'beer', base_price: 100, vip_price: 90 };
  const vip = { tier: customerTier.CustomerTier.VIP_GOLD };

  const happy = await PricingService.getProductPrice(beer, vip, 2, happyHours);
  assert.equal(happy.unitPrice, 70);
  assert.equal(happy.isHappyHourPrice, true);
  assert.equal(happy.isVIPPrice, false);

  const noHappyHour = await PricingService.getProductPrice(beer, vip, 1, []);
  assert.equal(noHappyHour.unitPrice, 90);
  assert.equal(noHappyHour.isVIPPrice, true);

  const otherDay = [{ days_of_week: [], happy_hour_products: [{ product_id: 'beer', custom_price: 70 }] }];
  assert.equal(PricingService.findHappyHourPrice(otherDay, 'beer'), null);
});
