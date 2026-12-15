'use strict';
/*
 * Boot tests for /recommendations and /seen against a mocked Admin API.
 *
 * The service is required in-process with ALLOW_UNVERIFIED_DEV=1 (the
 * documented local-testing switch), global.fetch is replaced with a
 * fake Admin GraphQL endpoint backed by the fixtures below, and the
 * endpoints are exercised over real HTTP. No real store data is read
 * or written; the fixtures exist only in this process.
 *
 * Run: npm test
 */

const assert = require('node:assert');
const http = require('node:http');

process.env.PORT = '18777';
process.env.SHOP_DOMAIN = 'test.invalid';
process.env.SHOPIFY_ACCESS_TOKEN = 'test-token';
process.env.ALLOW_UNVERIFIED_DEV = '1';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function product(handle, title, tags, likeCount, workedPct) {
  const nodes = [{ key: 'like_count', value: String(likeCount) }];
  if (workedPct !== null) nodes.push({ key: 'worked_pct', value: String(workedPct) });
  return { title, handle, description: '', tags, metafields: { nodes } };
}

const PRODUCTS = [
  product('current-protocol', 'Current Protocol', ['C — Circadian'], 99, null),
  product('worked-cat', 'Worked Cat', ['C — Circadian'], 0, null),
  product('cat-sibling', 'Cat Sibling', ['C — Circadian'], 1, null),
  product('liked-cat', 'Liked Cat', ['U — Unwind'], 0, null),
  product('unwind-sibling', 'Unwind Sibling', ['U — Unwind'], 2, null),
  product('saved-protocol', 'Saved Protocol', ['K — Keep Moving'], 0, null),
  product('viewed-protocol', 'Viewed Protocol', ['C — Circadian'], 0, null),
  product('reviewed-down', 'Reviewed Down', ['M — Mood'], 0, null),
  product('plain-low', 'Plain Low', ['M — Mood'], 3, null),
  // One review (from another member) and a stored 40%: the effective
  // percentage rule puts it below every unreviewed protocol despite
  // its like count.
  product('plain-high', 'Plain High', ['F — Focus'], 50, 40),
];

const REVIEWS = [
  { handle: 'worked-cat', member: '111', worked: 'true', date: '2026-12-01' },
  { handle: 'reviewed-down', member: '111', worked: 'false', date: '2026-12-02' },
  { handle: 'plain-high', member: '999', worked: 'true', date: '2026-12-03' },
];

const state = {
  customers: {
    111: {
      fields: {
        likes: ['liked-cat'],
        to_run: [{ p: 'saved-protocol', t: 'Saved Protocol' }],
        lists: [{ name: 'Mine', items: [{ p: 'saved-protocol', t: 'Saved Protocol' }] }],
        viewed: [{ handle: 'viewed-protocol', date: '2026-12-10' }],
      },
      raw: {},
    },
    222: { fields: {}, raw: {} },
    333: { fields: {}, raw: {} },
    444: {
      fields: {
        viewed: Array.from({ length: 200 }, (_, i) => ({
          handle: `h-${i}`,
          date: '2026-12-01',
        })),
      },
      raw: {},
    },
  },
  setCalls: 0,
};

/* ------------------------------------------------------------------ */
/* Mocked Admin GraphQL (replaces global.fetch before the service     */
/* loads; the service only calls fetch for the Admin API here)         */
/* ------------------------------------------------------------------ */

