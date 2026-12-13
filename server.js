'use strict';
/*
 * SFH Member Service
 * ------------------
 * The write half of the STUDY FOR A HEAD protocol platform.
 *
 * The storefront theme cannot write member data (Shopify themes have no
 * write access to customer metafields or metaobjects), so member actions
 * are posted to this service through a Shopify App Proxy:
 *
 *   Browser -> POST https://<shop>/apps/sfh-member/track
 *   Shopify -> POST https://<this service>/track
 *              ?shop=...&logged_in_customer_id=...&timestamp=...&signature=...
 *
 * Shopify signs every proxied request with the app secret and supplies
 * logged_in_customer_id itself. This service verifies that signature and
 * takes the member's identity ONLY from logged_in_customer_id, never from
 * the request body, so a member can only ever write their own data.
 *
 * Writes land in Shopify's own data layer via the Admin GraphQL API:
 *   - Run tracking: the member's sfh.run_log customer metafield
 *       (dates logged per protocol; tracking never gates reviews)
 *   - To-run list, likes, member lists:
 *       customer metafields, namespace "sfh" (type json)
 *   - Reviews: metaobjects of type "sfh_review" (storefront PUBLIC_READ)
 *   - Comments on reviews: metaobjects of type "sfh_comment"
 *   - Review likes: the review's like_count field, with each member's
 *       liked review ids in the sfh.review_likes customer metafield
 *   - Like counts and the Worked percentage:
 *       product metafields sfh.like_count / sfh.worked_pct
 *
 * No dependencies. Node >= 18 (global fetch). Run: npm start
 */

const http = require('http');
const crypto = require('crypto');

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const CONFIG = {
  port: Number(process.env.PORT || 8080),
  shopDomain: process.env.SHOP_DOMAIN || '', // e.g. ivzvbc-7g.myshopify.com
  apiVersion: process.env.SHOPIFY_API_VERSION || '2025-10',
  accessToken: process.env.SHOPIFY_ACCESS_TOKEN || '', // shpat_... (admin-created app)
  clientId: process.env.SHOPIFY_CLIENT_ID || '', // Dev/Partner Dashboard app
  clientSecret: process.env.SHOPIFY_CLIENT_SECRET || '',
  appSecret: process.env.SHOPIFY_APP_SECRET || process.env.SHOPIFY_CLIENT_SECRET || '',
  shopTimezone: process.env.SHOP_TIMEZONE || 'America/Vancouver',
  allowUnverifiedDev: process.env.ALLOW_UNVERIFIED_DEV === '1',
};

function requireConfig() {
  const missing = [];
  if (!CONFIG.shopDomain) missing.push('SHOP_DOMAIN');
  if (!CONFIG.accessToken && !(CONFIG.clientId && CONFIG.clientSecret)) {
    missing.push('SHOPIFY_ACCESS_TOKEN (or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET)');
  }
  if (!CONFIG.appSecret && !CONFIG.allowUnverifiedDev) missing.push('SHOPIFY_APP_SECRET');
  return missing;
}

/* ------------------------------------------------------------------ */
/* Admin API access token (client-credentials apps)                    */
/* ------------------------------------------------------------------ */

let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function getAccessToken() {
  if (CONFIG.accessToken) return CONFIG.accessToken;
  const now = Date.now();
  if (cachedToken && now < cachedTokenExpiresAt - 60_000) return cachedToken;
  const res = await fetch(`https://${CONFIG.shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CONFIG.clientId,
      client_secret: CONFIG.clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status}`);
  const data = await res.json();
  cachedToken = data.access_token;
  cachedTokenExpiresAt = now + (Number(data.expires_in || 86399) * 1000);
  return cachedToken;
}

/* ------------------------------------------------------------------ */
/* Admin GraphQL                                                       */
/* ------------------------------------------------------------------ */

