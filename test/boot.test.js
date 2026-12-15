'use strict';
/*
 * Boot tests for /recommendations, /seen and /research-search against
 * a mocked Admin API and canned public-API records.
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
  // The paper behind this protocol is the Burkhart & Phelps record in
  // the research fixtures below: its citation carries the DOI the
  // /research-search protocol map reads.
  {
    title: 'Glasses at Night',
    handle: 'amber-glasses-before-bed',
    description: '',
    tags: [],
    metafields: {
      nodes: [
        { key: 'like_count', value: '0' },
        {
          key: 'citation',
          value:
            'Burkhart K, Phelps JR. Chronobiology International. 2009;26(8):1602–1612. doi:10.3109/07420520903523719',
        },
      ],
    },
  },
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

/* Canned public-API records for /research-search: the Burkhart &     */
/* Phelps paper (Europe PMC + OpenAlex, the same work in both) and   */
/* one Europe PMC preprint. PubMed and Semantic Scholar answer       */
/* empty, so the merge is exercised across exactly two sources.      */

const EPMC_RESULTS = [
  {
    id: '20030543',
    source: 'MED',
    title: 'Amber lenses to block blue light and improve sleep: a randomized trial',
    authorList: { author: [{ fullName: 'Burkhart K' }, { fullName: 'Phelps JR' }] },
    journalInfo: { journal: { title: 'Chronobiology International' } },
    pubYear: '2009',
    doi: '10.3109/07420520903523719',
    abstractText: 'All light is not equal: blue wavelengths are the most potent.',
    pubTypeList: { pubType: ['Journal Article', 'Randomized Controlled Trial'] },
    meshHeadingList: {
      meshHeading: [
        { descriptorName: 'Humans' },
        { descriptorName: 'Adult' },
        { descriptorName: 'Male' },
        { descriptorName: 'Female' },
      ],
    },
    isOpenAccess: 'N',
  },
  {
    id: '30000001',
    source: 'MED',
    title: 'SIK3 signalling in mouse sleep',
    authorList: { author: [{ fullName: 'Honda T' }] },
    pubYear: '2026',
    doi: '10.0000/mice.sleep.1',
    abstractText: 'A mouse study.',
    pubTypeList: { pubType: ['Journal Article'] },
    meshHeadingList: {
      meshHeading: [
        { descriptorName: 'Animals' },
        { descriptorName: 'Mice' },
        { descriptorName: 'Mice, Inbred C57BL' },
        { descriptorName: 'Male' },
      ],
    },
    isOpenAccess: 'N',
  },
  {
    id: '30000002',
    source: 'MED',
    title: 'A translational sleep study across humans, mice and rats',
    authorList: { author: [{ fullName: 'Smith J' }] },
    pubYear: '2024',
    doi: '10.0000/mixed.sleep.2',
    abstractText: 'A mixed-species study.',
    pubTypeList: { pubType: ['Journal Article'] },
    meshHeadingList: {
      meshHeading: [
        { descriptorName: 'Humans' },
        { descriptorName: 'Animals' },
        { descriptorName: 'Mice' },
        { descriptorName: 'Rats' },
        { descriptorName: 'Adult' },
        { descriptorName: 'Female' },
      ],
    },
    isOpenAccess: 'N',
  },
  {
    id: '30000003',
    source: 'MED',
    title: 'Sleep architecture in dogs',
    authorList: { author: [{ fullName: 'Kis A' }] },
    pubYear: '2023',
    doi: '10.0000/dogs.sleep.3',
    abstractText: 'A dog study.',
    pubTypeList: { pubType: ['Journal Article'] },
    meshHeadingList: {
      meshHeading: [{ descriptorName: 'Animals' }, { descriptorName: 'Dogs' }],
    },
    isOpenAccess: 'N',
  },
  {
    id: '30000004',
    source: 'MED',
    title: 'Sleep across the human lifespan',
    authorList: { author: [{ fullName: 'Ohayon M' }] },
    pubYear: '2022',
    doi: '10.0000/lifespan.sleep.4',
    abstractText: 'A lifespan study.',
    pubTypeList: { pubType: ['Journal Article', 'Review'] },
    meshHeadingList: {
      meshHeading: [
        { descriptorName: 'Humans' },
        { descriptorName: 'Infant, Newborn' },
        { descriptorName: 'Child, Preschool' },
        { descriptorName: 'Adolescent' },
        { descriptorName: 'Young Adult' },
        { descriptorName: 'Adult' },
        { descriptorName: 'Middle Aged' },
        { descriptorName: 'Aged, 80 and over' },
      ],
    },
    isOpenAccess: 'N',
  },
  {
    id: 'PPR123456',
    source: 'PPR',
    title: 'A preprint on sleep transitions',
    authorList: { author: [{ fullName: 'Yang F' }] },
    pubYear: '2026',
    doi: '10.21203/rs.3.rs-000000/v1',
    abstractText: 'A preprint abstract.',
    pubTypeList: { pubType: ['Preprint'] },
    isOpenAccess: 'Y',
    fullTextUrlList: { fullTextUrl: [{ url: 'https://example.invalid/fulltext' }] },
  },
];