function gqlResponse(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.includes('/admin/api/')) throw new Error(`unexpected fetch: ${u}`);
  const { query, variables } = JSON.parse(opts.body);
  if (query.includes('SfhCustomerFields')) {
    const id = String(variables.id).split('/').pop();
    const c = state.customers[id];
    if (!c) return gqlResponse({ data: { customer: null } });
    const nodes = [];
    for (const [key, value] of Object.entries(c.fields)) {
      nodes.push({ key, value: c.raw[key] !== undefined ? c.raw[key] : JSON.stringify(value) });
    }
    for (const [key, value] of Object.entries(c.raw)) {
      if (!(key in c.fields)) nodes.push({ key, value });
    }
    return gqlResponse({
      data: {
        customer: {
          id: variables.id,
          firstName: 'Test',
          lastName: 'Runner',
          metafields: { nodes },
        },
      },
    });
  }
  if (query.includes('SfhMetafieldsSet')) {
    state.setCalls += 1;
    for (const mf of variables.metafields) {
      const id = String(mf.ownerId).split('/').pop();
      if (state.customers[id]) state.customers[id].raw[mf.key] = mf.value;
    }
    return gqlResponse({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
  }
  if (query.includes('SfhProtocols')) {
    return gqlResponse({ data: { products: { nodes: PRODUCTS } } });
  }
  if (query.includes('SfhReviewCounts')) {
    return gqlResponse({
      data: {
        metaobjects: {
          nodes: REVIEWS.map((r) => ({ protocolHandle: { value: r.handle } })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  }
  if (query.includes('SfhMemberReviews')) {
    return gqlResponse({
      data: {
        metaobjects: {
          nodes: REVIEWS.map((r) => ({
            protocolHandle: { value: r.handle },
            worked: { value: r.worked },
            memberId: { value: r.member },
            date: { value: r.date },
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  }
  throw new Error(`unmocked query: ${query.slice(0, 80)}`);
};

require('../server.js');

/* ------------------------------------------------------------------ */
/* HTTP helper (node:http, so the mocked fetch never intercepts)      */
/* ------------------------------------------------------------------ */

function post(path, body, customerId) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) };
    if (customerId) headers['x-sfh-dev-customer'] = String(customerId);
    const req = http.request(
      { host: '127.0.0.1', port: 18777, path, method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch { /* leave null */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

function waitForHealth() {
  return new Promise((resolve, reject) => {
    const tryOnce = (n) => {
      const req = http.get({ host: '127.0.0.1', port: 18777, path: '/health' }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else if (n > 0) setTimeout(() => tryOnce(n - 1), 100);
        else reject(new Error('health never answered 200'));
      });
      req.on('error', () => {
        if (n > 0) setTimeout(() => tryOnce(n - 1), 100);
        else reject(new Error('health unreachable'));
      });
    };
    tryOnce(50);
  });
}

function storedViewed(customerId) {
  const c = state.customers[customerId];
  if (c.raw.viewed !== undefined) return JSON.parse(c.raw.viewed);
  return c.fields.viewed || [];
}

function todayInShopTz() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

const FALLBACK_ORDER = [
  'plain-low',
  'unwind-sibling',
  'cat-sibling',
  'liked-cat',
  'reviewed-down',
  'saved-protocol',
  'viewed-protocol',
  'worked-cat',
];

const tests = [
  [
    'recommendations: signed-out call answers fallback, current excluded, ranked by pct then likes',
    async () => {
      const r = await post('/recommendations', { current_handle: 'current-protocol' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.ok, true);
      assert.strictEqual(r.body.mode, 'fallback');
      assert.deepStrictEqual(r.body.handles, FALLBACK_ORDER);
    },
  ],
  [
    'recommendations: member with no history answers fallback',
    async () => {
      const r = await post('/recommendations', { current_handle: 'current-protocol' }, 222);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.mode, 'fallback');
      assert.deepStrictEqual(r.body.handles, FALLBACK_ORDER);
    },
  ],
  [
    'recommendations: personal ordering — worked category first, then liked category, then the rest; reviewed/liked/saved/viewed excluded',
    async () => {
      const r = await post('/recommendations', { current_handle: 'current-protocol' }, 111);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.mode, 'personal');
      assert.deepStrictEqual(r.body.handles, [
        'cat-sibling',
        'unwind-sibling',
        'plain-low',
        'plain-high',
      ]);
      for (const excluded of [
        'current-protocol',
        'worked-cat',
        'reviewed-down',
        'liked-cat',
        'saved-protocol',
        'viewed-protocol',
      ]) {
        assert.ok(!r.body.handles.includes(excluded), `${excluded} must be excluded`);
      }
    },
  ],
  [
    'recommendations: bad current handle is refused',
    async () => {
      const r = await post('/recommendations', { current_handle: 'Not A Handle!' }, 111);
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.body.error, 'bad_current_handle');
    },
  ],
  [
    'seen: member view is recorded with today’s date',
    async () => {
      const r = await post('/seen', { handle: 'alpha-one' }, 333);
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.body, { ok: true, recorded: true });
      assert.deepStrictEqual(storedViewed(333), [{ handle: 'alpha-one', date: todayInShopTz() }]);
    },
  ],
  [
    'seen: re-viewing the same protocol is idempotent and appends nothing twice',
    async () => {
      const r = await post('/seen', { handle: 'alpha-one' }, 333);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(storedViewed(333).length, 1);
      const r2 = await post('/seen', { handle: 'beta-two' }, 333);
      assert.strictEqual(r2.status, 200);
      assert.deepStrictEqual(
        storedViewed(333).map((e) => e.handle),
        ['alpha-one', 'beta-two']
      );
    },
  ],
  [
    'seen: the list is capped at the most recent 200',
    async () => {
      const r = await post('/seen', { handle: 'new-one' }, 444);
      assert.strictEqual(r.status, 200);
      const viewed = storedViewed(444);
      assert.strictEqual(viewed.length, 200);
      assert.strictEqual(viewed[0].handle, 'h-1');
      assert.strictEqual(viewed[199].handle, 'new-one');
    },
  ],
  [
    'seen: a signed-out call is a no-op and writes nothing',
    async () => {
      const before = state.setCalls;
      const r = await post('/seen', { handle: 'alpha-one' });
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.body, { ok: true, recorded: false });
      assert.strictEqual(state.setCalls, before);
    },
  ],
  [
    'seen: bad handle is refused for a member',
    async () => {
      const r = await post('/seen', { handle: 'Bad Handle!' }, 333);
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.body.error, 'bad_handle');
    },
  ],
];

(async () => {
  await waitForHealth();
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL - ${name}`);
      console.error(err && err.message ? err.message : err);
    }
  }
  console.log(`${tests.length - failed}/${tests.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
})();