async function adminGraphQL(query, variables = {}, attempt = 0) {
  const token = await getAccessToken();
  const res = await fetch(
    `https://${CONFIG.shopDomain}/admin/api/${CONFIG.apiVersion}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  if (res.status === 429 && attempt < 3) {
    const wait = 500 * (attempt + 1);
    await new Promise((r) => setTimeout(r, wait));
    return adminGraphQL(query, variables, attempt + 1);
  }
  if (!res.ok) throw new Error(`Admin API HTTP ${res.status}`);
  const data = await res.json();
  if (data.errors) {
    const throttled = JSON.stringify(data.errors).includes('THROTTLED');
    if (throttled && attempt < 3) {
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      return adminGraphQL(query, variables, attempt + 1);
    }
    throw new Error(`Admin API errors: ${JSON.stringify(data.errors)}`);
  }
  return data.data;
}

function assertNoUserErrors(payload, label) {
  if (payload && Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
    throw new Error(`${label}: ${JSON.stringify(payload.userErrors)}`);
  }
}

/* ------------------------------------------------------------------ */
/* App proxy signature                                                 */
/* ------------------------------------------------------------------ */

// Shopify's documented app-proxy verification: drop `signature`, sort the
// remaining parameters, escape % & = in keys and values, join as
// "key=value" pairs with "&", HMAC-SHA256 hex with the app secret.
function verifyProxySignature(query) {
  if (!CONFIG.appSecret) return false;
  const signature = query.signature;
  if (!signature || typeof signature !== 'string') return false;
  const esc = (s) => String(s).replace(/%/g, '%25').replace(/&/g, '%26').replace(/=/g, '%3D');
  const input = Object.keys(query)
    .filter((k) => k !== 'signature')
    .sort()
    .map((k) => {
      const v = Array.isArray(query[k]) ? query[k].join(',') : query[k];
      return `${esc(k)}=${esc(v)}`;
    })
    .join('&');
  const digest = crypto.createHmac('sha256', CONFIG.appSecret).update(input).digest('hex');
  const a = Buffer.from(digest, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* Customer metafields (the member's own data)                         */
/* ------------------------------------------------------------------ */

const CUSTOMER_FIELDS_QUERY = `
  query SfhCustomerFields($id: ID!) {
    customer(id: $id) {
      id
      firstName
      lastName
      metafields(namespace: "sfh", first: 10) {
        nodes { key value }
      }
    }
  }`;

const METAFIELDS_SET = `
  mutation SfhMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { key value }
      userErrors { field message }
    }
  }`;

async function readCustomer(customerGid) {
  const data = await adminGraphQL(CUSTOMER_FIELDS_QUERY, { id: customerGid });
  if (!data.customer) throw new Error('customer not found');
  const fields = {};
  for (const node of data.customer.metafields.nodes) {
    try {
      fields[node.key] = JSON.parse(node.value);
    } catch {
      fields[node.key] = null;
    }
  }
  return { customer: data.customer, fields };
}

async function writeCustomerField(customerGid, key, value) {
  const data = await adminGraphQL(METAFIELDS_SET, {
    metafields: [
      {
        ownerId: customerGid,
        namespace: 'sfh',
        key,
        type: 'json',
        value: JSON.stringify(value),
      },
    ],
  });
  assertNoUserErrors(data.metafieldsSet, `metafieldsSet ${key}`);
}

/* Data shapes stored in the json customer metafields:
 *   run_log : { "<handle>": { "t": "<title>", "dates": ["YYYY-MM-DD"] } }
 *             written by /track — one run per day per protocol, dates in
 *             the shop timezone. A protocol whose dates empty out is
 *             removed from the object. Tracking is a log only: reviews
 *             are open to every signed-in member whether or not they
 *             track, and reviews carry no days count.
 *   to_run  : [{ "p": "<product handle>", "t": "<title>" }]
 *   likes   : ["<product handle>", ...]
 *   review_likes : ["<review numeric id>", ...]
 *   lists   : [{ "name": "<list name>", "items": [{ "p": ..., "t": ... }] }]
 */
const asArray = (v) => (Array.isArray(v) ? v : []);

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

const PRODUCT_BY_HANDLE = `
  query SfhProductByHandle($handle: String!) {
    productByHandle(handle: $handle) {
      id
      title
      likeCount: metafield(namespace: "sfh", key: "like_count") { value }
      workedPct: metafield(namespace: "sfh", key: "worked_pct") { value }
    }
  }`;

async function getProduct(handle) {
  const data = await adminGraphQL(PRODUCT_BY_HANDLE, { handle });
  if (!data.productByHandle) throw new Error(`product not found: ${handle}`);
  return data.productByHandle;
}

async function setProductInteger(productGid, key, value) {
  const data = await adminGraphQL(METAFIELDS_SET, {
    metafields: [
      { ownerId: productGid, namespace: 'sfh', key, type: 'number_integer', value: String(value) },
    ],
  });
  assertNoUserErrors(data.metafieldsSet, `metafieldsSet product ${key}`);
}

/* ------------------------------------------------------------------ */
/* Reviews (metaobjects)                                               */
/* ------------------------------------------------------------------ */

const REVIEW_CREATE = `
  mutation SfhReviewCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