const OPENALEX_RESULTS = [
  {
    id: 'https://openalex.org/W0000000000',
    title: 'Amber lenses to block blue light and improve sleep: a randomized trial',
    doi: 'https://doi.org/10.3109/07420520903523719',
    type: 'article',
    publication_year: 2009,
    cited_by_count: 157,
    authorships: [{ author: { display_name: 'Kimberly Burkhart' } }],
    primary_location: { source: { display_name: 'Chronobiology International' } },
    abstract_inverted_index: null,
  },
];

function apiResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('eutils.ncbi.nlm.nih.gov')) {
    return apiResponse({ esearchresult: { idlist: [] } });
  }
  if (u.includes('europepmc')) {
    return apiResponse({ resultList: { result: EPMC_RESULTS } });
  }
  if (u.includes('semanticscholar')) {
    return apiResponse({ data: [] });
  }
  if (u.includes('api.openalex.org')) {
    return apiResponse({ results: OPENALEX_RESULTS });
  }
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
  'amber-glasses-before-bed',
  'liked-cat',
  'reviewed-down',
  'saved-protocol',
  'viewed-protocol',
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
        'amber-glasses-before-bed',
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
  [
    'research-search: merged record carries cited_by from OpenAlex and the protocol handle from its DOI',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.ok, true);
      const rec = r.body.results.find((x) => x.doi === '10.3109/07420520903523719');
      assert.ok(rec, 'Burkhart record present');
      assert.strictEqual(rec.cited_by, 157);
      assert.strictEqual(rec.protocol_handle, 'amber-glasses-before-bed');
      assert.deepStrictEqual(rec.subjects, ['humans']);
      assert.deepStrictEqual(rec.age_groups, ['adult']);
      assert.ok(!('free_full_text' in rec), 'closed record carries no free_full_text');
      assert.ok(!('preprint' in rec), 'journal article carries no preprint flag');
    },
  ],
  [
    'research-search: preprint record is flagged, open access is flagged, and uncited records carry no cited_by',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      const rec = r.body.results.find((x) => x.doi === '10.21203/rs.3.rs-000000/v1');
      assert.ok(rec, 'preprint record present');
      assert.strictEqual(rec.preprint, true);
      assert.strictEqual(rec.free_full_text, true);
      assert.ok(!('cited_by' in rec), 'no OpenAlex record, no cited_by');
      assert.ok(!('protocol_handle' in rec), 'no protocol behind a preprint');
    },
  ],
  [
    'research-search: a mice record counts as Mice only, never Other Animals',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      const rec = r.body.results.find((x) => x.doi === '10.0000/mice.sleep.1');
      assert.ok(rec, 'mice record present');
      assert.deepStrictEqual(rec.subjects, ['mice']);
      assert.deepStrictEqual(rec.sex, ['male']);
      assert.deepStrictEqual(rec.age_groups, []);
    },
  ],
  [
    'research-search: a mixed record carries Humans, Mice and Other Animals together',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      const rec = r.body.results.find((x) => x.doi === '10.0000/mixed.sleep.2');
      assert.ok(rec, 'mixed record present');
      assert.deepStrictEqual(rec.subjects, ['humans', 'mice', 'other_animals']);
      assert.deepStrictEqual(rec.age_groups, ['adult']);
      assert.deepStrictEqual(rec.sex, ['female']);
    },
  ],
  [
    'research-search: a non-mice animal record counts as Other Animals',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      const rec = r.body.results.find((x) => x.doi === '10.0000/dogs.sleep.3');
      assert.ok(rec, 'dog record present');
      assert.deepStrictEqual(rec.subjects, ['other_animals']);
    },
  ],
  [
    'research-search: age groups come back as the seven MeSH groups, each separate',
    async () => {
      const r = await post('/research-search', { query: 'sleep' });
      assert.strictEqual(r.status, 200);
      const rec = r.body.results.find((x) => x.doi === '10.0000/lifespan.sleep.4');
      assert.ok(rec, 'lifespan record present');
      assert.deepStrictEqual(rec.age_groups, [
        'infant',
        'child',
        'adolescent',
        'young_adult',
        'adult',
        'middle_aged',
        'aged',
      ]);
      assert.deepStrictEqual(rec.subjects, ['humans']);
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
