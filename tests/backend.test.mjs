// Backend regression suite — run ONLY against a local test server, never production:
//   PORT=5000 JWT_SECRET=<32+ chars> DATABASE_URL=<test db> node server/index.js
//   node tests/backend.test.mjs
// Needs a test admin admin@example.com / adminpass1 and an 'Appliances' category in the test database.
// Backend hardening: one order per Idempotency-Key, health checks, request ids. node backend-test.mjs
const BASE = 'http://localhost:5000';
const API = `${BASE}/api`;
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? `  (${x})` : ''}`); };
let ipN = 0;
let r;
const call = async (method, path, { body, key, cookie, headers = {} } = {}) => {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${++ipN}`, ...(key && { 'Idempotency-Key': key }), ...(cookie && { Cookie: `chari_session=${cookie}` }), ...headers },
    body: method === 'GET' ? undefined : body && JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})), cookie: (res.headers.get('set-cookie') || '').match(/chari_session=([^;]+)/)?.[1] };
};
const admin = (await call('POST', '/auth/login', { body: { email: 'admin@example.com', password: 'adminpass1' } })).cookie;
const pid = (await call('POST', '/products', { cookie: admin, body: { name: 'Idem Kettle', category: 'Appliances', price: 100, image: 'https://images.unsplash.com/p', gallery: ['https://images.unsplash.com/p'], description: 'k' } })).body.data?.id;
const order = (extra = {}) => ({ customerName: 'Ama', phone: '0244111222', deliveryMethodId: 'sea_freight', paymentMethod: 'MoMo', items: [{ id: pid, qty: 1 }], ...extra });
const orderCount = async () => (await call('GET', '/orders', { cookie: admin })).body.data?.length ?? -1;
const key = () => crypto.randomUUID().replace(/-/g, '');

// ---- Idempotency ----
const before = await orderCount();
const k1 = key();
const first = await call('POST', '/orders', { key: k1, body: order() });
check('first "Place order" creates the order (201 + Location)', first.status === 201 && first.headers.get('location') === `/api/orders/${first.body.data?.orderCode}`, first.headers.get('location'));
const again = await call('POST', '/orders', { key: k1, body: order() });
check('sending it again returns the same order, not a new one', again.status === 201 && again.body.data?.orderCode === first.body.data?.orderCode && again.headers.get('idempotent-replayed') === 'true', `${again.status} ${again.body.data?.orderCode}`);
check('…and only one order exists', (await orderCount()) === before + 1);

r = await call('POST', '/orders', { key: k1, body: order({ items: [{ id: pid, qty: 2 }] }) });
check('same key for a different order → 422', r.status === 422, r.body.error);

const k2 = key();
const burst = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/orders', { key: k2, body: order({ customerName: 'Burst' }) })));
const codes = new Set(burst.filter((b) => b.status === 201).map((b) => b.body.data.orderCode));
check('5 taps at once → exactly one order', codes.size === 1 && burst.every((b) => [201, 409].includes(b.status)), burst.map((b) => b.status).join(','));
check('…the extra taps got 409 "still being placed" with Retry-After or the same order back', burst.filter((b) => b.status === 409).every((b) => b.headers.get('retry-after')));
check('…and the shop has exactly 2 new orders so far', (await orderCount()) === before + 2);

r = await call('POST', '/orders', { key: 'short', body: order() });
check('a malformed key is refused (400)', r.status === 400);

const k3 = key();
r = await call('POST', '/orders', { key: k3, body: order({ items: [{ id: 'no-such-product', qty: 1 }] }) });
check('a refused order frees its key…', r.status === 400, r.body.error);
r = await call('POST', '/orders', { key: k3, body: order() });
check('…so the corrected order goes through with the same key', r.status === 201, r.body.error);

r = await call('POST', '/orders', { body: order({ customerName: 'No key' }) });
check('orders without a key still work (older checkouts)', r.status === 201);

// ---- Health ----
r = await call('GET', '/health/live');
check('live check answers without touching the database', r.status === 200 && r.body.status === 'ok');
r = await call('GET', '/health/ready');
check('ready check confirms the database', r.status === 200 && r.body.status === 'ready');
r = await call('GET', '/health');
check('old health check unchanged', r.status === 200 && r.body.status === 'healthy');

// ---- Request ids and unknown routes ----
r = await call('GET', '/products');
check('every reply carries an X-Request-Id', /^[0-9a-f-]{36}$/.test(r.headers.get('x-request-id') || ''), r.headers.get('x-request-id'));
r = await call('GET', '/products', { headers: { 'X-Request-Id': 'support-ticket-12345' } });
check('a caller-supplied request id is echoed back', r.headers.get('x-request-id') === 'support-ticket-12345');
r = await call('GET', '/products', { headers: { 'X-Request-Id': '<script>alert(1)</script>' } });
check('a junk request id is replaced, not echoed', r.headers.get('x-request-id') !== '<script>alert(1)</script>');
r = await call('GET', '/no-such-endpoint');
check('unknown API address → JSON 404 with the request id', r.status === 404 && r.body.success === false && Boolean(r.body.request_id));
const broken = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"broken' });
check('even a broken request gets a request id', Boolean(broken.headers.get('x-request-id')) && broken.status === 400);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