const REVIEWS_BY_PROTOCOL = `
  query SfhReviews($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        protocolHandle: field(key: "protocol_handle") { value }
        worked: field(key: "worked") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function recomputeWorkedPct(protocolHandle, productGid) {
  let worked = 0;
  let total = 0;
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(REVIEWS_BY_PROTOCOL, {
      type: 'sfh_review',
      first: 100,
      after,
    });
    for (const node of data.metaobjects.nodes) {
      if (node.protocolHandle && node.protocolHandle.value === protocolHandle) {
        total += 1;
        if (node.worked && node.worked.value === 'true') worked += 1;
      }
    }
    hasNext = data.metaobjects.pageInfo.hasNextPage;
    after = data.metaobjects.pageInfo.endCursor;
  }
  if (total === 0) return null;
  const pct = Math.round((worked / total) * 100);
  await setProductInteger(productGid, 'worked_pct', pct);
  return pct;
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const HANDLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function cleanHandle(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return HANDLE_RE.test(s) && s.length <= 255 ? s : null;
}
function cleanTitle(v) {
  return typeof v === 'string' ? v.trim().slice(0, 255) : '';
}
function cleanText(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function todayInShopTz() {
  // en-CA gives YYYY-MM-DD with these options in Node's ICU build.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CONFIG.shopTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/* ------------------------------------------------------------------ */
/* Action handlers. ctx.customerGid is the signed-in member, from the  */
/* verified proxy parameters only.                                     */
/* ------------------------------------------------------------------ */

async function handleTrack(ctx, body) {
  // Toggles TODAY's run for this protocol in the member's sfh.run_log.
  // One run per day per protocol max: if today's date (shop timezone)
  // is already logged it comes off, otherwise it goes on. The protocol's
  // entry is dropped when its dates empty out. Tracking gates nothing —
  // reviews stay open to every signed-in member either way.
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const stored = fields.run_log;
  const log =
    stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  const today = todayInShopTz();
  const prev = log[handle] && typeof log[handle] === 'object' ? log[handle] : { t: '', dates: [] };
  const dates = (Array.isArray(prev.dates) ? prev.dates : []).filter(
    (d) => typeof d === 'string'
  );
  const has = dates.includes(today);
  const nextDates = has ? dates.filter((d) => d !== today) : [...dates, today].sort();
  if (nextDates.length > 0) {
    log[handle] = { t: cleanTitle(body.protocol_title) || prev.t || '', dates: nextDates };
  } else {
    delete log[handle];
  }
  await writeCustomerField(ctx.customerGid, 'run_log', log);
  return [200, { ok: true, tracked_today: !has, runs: nextDates.length }];
}

async function handleToRun(ctx, body) {
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const on = body.on === true;
  const { fields } = await readCustomer(ctx.customerGid);
  let list = asArray(fields.to_run).filter((e) => e && e.p);
  const has = list.some((e) => e.p === handle);
  if (on && !has) list.push({ p: handle, t: cleanTitle(body.protocol_title) });
  if (!on) list = list.filter((e) => e.p !== handle);
  if (on !== has) await writeCustomerField(ctx.customerGid, 'to_run', list);
  return [200, { ok: true, on }];
}

async function handleLike(ctx, body) {
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const on = body.on === true;
  const { fields } = await readCustomer(ctx.customerGid);
  const likes = asArray(fields.likes).filter((h) => typeof h === 'string');
  const has = likes.includes(handle);
  const product = await getProduct(handle);
  let count = product.likeCount ? parseInt(product.likeCount.value, 10) || 0 : 0;
  if (on && !has) {
    likes.push(handle);
    count += 1;
  } else if (!on && has) {
    const next = likes.filter((h) => h !== handle);
    likes.length = 0;
    likes.push(...next);
    count = Math.max(0, count - 1);
  } else {
    return [200, { ok: true, on: has, like_count: count }];
  }
  await writeCustomerField(ctx.customerGid, 'likes', likes);
  await setProductInteger(product.id, 'like_count', count);
  return [200, { ok: true, on, like_count: count }];
}

async function handleReview(ctx, body) {
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  if (typeof body.worked !== 'boolean') return [400, { ok: false, error: 'worked_required' }];
  const text = cleanText(body.text, 2000);
  // Any signed-in member may review right away — there is no tracking
  // gate, and reviews carry no days count (2026-12-13): days_run is
  // neither required, validated nor stored.
  const { customer } = await readCustomer(ctx.customerGid);
  const product = await getProduct(handle);
  const memberName =
    [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim() || 'Member';
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_review',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields: [
        { key: 'protocol_handle', value: handle },
        { key: 'protocol_title', value: cleanTitle(body.protocol_title) || product.title },
        { key: 'member_id', value: String(ctx.customerId) },
        { key: 'member_name', value: memberName },
        { key: 'worked', value: body.worked ? 'true' : 'false' },
        { key: 'text', value: text },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_review');
  const pct = await recomputeWorkedPct(handle, product.id);
  return [200, { ok: true, review_id: created.metaobjectCreate.metaobject.id, worked_pct: pct }];
}

/* ------------------------------------------------------------------ */
/* Comments on reviews, and likes on reviews                           */
/* ------------------------------------------------------------------ */

const METAOBJECT_BY_ID = `
  query SfhMetaobjectById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      protocolHandle: field(key: "protocol_handle") { value }
      likeCount: field(key: "like_count") { value }
    }
  }`;

const COMMENT_CREATE = `
  mutation SfhCommentCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

