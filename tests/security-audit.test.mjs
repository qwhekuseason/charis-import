// Security regression suite — run ONLY against a local test server, never production:
//   TRUST_CF_CONNECTING_IP=true PORT=5000 JWT_SECRET=<32+ chars> DATABASE_URL=<test db> node server/index.js
//   node tests/security-audit.test.mjs
// Needs a test admin admin@example.com / adminpass1 and an 'Appliances' category in the test database.
// Full defensive security suite (local test server only — never production).
// Run the server with TRUST_CF_CONNECTING_IP=true so visitor addresses come from CF-Connecting-IP, like on Render.
const BASE = 'http://localhost:5000';
const API = `${BASE}/api`;
let pass = 0, fail = 0;
const failures = [];
const check = (n, ok, x = '') => { ok ? pass++ : (fail++, failures.push(n)); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? `  (${x})` : ''}`); };
let ipSeq = 0;
const freshIp = () => `198.51.100.${++ipSeq}`;
const call = async (method, path, { body, cookie, origin, ip, xff, raw, contentType } = {}) => {
  const headers = { 'Content-Type': contentType || 'application/json', 'CF-Connecting-IP': ip || freshIp() };
  if (cookie) headers.Cookie = `chari_session=${cookie}`;
  if (origin) headers.Origin = origin;
  if (xff) headers['X-Forwarded-For'] = xff;
  const res = await fetch(API + path, { method, headers, body: ['GET', 'HEAD'].includes(method) ? undefined : raw ?? (body && JSON.stringify(body)) });
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, body: json, cookie: (res.headers.get('set-cookie') || '').match(/chari_session=([^;]+)/)?.[1] };
};

// ---- Accounts: admin, Ama, Kofi ----
const admin = (await call('POST', '/auth/login', { body: { email: 'admin@example.com', password: 'adminpass1' } })).cookie;
const reg = async (name) => call('POST', '/auth/register', { body: { name, email: `${name.toLowerCase()}${Date.now()}@example.com`, password: `${name}pass123`, role: 'ADMIN', creditBalance: 9999, tokenVersion: 7 } });
const amaReg = await reg('Ama');
const kofiReg = await reg('Kofi');
const ama = amaReg.cookie; const kofi = kofiReg.cookie;
check('setup: admin + two customers signed in', Boolean(admin && ama && kofi));

// ===== API3 / mass assignment =====
check('sign-up ignores role: "ADMIN"', amaReg.status === 201 && amaReg.body.user?.role !== 'ADMIN', amaReg.body.user?.role);
let r = await call('GET', '/referrals/me', { cookie: ama });
check('sign-up ignores creditBalance', (r.body.data?.creditBalance ?? r.body.creditBalance ?? 0) === 0, JSON.stringify(r.body).slice(0, 80));
r = await call('PUT', '/auth/profile', { cookie: ama, body: { name: 'Ama O', role: 'ADMIN', email: 'admin@example.com', creditBalance: 500, tokenVersion: 0 } });
check('profile update ignores role / email / credit', r.status === 200 && r.body.user.role !== 'ADMIN' && r.body.user.email !== 'admin@example.com', r.body.user?.role);
check('…and Ama still can\'t reach admin pages', (await call('GET', '/orders', { cookie: ama })).status === 403);

// ===== API5 BFLA + A01 deny-by-default: every admin route =====
const ADMIN_ROUTES = [
  ['GET', '/auth/users'], ['GET', '/orders'], ['PATCH', '/orders/x/status'], ['POST', '/products'], ['PUT', '/products/x'], ['DELETE', '/products/x'],
  ['POST', '/upload'], ['GET', '/product-drafts'], ['PUT', '/product-drafts/pricing'], ['POST', '/product-drafts/import'], ['PUT', '/product-drafts/x'],
  ['DELETE', '/product-drafts/x'], ['POST', '/product-drafts/x/approve'], ['POST', '/deals'], ['DELETE', '/deals/x'], ['PUT', '/settings'],
  ['GET', '/hunt'], ['PUT', '/hunt'], ['POST', '/categories'], ['PUT', '/categories/x'], ['DELETE', '/categories/x'], ['PATCH', '/inquiries/x'],
  ['GET', '/inquiries'], ['GET', '/discounts'], ['POST', '/discounts'], ['PUT', '/discounts/x'], ['DELETE', '/discounts/x'], ['POST', '/batches'],
  ['PUT', '/batches/x'], ['DELETE', '/batches/x'], ['GET', '/push/status'], ['POST', '/push/subscribe'], ['POST', '/push/unsubscribe'], ['POST', '/push/test'],
];
const USER_ROUTES = [['GET', '/auth/me'], ['PUT', '/auth/profile'], ['PUT', '/auth/password'], ['GET', '/referrals/me'], ['POST', '/reviews']];
let anonOpen = []; let userOpen = [];
for (const [m, p] of [...ADMIN_ROUTES, ...USER_ROUTES]) {
  const a = await call(m, p, { body: {} });
  if (a.status !== 401) anonOpen.push(`${m} ${p}→${a.status}`);
}
for (const [m, p] of ADMIN_ROUTES) {
  const u = await call(m, p, { cookie: kofi, body: {} });
  if (u.status !== 403) userOpen.push(`${m} ${p}→${u.status}`);
}
check(`all ${ADMIN_ROUTES.length + USER_ROUTES.length} protected routes refuse visitors (401)`, anonOpen.length === 0, anonOpen.join(', '));
check(`all ${ADMIN_ROUTES.length} admin routes refuse a customer (403)`, userOpen.length === 0, userOpen.join(', '));
check('a forged admin token is refused', (await call('GET', '/orders', { cookie: 'eyJhbGciOiJub25lIn0.eyJpZCI6ImFkbWluMSIsInJvbGUiOiJBRE1JTiJ9.' })).status === 401);

// ===== API1 BOLA: one customer can't see another's order =====
const pid = (await call('POST', '/products', { cookie: admin, body: { name: 'Audit Kettle', category: 'Appliances', price: 100, image: 'https://images.unsplash.com/p', gallery: ['https://images.unsplash.com/p'], description: 'k' } })).body.data?.id;
r = await call('POST', '/orders', { cookie: ama, body: { customerName: 'Ama', phone: '0244111222', deliveryMethodId: 'sea_freight', paymentMethod: 'MoMo', items: [{ id: pid, qty: 1, price: 1 }], total: 1, discountAmount: 99, subtotal: 1 } });
const amaOrder = r.body.data;
check('order prices come from the server, not the browser', amaOrder?.total === 100 && amaOrder?.discountAmount === 0, `total ${amaOrder?.total}`);
check('Kofi can\'t track Ama\'s order with just its code', (await call('GET', `/orders/${amaOrder.orderCode}`, { cookie: kofi })).status === 404);
check('…or with the wrong phone', (await call('GET', `/orders/${amaOrder.orderCode}?phone=0200000000`, { cookie: kofi })).status === 404);
check('Ama can track her own order', (await call('GET', `/orders/${amaOrder.orderCode}`, { cookie: ama })).status === 200);
r = await call('GET', '/auth/me', { cookie: kofi });
check('Kofi\'s account shows only his orders', Array.isArray(r.body.user?.orders) && !r.body.user.orders.some((o) => o.id === amaOrder.id));

// ===== Excessive data exposure =====
r = await call('GET', '/reviews');
check('public reviews don\'t include internal account ids', !r.text.includes('"userId"'));
r = await call('GET', '/products');
check('public products don\'t include supplier links', !r.text.includes('"sourceUrl"'));
r = await call('GET', '/health');
check('health check shows no account count', r.body.userCount === undefined);
r = await call('GET', '/auth/users', { cookie: admin });
check('even the admin customer list never includes password hashes', r.status === 200 && !/"password"|resetTokenHash/.test(r.text));

// ===== Input validation & API4 resource limits =====
r = await call('POST', '/auth/login', { raw: '{"email": ', });
check('broken JSON → 400, no internals', r.status === 400 && !/SyntaxError|at JSON/.test(r.text), `${r.status}`);
r = await call('POST', '/inquiries', { raw: JSON.stringify({ name: 'x', message: 'y'.repeat(300 * 1024) }) });
check('oversized body → 413', r.status === 413, `${r.status}`);
r = await call('POST', '/auth/login', { body: { email: { $ne: '' }, password: ['x'] } });
check('object/array where text is expected → 400', r.status === 400, `${r.status}`);
r = await call('POST', '/orders', { body: { customerName: 'X', phone: '0244111222', deliveryMethodId: 'sea_freight', paymentMethod: 'MoMo', items: [{ id: pid, qty: -5 }] } });
check('negative quantity refused', r.status === 400, r.body.error);
r = await call('POST', '/orders', { body: { customerName: 'X', phone: '0244111222', deliveryMethodId: 'sea_freight', paymentMethod: 'MoMo', items: Array.from({ length: 51 }, () => ({ id: pid, qty: 1 })) } });
check('more than 50 order lines refused', r.status === 400, r.body.error);
r = await call('GET', '/products/%E0%A4%A');
check('bad URL encoding → clean error, no stack trace', r.status < 500 || !/at |Error:/.test(r.text), `${r.status}`);

// ===== Rate limits (incl. regression for the Cloudflare-address bug) =====
const visitor = '203.0.113.50';
let statuses = [];
for (let i = 1; i <= 7; i++) statuses.push((await call('POST', '/auth/forgot-password', { ip: visitor, xff: `10.66.0.${i}`, body: { email: 'nobody@example.invalid' } })).status);
check('forgot-password limited after 5, even when the X-Forwarded-For address is faked each time', statuses.slice(0, 5).every((s) => s !== 429) && statuses[5] === 429 && statuses[6] === 429, statuses.join(','));
r = await call('POST', '/auth/forgot-password', { ip: visitor, body: { email: 'nobody@example.invalid' } });
check('limit reply says when to retry (Retry-After)', r.status === 429 && Boolean(r.headers.get('retry-after')));
r = await call('POST', '/auth/forgot-password', { ip: '203.0.113.51', body: { email: 'nobody@example.invalid' } });
check('a different real visitor is not affected', r.status !== 429, `${r.status}`);
statuses = [];
for (let i = 1; i <= 6; i++) statuses.push((await call('POST', '/auth/login', { ip: '203.0.113.60', body: { email: 'admin@example.com', password: `guess-${i}` } })).status);
check('sign-in locks the 6th wrong guess from one visitor', statuses[5] === 429, statuses.join(','));

// ===== A06 race: a promo code's last use can only be taken once =====
await call('POST', '/discounts', { cookie: admin, body: { code: 'LASTONE', type: 'FIXED', value: 10, usageLimit: 1, isActive: true } });
const attempts = await Promise.all(Array.from({ length: 5 }, (_, i) => call('POST', '/orders', { ip: `203.0.113.${70 + i}`, body: { customerName: 'Racer', phone: '0244111222', deliveryMethodId: 'sea_freight', paymentMethod: 'MoMo', couponCode: 'LASTONE', items: [{ id: pid, qty: 1 }] } })));
const discounted = attempts.filter((a) => a.status === 201 && a.body.data?.discountAmount > 0).length;
check('5 orders at once with a 1-use promo code → only 1 gets the discount', discounted === 1, attempts.map((a) => `${a.status}/${a.body.data?.discountAmount ?? '-'}`).join(' '));
r = await call('GET', '/discounts', { cookie: admin });
const lastOne = (r.body.data || []).find((d) => d.code === 'LASTONE');
check('…and the code shows exactly 1 use', lastOne?.usedCount === 1, `${lastOne?.usedCount}`);

// ===== Headers, CORS, cross-site =====
const page = await fetch(`${BASE}/`, { headers: { 'CF-Connecting-IP': freshIp() } });
const h = Object.fromEntries(page.headers);
check('security headers on pages (CSP, frame, nosniff, referrer, permissions)', /default-src 'self'/.test(h['content-security-policy'] || '') && h['x-frame-options'] === 'DENY' && h['x-content-type-options'] === 'nosniff' && !!h['referrer-policy'] && !!h['permissions-policy']);
check('no x-powered-by header', !h['x-powered-by']);
r = await call('GET', '/products', { origin: 'https://evil.example' });
check('untrusted website gets no CORS permission', !r.headers.get('access-control-allow-origin'));
check('CORS never allows credentials for other sites', r.headers.get('access-control-allow-credentials') !== 'true');
r = await call('PUT', '/auth/profile', { cookie: ama, origin: 'https://evil.example', body: { name: 'Hacked' } });
check('changes from another website refused (403) even with a valid login', r.status === 403);

// ===== Error hygiene =====
r = await call('GET', '/reviews?productId[]=a&productId[]=b');
check('odd query → no stack trace or database details', !/prisma|at \w+ \(|Invalid `/i.test(r.text), `${r.status}`);
r = await call('POST', '/discounts/validate', { body: { code: 'X'.repeat(5000), subtotal: 'abc' } });
check('junk promo input handled without a server error', r.status < 500, `${r.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(' | '));
process.exit(fail ? 1 : 0);