const METAOBJECT_FIELDS_UPDATE = `
  mutation SfhMetaobjectFieldsUpdate($id: ID!, $metaobject: MetaobjectUpdateInput!) {
    metaobjectUpdate(id: $id, metaobject: $metaobject) {
      metaobject { id }
      userErrors { field message }
    }
  }`;

function cleanReviewId(v) {
  // Reviews are named by their numeric metaobject id (the theme sends
  // metaobject.system.id). A full GID is accepted and normalised to it.
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const m = s.match(/^gid:\/\/shopify\/Metaobject\/(\d+)$/);
  if (m) return m[1];
  return /^\d{1,20}$/.test(s) ? s : null;
}

async function readReviewMetaobject(reviewId) {
  const data = await adminGraphQL(METAOBJECT_BY_ID, {
    id: `gid://shopify/Metaobject/${reviewId}`,
  });
  return data.metaobject || null;
}

async function handleComment(ctx, body) {
  const reviewId = cleanReviewId(body.review_id);
  if (!reviewId) return [400, { ok: false, error: 'bad_review_id' }];
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const text = cleanText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const review = await readReviewMetaobject(reviewId);
  if (
    !review ||
    review.type !== 'sfh_review' ||
    !review.protocolHandle ||
    review.protocolHandle.value !== handle
  ) {
    return [404, { ok: false, error: 'review_not_found' }];
  }
  const { customer } = await readCustomer(ctx.customerGid);
  const memberName =
    [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim() || 'Member';
  const created = await adminGraphQL(COMMENT_CREATE, {
    metaobject: {
      type: 'sfh_comment',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields: [
        { key: 'review_id', value: reviewId },
        { key: 'protocol_handle', value: handle },
        { key: 'member_id', value: String(ctx.customerId) },
        { key: 'member_name', value: memberName },
        { key: 'text', value: text },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_comment');
  return [200, { ok: true, comment_id: created.metaobjectCreate.metaobject.id }];
}

async function handleReviewLike(ctx, body) {
  const reviewId = cleanReviewId(body.review_id);
  if (!reviewId) return [400, { ok: false, error: 'bad_review_id' }];
  if (typeof body.on !== 'boolean') return [400, { ok: false, error: 'on_required' }];
  const on = body.on;
  const review = await readReviewMetaobject(reviewId);
  if (!review || review.type !== 'sfh_review') {
    return [404, { ok: false, error: 'review_not_found' }];
  }
  const current = review.likeCount ? Number(review.likeCount.value || 0) || 0 : 0;
  const { fields } = await readCustomer(ctx.customerGid);
  const liked = asArray(fields.review_likes).map(String);
  const has = liked.includes(reviewId);
  if (on === has) return [200, { ok: true, on, like_count: current }];
  const next = on ? [...liked, reviewId] : liked.filter((x) => x !== reviewId);
  const count = Math.max(0, current + (on ? 1 : -1));
  await writeCustomerField(ctx.customerGid, 'review_likes', next);
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${reviewId}`,
    metaobject: { fields: [{ key: 'like_count', value: String(count) }] },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_review like_count');
  return [200, { ok: true, on, like_count: count }];
}

async function handleListCreate(ctx, body) {
  const name = cleanText(body.name, 80);
  if (!name) return [400, { ok: false, error: 'name_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && l.name);
  if (lists.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
    return [200, { ok: true, exists: true, name }];
  }
  lists.push({ name, items: [] });
  await writeCustomerField(ctx.customerGid, 'lists', lists);
  return [200, { ok: true, name }];
}

async function handleListItem(ctx, body) {
  const name = cleanText(body.name, 80);
  const handle = cleanHandle(body.protocol_handle);
  if (!name) return [400, { ok: false, error: 'name_required' }];
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const on = body.on === true;
  const { fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && l.name);
  const list = lists.find((l) => l.name === name);
  if (!list) return [404, { ok: false, error: 'list_not_found' }];
  list.items = asArray(list.items).filter((e) => e && e.p);
  const has = list.items.some((e) => e.p === handle);
  if (on && !has) list.items.push({ p: handle, t: cleanTitle(body.protocol_title) });
  if (!on) list.items = list.items.filter((e) => e.p !== handle);
  if (on !== has) await writeCustomerField(ctx.customerGid, 'lists', lists);
  return [200, { ok: true, on }];
}

async function handleListAdd(ctx, body) {
  // The one call behind the protocol page's list picker: adds the
  // protocol to the member's named list, creating the list with the
  // protocol in it when the member has no list by that name yet (the
  // picker's "New list" field). List lookup is case-insensitive,
  // matching handleListCreate's duplicate rule, so an add can never
  // strand the item on a case variant of an existing list. Adding a
  // protocol that is already in the list is a no-op and writes nothing.
  const name = cleanText(body.name, 80);
  const handle = cleanHandle(body.protocol_handle);
  if (!name) return [400, { ok: false, error: 'name_required' }];
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && l.name);
  let list = lists.find((l) => l.name.toLowerCase() === name.toLowerCase());
  let created = false;
  if (!list) {
    list = { name, items: [] };
    lists.push(list);
    created = true;
  }
  list.items = asArray(list.items).filter((e) => e && e.p);
  const has = list.items.some((e) => e.p === handle);
  if (!has) list.items.push({ p: handle, t: cleanTitle(body.protocol_title) });
  if (created || !has) await writeCustomerField(ctx.customerGid, 'lists', lists);
  return [200, { ok: true, name: list.name, on: true, created, already: has }];
}

const ROUTES = {
  track: handleTrack,
  'to-run': handleToRun,
  like: handleLike,
  review: handleReview,
  'list-create': handleListCreate,
  'list-item': handleListItem,
  'list-add': handleListAdd,
  comment: handleComment,
  'review-like': handleReviewLike,
};

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const action = path.split('/').pop();

    if (req.method === 'GET' && action === 'health') {
      return sendJson(res, 200, { ok: true, service: 'sfh-member-service' });
    }
    if (req.method !== 'POST' || !ROUTES[action]) {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }

    // Identity comes from Shopify's signed proxy parameters only.
    const query = Object.fromEntries(url.searchParams.entries());
    let customerId = null;
    if (CONFIG.allowUnverifiedDev && req.headers['x-sfh-dev-customer']) {
      // LOCAL TESTING ONLY. Never set ALLOW_UNVERIFIED_DEV in production:
      // it lets the caller name any customer id.
      customerId = String(req.headers['x-sfh-dev-customer']);
    } else {
      if (!verifyProxySignature(query)) {
        return sendJson(res, 401, { ok: false, error: 'bad_signature' });
      }
      if (query.shop && query.shop !== CONFIG.shopDomain) {
        return sendJson(res, 401, { ok: false, error: 'wrong_shop' });
      }
      customerId = query.logged_in_customer_id || null;
    }
    if (!customerId) {
      return sendJson(res, 401, { ok: false, error: 'not_signed_in' });
    }

    const raw = await readBody(req);
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad_json' });
    }

    const ctx = { customerId, customerGid: `gid://shopify/Customer/${customerId}` };
    const [status, payload] = await ROUTES[action](ctx, body);
    return sendJson(res, status, payload);
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { ok: false, error: 'server_error', detail: String(err.message || err) });
  }
});

const missing = requireConfig();
if (missing.length > 0) {
  console.error(`Missing config: ${missing.join(', ')} — see README.md. /health still serves.`);
}

server.listen(CONFIG.port, () => {
  console.log(`sfh-member-service listening on :${CONFIG.port} for shop ${CONFIG.shopDomain || '(unset)'}`);
});
