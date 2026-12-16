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
 *   Browser -> POST https://<shop>/apps/sfh-member/review
 *   Shopify -> POST https://<this service>/review
 *              ?shop=...&logged_in_customer_id=...&timestamp=...&signature=...
 *
 * Shopify signs every proxied request with the app secret and supplies
 * logged_in_customer_id itself. This service verifies that signature and
 * takes the member's identity ONLY from logged_in_customer_id, never from
 * the request body, so a member can only ever write their own data.
 *
 * Writes land in Shopify's own data layer via the Admin GraphQL API:
 *   - To-run list, likes, member lists:
 *       customer metafields, namespace "sfh" (type json)
 *   - Reviews: metaobjects of type "sfh_review" (storefront PUBLIC_READ)
 *   - Comments on reviews: metaobjects of type "sfh_comment"
 *   - Review likes: the review's like_count field, with each member's
 *       liked review ids in the sfh.review_likes customer metafield
 *   - Like counts and the Worked percentage:
 *       product metafields sfh.like_count / sfh.worked_pct
 *   - Follows: the follower's sfh.following customer metafield (a JSON
 *       array of member ids) plus one sfh_follow metaobject per
 *       relation (PUBLIC_READ) — the public index the theme counts
 *       followers and following from, since a member's customer
 *       metafields can only be read for that member
 *   - Public lists: an sfh_list metaobject per published list
 *       (PUBLIC_READ, with a web page at /pages/lists/<handle>),
 *       mirrored from the member's sfh.lists entry while it is public
 *   - Study suggestions: sfh_suggestion metaobjects (PUBLIC_READ)
 *       written by /suggest. One upvote per member, tracked in the
 *       member's sfh.suggestion_votes metafield, with the running
 *       count on the entry's vote_count field, moved by
 *       /suggestion-vote
 *   - Feedback: sfh_feedback metaobjects (admin-only, storefront
 *       access NONE) written by /feedback. Open to any visitor — no
 *       identity is taken or needed; the homepage Feedback section
 *       posts through the same signed proxy and rate limit as the
 *       other public routes.
 *   - View tracking: the member's sfh.viewed customer metafield, a
 *       capped list of the protocols they have opened, written by
 *       /seen (signed-in members only; a signed-out call is a no-op).
 *   - Recommendations: /recommendations answers the protocol page's
 *       More Protocols rail. It takes identity from the signed proxy
 *       parameters when a member is signed in and answers in
 *       "personal" mode (their Worked protocols' category/topics
 *       first, then their liked/saved ones, excluding everything they
 *       have reviewed, liked, saved or viewed); with no member, or a
 *       member with no history, it answers in "fallback" mode (the
 *       whole catalogue by Worked percentage, then like count).
 *
 * No dependencies. Node >= 18 (global fetch). Run: npm start
 */

const http = require('http');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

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
  // Chat support mail (optional). The email leg of /chat's support flow
  // sends only when SMTP_HOST, SMTP_USER, SMTP_PASS and SMTP_FROM are
  // all set; without them support requests are still stored in Shopify
  // and the endpoint answers emailed:false. It never claims otherwise.
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: process.env.SMTP_FROM || '',
  supportEmail: process.env.SUPPORT_EMAIL || 'letters@studyforahead.com',
  newsBlogId: 'gid://shopify/Blog/108781076696',
  // Optional free API keys for the research search's rate-limited
  // sources. OpenAlex budgets anonymous calls per IP per day (shared on
  // any shared egress, e.g. a cloud host's), and Semantic Scholar
  // throttles its unauthenticated pool; a key moves the service onto its
  // own allowance. Without a key the source still runs anonymously and
  // a rate limit is reported in the response's sources map.
  openAlexApiKey: process.env.OPENALEX_API_KEY || '',
  semanticScholarApiKey: process.env.SEMANTIC_SCHOLAR_API_KEY || '',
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
    .join('');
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
      metafields(namespace: "sfh", first: 20) {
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
 *   run_log : legacy. Written by the retired /track endpoint; nothing
 *             reads or writes it any more. The Lists page's Completed
 *             block is derived from the member's own sfh_review
 *             metaobjects — answering the review's Worked / Did not
 *             work question is the run record, so there is no separate
 *             logging.
 *   to_run  : [{ "p": "<product handle>", "t": "<title>" }]
 *   likes   : ["<product handle>", ...]
 *   review_likes : ["<review numeric id>", ...]
 *   suggestion_votes : ["<suggestion numeric id>", ...]
 *   lists   : [{ "name": "<list name>", "items": [{ "p": ..., "t": ... }] }]
 *   following : ["<member id>", ...] — written by /follow, together
 *             with the sfh_follow metaobject index the profiles count
 *             from. Public lists are NOT stored here: /list-publish
 *             mirrors a list into an sfh_list metaobject while public.
 *   viewed  : [{ "handle": "<product handle>", "date": "YYYY-MM-DD" }]
 *             — written by /seen, most recent last, capped at the
 *             most recent 200. /recommendations excludes these for a
 *             signed-in member, so the More Protocols rail only ever
 *             offers protocols the member has not opened yet.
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

/* ------------------------------------------------------------------ */
/* Following                                                           */
/* ------------------------------------------------------------------ */

const FOLLOW_RELATIONS = `
  query SfhFollowRelations($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        followerId: field(key: "follower_id") { value }
        followeeId: field(key: "followee_id") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const METAOBJECT_DELETE = `
  mutation SfhMetaobjectDelete($id: ID!) {
    metaobjectDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

function cleanMemberId(v) {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  return /^\d{1,20}$/.test(s) ? s : null;
}

function memberDisplayName(customer) {
  return [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim() || 'Member';
}

async function findFollowRelations(followerId, followeeId) {
  const matches = [];
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(FOLLOW_RELATIONS, {
      type: 'sfh_follow',
      first: 100,
      after,
    });
    for (const node of data.metaobjects.nodes) {
      if (
        node.followerId &&
        node.followerId.value === followerId &&
        node.followeeId &&
        node.followeeId.value === followeeId
      ) {
        matches.push(node.id);
      }
    }
    hasNext = data.metaobjects.pageInfo.hasNextPage;
    after = data.metaobjects.pageInfo.endCursor;
  }
  return matches;
}

async function handleFollow(ctx, body) {
  const targetId = cleanMemberId(body.member_id);
  if (!targetId) return [400, { ok: false, error: 'bad_member_id' }];
  if (typeof body.on !== 'boolean') return [400, { ok: false, error: 'on_required' }];
  const on = body.on;
  const myId = String(ctx.customerId);
  if (targetId === myId) return [400, { ok: false, error: 'cannot_follow_self' }];
  const me = await readCustomer(ctx.customerGid);
  const following = asArray(me.fields.following)
    .map(String)
    .filter((x) => /^\d{1,20}$/.test(x));
  const has = following.includes(targetId);
  const relations = await findFollowRelations(myId, targetId);
  // Already in the wanted state on both stores: nothing to write.
  if (on === has && (on ? relations.length > 0 : relations.length === 0)) {
    return [200, { ok: true, on }];
  }
  if (on) {
    let target;
    try {
      target = await readCustomer(`gid://shopify/Customer/${targetId}`);
    } catch {
      return [404, { ok: false, error: 'member_not_found' }];
    }
    if (relations.length === 0) {
      const created = await adminGraphQL(REVIEW_CREATE, {
        metaobject: {
          type: 'sfh_follow',
          capabilities: { publishable: { status: 'ACTIVE' } },
          fields: [
            { key: 'follower_id', value: myId },
            { key: 'follower_name', value: memberDisplayName(me.customer) },
            { key: 'followee_id', value: targetId },
            { key: 'followee_name', value: memberDisplayName(target.customer) },
            { key: 'date', value: todayInShopTz() },
          ],
        },
      });
      assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_follow');
    }
    if (!has) {
      following.push(targetId);
      await writeCustomerField(ctx.customerGid, 'following', following);
    }
  } else {
    for (const id of relations) {
      const deleted = await adminGraphQL(METAOBJECT_DELETE, { id });
      assertNoUserErrors(deleted.metaobjectDelete, 'metaobjectDelete sfh_follow');
    }
    if (has) {
      await writeCustomerField(
        ctx.customerGid,
        'following',
        following.filter((x) => x !== targetId)
      );
    }
  }
  return [200, { ok: true, on }];
}

/* ------------------------------------------------------------------ */
/* Public lists                                                        */
/* ------------------------------------------------------------------ */

// A public list is mirrored into an sfh_list metaobject whose handle is
// derived from the owner id and the list name, so the service can find
// it again without storing anything: m<owner id>-<slug>. The definition
// has the onlineStore capability (urlHandle "lists"), so an ACTIVE
// entry is a web page at /pages/lists/<handle> for any visitor.
// Unpublishing sets the entry DRAFT: the page goes away and storefront
// reads stop returning it, but the mirror is kept for a re-publish.
// Items are mirrored as one string, entries joined by "|", each entry
// "<protocol handle>~<protocol title>" — the same encoding the theme
// already splits on for its Completed block.
function slugifyListName(name) {
  const s = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'list';
}

function listEntryHandle(customerId, name) {
  return `m${customerId}-${slugifyListName(name)}`;
}

function encodeListItems(items) {
  return asArray(items)
    .filter((e) => e && e.p)
    .map((e) => `${e.p}~${cleanTitle(e.t)}`)
    .join('|');
}

const LIST_BY_HANDLE = `
  query SfhListByHandle($handle: MetaobjectHandleInput!) {
    metaobjectByHandle(handle: $handle) {
      id
      handle
    }
  }`;

async function handleListPublish(ctx, body) {
  const name = cleanText(body.name, 80);
  if (!name) return [400, { ok: false, error: 'name_required' }];
  if (typeof body.public !== 'boolean') return [400, { ok: false, error: 'public_required' }];
  const wantPublic = body.public;
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && l.name);
  const list = lists.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (!list) return [404, { ok: false, error: 'list_not_found' }];
  const handle = listEntryHandle(ctx.customerId, list.name);
  const found = await adminGraphQL(LIST_BY_HANDLE, {
    handle: { type: 'sfh_list', handle },
  });
  const existing = found.metaobjectByHandle;
  if (wantPublic) {
    const listFields = [
      { key: 'owner_id', value: String(ctx.customerId) },
      { key: 'owner_name', value: memberDisplayName(customer) },
      { key: 'name', value: list.name },
      { key: 'items', value: encodeListItems(list.items) },
      { key: 'date', value: todayInShopTz() },
    ];
    if (existing) {
      const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
        id: existing.id,
        metaobject: {
          fields: listFields,
          capabilities: { publishable: { status: 'ACTIVE' } },
        },
      });
      assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_list');
    } else {
      const created = await adminGraphQL(REVIEW_CREATE, {
        metaobject: {
          type: 'sfh_list',
          handle,
          capabilities: { publishable: { status: 'ACTIVE' } },
          fields: listFields,
        },
      });
      assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_list');
    }
    return [200, { ok: true, name: list.name, public: true, handle, url: `/pages/lists/${handle}` }];
  }
  if (existing) {
    const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
      id: existing.id,
      metaobject: { capabilities: { publishable: { status: 'DRAFT' } } },
    });
    assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_list unpublish');
  }
  return [200, { ok: true, name: list.name, public: false, handle, url: null }];
}

/* ------------------------------------------------------------------ */
/* Study suggestions                                                   */
/* ------------------------------------------------------------------ */

// Suggestions are named by their numeric metaobject id (the theme
// sends metaobject.system.id). A full GID is accepted and normalised.
function cleanMetaobjectId(v) {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const m = s.match(/^gid:\/\/shopify\/Metaobject\/(\d+)$/);
  if (m) return m[1];
  return /^\d{1,20}$/.test(s) ? s : null;
}

const SUGGESTION_BY_ID = `
  query SfhSuggestionById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      voteCount: field(key: "vote_count") { value }
    }
  }`;

async function handleSuggest(ctx, body) {
  const title = cleanText(body.title, 200);
  if (!title) return [400, { ok: false, error: 'title_required' }];
  // The link is stored as given — a URL or a DOI. It is optional and
  // length-capped; the board links a bare DOI through doi.org.
  const link = cleanText(body.link, 500);
  const { customer } = await readCustomer(ctx.customerGid);
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_suggestion',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields: [
        { key: 'title', value: title },
        { key: 'link', value: link },
        { key: 'member_id', value: String(ctx.customerId) },
        { key: 'member_name', value: memberDisplayName(customer) },
        { key: 'vote_count', value: '0' },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_suggestion');
  const gid = created.metaobjectCreate.metaobject.id;
  return [200, { ok: true, suggestion_id: gid, id: cleanMetaobjectId(gid) }];
}

async function handleSuggestionVote(ctx, body) {
  const suggestionId = cleanMetaobjectId(body.suggestion_id);
  if (!suggestionId) return [400, { ok: false, error: 'bad_suggestion_id' }];
  if (typeof body.on !== 'boolean') return [400, { ok: false, error: 'on_required' }];
  const on = body.on;
  const data = await adminGraphQL(SUGGESTION_BY_ID, {
    id: `gid://shopify/Metaobject/${suggestionId}`,
  });
  const suggestion = data.metaobject;
  if (!suggestion || suggestion.type !== 'sfh_suggestion') {
    return [404, { ok: false, error: 'suggestion_not_found' }];
  }
  const current = suggestion.voteCount ? Number(suggestion.voteCount.value || 0) || 0 : 0;
  const { fields } = await readCustomer(ctx.customerGid);
  const voted = asArray(fields.suggestion_votes).map(String);
  const has = voted.includes(suggestionId);
  if (on === has) return [200, { ok: true, on, vote_count: current }];
  const next = on ? [...voted, suggestionId] : voted.filter((x) => x !== suggestionId);
  const count = Math.max(0, current + (on ? 1 : -1));
  await writeCustomerField(ctx.customerGid, 'suggestion_votes', next);
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${suggestionId}`,
    metaobject: { fields: [{ key: 'vote_count', value: String(count) }] },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_suggestion vote_count');
  return [200, { ok: true, on, vote_count: count }];
}

/* ------------------------------------------------------------------ */
/* Article submissions (the researcher journal portal)                 */
/*                                                                     */
/*   /submission — a signed-in researcher submits an article for       */
/*   review, with a chance to be published in the journal. Stored as   */
/*   an sfh_submission metaobject (admin-only, storefront NONE) with   */
/*   status "received"; the owner moves it through in_review,          */
/*   accepted and declined in Admin → Content → Metaobjects, and       */
/*   reads new arrivals in the daily mail sweep like support and       */
/*   feedback. The service emails nothing itself.                      */
/*   /submissions — the same signed-in member lists THEIR OWN          */
/*   submissions with their statuses, newest first. Identity comes     */
/*   from the signed proxy parameters only, and the list is filtered   */
/*   to the caller's own member_id, so no one can read another         */
/*   researcher's submissions through it.                              */
/* ------------------------------------------------------------------ */

const SUBMISSION_CREATE = `
  mutation SfhSubmissionCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

const SUBMISSIONS_LIST = `
  query SfhSubmissions($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        memberId: field(key: "member_id") { value }
        title: field(key: "title") { value }
        authors: field(key: "authors") { value }
        status: field(key: "status") { value }
        linkedSuggestion: field(key: "linked_suggestion") { value }
        date: field(key: "date") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function handleSubmission(ctx, body) {
  const title = cleanText(body.title, 300);
  if (!title) return [400, { ok: false, error: 'title_required' }];
  const authors = cleanText(body.authors, 300);
  if (!authors) return [400, { ok: false, error: 'authors_required' }];
  const abstract = cleanText(body.abstract, 5000);
  if (!abstract) return [400, { ok: false, error: 'abstract_required' }];
  const manuscriptUrl = cleanText(body.manuscript_url, 500);
  if (!manuscriptUrl) return [400, { ok: false, error: 'manuscript_url_required' }];
  if (!/^https?:\/\/\S+$/i.test(manuscriptUrl)) {
    return [400, { ok: false, error: 'bad_manuscript_url' }];
  }
  // Submissions carry no category: a category sent by an older form
  // is accepted and ignored, and nothing is stored for it.
  // Optional: the suggestion this article answers, named by its
  // numeric metaobject id (a full GID is accepted and normalised,
  // the same rule as suggestion votes). Anything else is refused
  // rather than stored as noise.
  let linkedSuggestion = '';
  if (body.linked_suggestion !== undefined && body.linked_suggestion !== null && String(body.linked_suggestion).trim() !== '') {
    linkedSuggestion = cleanMetaobjectId(body.linked_suggestion);
    if (!linkedSuggestion) return [400, { ok: false, error: 'bad_linked_suggestion' }];
  }
  // The form's Institution field feeds the metaobject's institution
  // field; an affiliations value is accepted as an alias for the
  // same thing.
  const institution = cleanText(body.institution, 200) || cleanText(body.affiliations, 200);
  const { customer } = await readCustomer(ctx.customerGid);
  const created = await adminGraphQL(SUBMISSION_CREATE, {
    metaobject: {
      type: 'sfh_submission',
      fields: [
        { key: 'title', value: title },
        { key: 'authors', value: authors },
        { key: 'abstract', value: abstract },
        { key: 'manuscript_url', value: manuscriptUrl },
        { key: 'linked_suggestion', value: linkedSuggestion },
        { key: 'member_id', value: String(ctx.customerId) },
        { key: 'member_name', value: memberDisplayName(customer) },
        { key: 'institution', value: institution },
        { key: 'status', value: 'received' },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_submission');
  const gid = created.metaobjectCreate.metaobject.id;
  return [200, { ok: true, submission_id: gid, id: cleanMetaobjectId(gid), status: 'received' }];
}

async function handleSubmissions(ctx, body) {
  const mine = [];
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(SUBMISSIONS_LIST, {
      type: 'sfh_submission',
      first: 100,
      after,
    });
    for (const node of data.metaobjects.nodes) {
      if (node.memberId && node.memberId.value === String(ctx.customerId)) {
        mine.push({
          id: cleanMetaobjectId(node.id),
          title: node.title ? node.title.value || '' : '',
          authors: node.authors ? node.authors.value || '' : '',
          status: node.status ? node.status.value || 'received' : 'received',
          linked_suggestion: node.linkedSuggestion ? node.linkedSuggestion.value || '' : '',
          date: node.date ? node.date.value || '' : '',
        });
      }
    }
    hasNext = data.metaobjects.pageInfo.hasNextPage;
    after = data.metaobjects.pageInfo.endCursor;
  }
  // Newest first: by date, then by id (later submissions carry the
  // larger metaobject id).
  mine.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return Number(b.id || 0) - Number(a.id || 0);
  });
  return [200, { ok: true, submissions: mine.slice(0, 100) }];
}

/* ------------------------------------------------------------------ */
/* Search engines (public — no member identity)                        */
/*                                                                     */
/* The two front doors of the platform, behind the same app proxy:     */
/*   /research-search — the Research Database. Queries the free        */
/*     public APIs of PubMed, Europe PMC, Semantic Scholar and         */
/*     OpenAlex, merges and dedupes the records, and classifies each   */
/*     paper's study design from its publication-type metadata onto    */
/*     the platform's strength scale.                                  */
/*   /protocol-search — Run Protocols. Searches the protocols that     */
/*     exist as products on the store and ranks them against the       */
/*     problem text.                                                   */
/* Search is public (the squares and the header search serve visitors  */
/* too), so these routes take no identity — but the request still      */
/* arrives through Shopify's proxy, so its signature is verified       */
/* exactly as for member writes, and the routes are rate limited.      */
/* Nothing is cached across requests except the protocol catalogue     */
/* (60 seconds) and nothing is invented: a source that fails is        */
/* reported in the response's sources map, and a search with no        */
/* matches returns an empty result list.                               */
/* ------------------------------------------------------------------ */

async function fetchRawText(url, { timeoutMs = 9000, retries = 1, headers = null } = {}) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'SFH-Research-Search/1.0 (studyforahead.com)',
          Accept: 'application/json, text/xml, */*',
          ...(headers || {}),
        },
      });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        // Keep the API's own explanation (e.g. OpenAlex's rate-limit
        // message) so a failure states its reason, not just its code.
        let detail = '';
        try {
          const parsed = JSON.parse(await res.text());
          if (parsed && parsed.message) detail = `: ${String(parsed.message).slice(0, 160)}`;
        } catch {
          /* non-JSON or unreadable error body — the status code stands */
        }
        lastErr = new Error(`HTTP ${res.status}${detail}`);
        await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      clearTimeout(timer);
      lastErr =
        err && err.name === 'AbortError' ? new Error(`timeout after ${timeoutMs}ms`) : err;
      if (i < retries) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function fetchJson(url, opts) {
  return JSON.parse(await fetchRawText(url, opts));
}

/* --- Study design classification ---------------------------------- */
/* The platform's strength scale, from the study design recorded in   */
/* the paper's own metadata (the same mapping the protocol page's     */
/* Study Conditions scale uses):                                      */
/*   Meta-analysis                -> Strongest                        */
/*   Randomised controlled trial  -> Strong                           */
/*   Controlled trial / observational -> Moderate                     */
/*   Case report / review / other / unrecorded -> Weak                */

const STRENGTH_ORDER = { Weak: 1, Moderate: 2, Strong: 3, Strongest: 4 };

function classifyDesign(types) {
  let best = null;
  for (const raw of types || []) {
    const t = String(raw).toLowerCase();
    let s = 'Weak';
    if (/meta[-\s]?analysis|metaanalysis/.test(t)) s = 'Strongest';
    else if (/randomi[sz]ed controlled trial/.test(t)) s = 'Strong';
    else if (
      /controlled clinical trial|controlled trial|clinical trial|observational|cohort|case-control|cross-sectional|prospective studies|retrospective studies|comparative study/.test(t)
    ) {
      s = 'Moderate';
    }
    if (!best || STRENGTH_ORDER[s] > STRENGTH_ORDER[best.strength]) {
      best = { strength: s, basisType: String(raw) };
    }
  }
  if (!best) return { strength: 'Weak', basisType: null };
  return best;
}

/* --- Subject metadata (MeSH) --------------------------------------- */
/* Subjects, age group and sex come only from the record's own MeSH  */
/* descriptors: PubMed's check tags and headings, and the same       */
/* vocabulary on Europe PMC's core records. Nothing is inferred      */
/* from title or abstract text. A record whose sources carry no      */
/* MeSH gets empty lists: the papers page renders no chips for an    */
/* empty group and the record matches no choice in that filter       */
/* group. Semantic Scholar and OpenAlex carry no MeSH, so their      */
/* records always arrive empty here.                                 */
/*                                                                   */
/* Mice are split out of the animal evidence: a record counts as     */
/* Mice when any descriptor is "Mice" or a "Mice, ..." strain or     */
/* variant. Other Animals is animal evidence that is not (only)      */
/* mice: a non-mice animal descriptor, or the Animals check tag on   */
/* a record with no mice descriptors. A record can carry several     */
/* subject values at once (a paper can be Humans and Mice). Age      */
/* groups are the seven MeSH groups, kept separate.                  */

const MESH_CELLS = new Set([
  'cell line',
  'cell line, tumor',
  'cells, cultured',
  'tumor cells, cultured',
  'in vitro techniques',
  'cell culture techniques',
  'primary cell culture',
]);
const MESH_OTHER_ANIMALS = new Set([
  'rats',
  'dogs',
  'cats',
  'rabbits',
  'swine',
  'cattle',
  'sheep',
  'goats',
  'horses',
  'chickens',
  'guinea pigs',
  'cricetinae',
  'mesocricetus',
  'ferrets',
  'monkeys',
  'primates',
  'zebrafish',
  'drosophila',
  'drosophila melanogaster',
  'xenopus',
  'xenopus laevis',
  'caenorhabditis elegans',
  'animals, domestic',
  'animals, laboratory',
  'animals, newborn',
  'animals, wild',
  'animals, zoo',
  'disease models, animal',
]);

function isMiceDescriptor(d) {
  return d === 'mice' || d.startsWith('mice,');
}

function isOtherAnimalDescriptor(d) {
  return MESH_OTHER_ANIMALS.has(d) || d.startsWith('rats,');
}

function meshAgeGroup(d) {
  if (d === 'infant' || d.startsWith('infant,')) return 'infant';
  if (d === 'child' || d.startsWith('child,')) return 'child';
  if (d === 'adolescent') return 'adolescent';
  if (d === 'young adult') return 'young_adult';
  if (d === 'adult') return 'adult';
  if (d === 'middle aged') return 'middle_aged';
  if (d === 'aged' || d.startsWith('aged,')) return 'aged';
  return null;
}

function subjectTagsFromMesh(descriptors) {
  const subjects = new Set();
  const ageGroups = new Set();
  const sex = new Set();
  let animalsTag = false;
  let mice = false;
  let otherAnimal = false;
  for (const raw of descriptors || []) {
    const d = String(raw).toLowerCase().replace(/\s+/g, ' ').trim();
    if (d === 'humans') subjects.add('humans');
    else if (MESH_CELLS.has(d)) subjects.add('cells');
    if (d === 'animals') animalsTag = true;
    if (isMiceDescriptor(d)) mice = true;
    else if (isOtherAnimalDescriptor(d)) otherAnimal = true;
    const age = meshAgeGroup(d);
    if (age) ageGroups.add(age);
    if (d === 'male') sex.add('male');
    else if (d === 'female') sex.add('female');
  }
  if (mice) subjects.add('mice');
  if (otherAnimal || (animalsTag && !mice)) subjects.add('other_animals');
  return {
    subjects: ['humans', 'mice', 'cells', 'other_animals'].filter((v) => subjects.has(v)),
    age_groups: ['infant', 'child', 'adolescent', 'young_adult', 'adult', 'middle_aged', 'aged'].filter((v) =>
      ageGroups.has(v)
    ),
    sex: ['male', 'female'].filter((v) => sex.has(v)),
  };
}

/* --- Query handling ------------------------------------------------ */

const SEARCH_STOPWORDS = new Set(
  ('the a an of to in on for and or is are was were be been being does do did can could will would ' +
    'you your it its that this with from by at as if than then so such into over under after before ' +
    'during per vs study studies research show shows showed claim claims says said really actually just ' +
    'what when where which who whom why how any all each more most other some no not only also')
    .split(' ')
);

function keyTerms(query) {
  const seen = new Set();
  const terms = [];
  for (const w of String(query).toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 3 && !SEARCH_STOPWORDS.has(w) && !seen.has(w)) {
      seen.add(w);
      terms.push(w);
    }
  }
  return terms.slice(0, 8);
}

const CLAIM_MARKERS =
  /\b(makes?|causes?|caused|improves?|improved|reduces?|reduced|increases?|increased|helps?|boosts?|prevents?|cures?|leads?\s+to)\b/i;

function truncateAbstract(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= 700) return t;
  const cut = t.slice(0, 700);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : 700)}…`;
}

function cleanAuthors(list) {
  const names = (list || []).map((a) => String(a || '').trim()).filter(Boolean);
  return { authors: names.slice(0, 8), authors_more: names.length > 8 };
}

/* --- PubMed (NCBI E-utilities) ------------------------------------- */

function xmlUnescape(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function xmlClean(s) {
  return xmlUnescape(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function xmlFirst(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? xmlClean(m[1]) : '';
}

function xmlAll(block, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(block)) !== null) out.push(m[1]);
  return out;
}

async function searchPubMed(terms) {
  const esearch = await fetchJson(
    'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=50&sort=relevance&term=' +
      encodeURIComponent(terms)
  );
  const ids = (esearch.esearchresult && esearch.esearchresult.idlist) || [];
  if (ids.length === 0) return [];
  const xml = await fetchRawText(
    'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&id=' +
      ids.join(',')
  );
  const records = [];
  for (const block of xmlAll(xml, 'PubmedArticle')) {
    const title = xmlFirst(block, 'ArticleTitle');
    if (!title) continue;
    const authors = xmlAll(block, 'Author').map((a) => {
      const last = xmlFirst(a, 'LastName');
      const init = xmlFirst(a, 'Initials');
      return [last, init].filter(Boolean).join(' ');
    });
    const abstractParts = [];
    const absRe = /<AbstractText(?:\s([^>]*))?>([\s\S]*?)<\/AbstractText>/g;
    let absM;
    while ((absM = absRe.exec(block)) !== null) {
      const labelM = (absM[1] || '').match(/Label="([^"]*)"/);
      const text = xmlClean(absM[2]);
      if (text) abstractParts.push(labelM ? `${labelM[1]}: ${text}` : text);
    }
    const journalBlock = (block.match(/<Journal>([\s\S]*?)<\/Journal>/) || [])[1] || '';
    const journal = xmlFirst(journalBlock, 'Title') || xmlFirst(journalBlock, 'ISOAbbreviation');
    const pubDateBlock = (block.match(/<PubDate>([\s\S]*?)<\/PubDate>/) || [])[1] || '';
    let year = xmlFirst(pubDateBlock, 'Year');
    if (!year) {
      const md = xmlFirst(pubDateBlock, 'MedlineDate');
      const ym = md.match(/\d{4}/);
      year = ym ? ym[0] : '';
    }
    const doiM =
      block.match(/<ELocationID[^>]*EIdType="doi"[^>]*>([^<]+)<\/ELocationID>/) ||
      block.match(/<ArticleId[^>]*IdType="doi"[^>]*>([^<]+)<\/ArticleId>/);
    const pmidM = block.match(/<PMID[^>]*>(\d+)<\/PMID>/);
    const doi = doiM ? xmlClean(doiM[1]) : '';
    records.push({
      title,
      ...cleanAuthors(authors),
      journal,
      year: year ? Number(year) || year : null,
      doi,
      link: doi
        ? `https://doi.org/${doi}`
        : pmidM
          ? `https://pubmed.ncbi.nlm.nih.gov/${pmidM[1]}/`
          : '',
      abstract: truncateAbstract(abstractParts.join(' ')),
      types: xmlAll(block, 'PublicationType').map(xmlClean),
      ...subjectTagsFromMesh(xmlAll(block, 'DescriptorName').map(xmlClean)),
      source: 'PubMed',
    });
  }
  return records;
}

/* --- Europe PMC ----------------------------------------------------- */

async function searchEuropePmc(terms) {
  // resultType=core at pageSize 50 is a ~300KB body; on a slow network
  // it outruns the shared 9s default and the fetch aborts mid-download
  // (measured locally), so this source gets a longer timeout.
  const data = await fetchJson(
    'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=50&query=' +
      encodeURIComponent(terms),
    { timeoutMs: 30000 }
  );
  const list = (data.resultList && data.resultList.result) || [];
  return list
    .filter((r) => r && r.title)
    .map((r) => {
      const authors =
        r.authorList && r.authorList.author
          ? r.authorList.author.map((a) => a.fullName)
          : String(r.authorString || '').split(',').map((s) => s.trim());
      const doi = r.doi || '';
      const meshNames = ((r.meshHeadingList && r.meshHeadingList.meshHeading) || [])
        .map((h) => h && h.descriptorName)
        .filter(Boolean);
      return {
        title: String(r.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors(authors),
        journal: (r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title) || '',
        year: r.pubYear ? Number(r.pubYear) || r.pubYear : null,
        doi,
        link: doi
          ? `https://doi.org/${doi}`
          : r.id
            ? `https://europepmc.org/article/MED/${r.id}`
            : '',
        abstract: truncateAbstract(xmlClean(r.abstractText || '')),
        types: (r.pubTypeList && r.pubTypeList.pubType) || [],
        // Open access is what the record itself says: Europe PMC's
        // isOpenAccess flag, or a full-text URL on the record. The
        // field is set only when true, so the papers page can tag a
        // record "Free full text" without ever guessing.
        ...(r.isOpenAccess === 'Y' ||
        ((r.fullTextUrlList && r.fullTextUrlList.fullTextUrl) || []).length > 0
          ? { free_full_text: true }
          : {}),
        // A preprint is a record Europe PMC carries from a preprint
        // server (source PPR) or types as one. Set only when true.
        ...(r.source === 'PPR' ||
        ((r.pubTypeList && r.pubTypeList.pubType) || []).some((t) => /preprint/i.test(String(t)))
          ? { preprint: true }
          : {}),
        ...subjectTagsFromMesh(meshNames),
        source: 'Europe PMC',
      };
    });
}

/* --- Semantic Scholar ------------------------------------------------ */

async function searchSemanticScholar(terms) {
  const data = await fetchJson(
    'https://api.semanticscholar.org/graph/v1/paper/search?limit=50&fields=title,authors,year,abstract,externalIds,venue,publicationTypes,url&query=' +
      encodeURIComponent(terms),
    {
      retries: 2,
      // The unauthenticated pool is shared and answers 429 under load;
      // a free API key (x-api-key) gives the service its own limit.
      headers: CONFIG.semanticScholarApiKey ? { 'x-api-key': CONFIG.semanticScholarApiKey } : null,
    }
  );
  const list = data.data || [];
  return list
    .filter((p) => p && p.title)
    .map((p) => {
      const doi = (p.externalIds && p.externalIds.DOI) || '';
      return {
        title: String(p.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors((p.authors || []).map((a) => a.name)),
        journal: p.venue || '',
        year: p.year || null,
        doi,
        link: doi ? `https://doi.org/${doi}` : p.url || '',
        abstract: truncateAbstract(p.abstract || ''),
        types: p.publicationTypes || [],
        source: 'Semantic Scholar',
      };
    });
}

/* --- OpenAlex --------------------------------------------------------- */

function openAlexAbstract(work) {
  const idx = work.abstract_inverted_index;
  if (!idx) return '';
  const positions = [];
  for (const [word, places] of Object.entries(idx)) {
    for (const pos of places) positions[pos] = word;
  }
  return positions.filter(Boolean).join(' ');
}

async function searchOpenAlex(terms) {
  // Anonymous OpenAlex calls count against a daily budget shared by
  // every user of the caller's IP (its 429 body says so), which a cloud
  // host's shared egress exhausts; a free API key gives the service its
  // own budget. The mailto (polite pool) is kept either way.
  const data = await fetchJson(
    'https://api.openalex.org/works?per-page=50&mailto=letters@studyforahead.com&search=' +
      encodeURIComponent(terms) +
      (CONFIG.openAlexApiKey ? `&api_key=${encodeURIComponent(CONFIG.openAlexApiKey)}` : ''),
    { retries: 2 }
  );
  const list = data.results || [];
  return list
    .filter((w) => w && w.title)
    .map((w) => {
      const doi = String(w.doi || '').replace(/^https?:\/\/doi\.org\//, '');
      const types = [];
      if (w.type) types.push(w.type);
      return {
        title: String(w.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors((w.authorships || []).map((a) => a.author && a.author.display_name)),
        journal:
          (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || '',
        year: w.publication_year || null,
        doi,
        link: doi ? `https://doi.org/${doi}` : w.id || '',
        abstract: truncateAbstract(openAlexAbstract(w)),
        types,
        // OpenAlex's own citation count for the work; carried only
        // when the record has one, so the papers page's "Cited N
        // times — OpenAlex" line never appears without it.
        ...(typeof w.cited_by_count === 'number' ? { cited_by: w.cited_by_count } : {}),
        source: 'OpenAlex',
      };
    });
}

/* --- Merge + dedupe ---------------------------------------------------- */

function dedupeKey(rec) {
  if (rec.doi) return `doi:${rec.doi.toLowerCase().replace(/^https?:\/\/doi\.org\//, '').trim()}`;
  return `title:${rec.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

function mergeRecords(records) {
  const byKey = new Map();
  for (const rec of records) {
    const key = dedupeKey(rec);
    // Each source returns its list relevance-ranked; a record earns
    // points for every source that surfaced it and how high it sat.
    const relevance = 50 - (rec._rank || 0);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...rec,
        sources: [rec.source],
        types: [...(rec.types || [])],
        subjects: [...(rec.subjects || [])],
        age_groups: [...(rec.age_groups || [])],
        sex: [...(rec.sex || [])],
        _relevance: relevance,
      });
      continue;
    }
    existing._relevance += relevance;
    if (!existing.abstract && rec.abstract) existing.abstract = rec.abstract;
    if (existing.abstract && rec.abstract && rec.abstract.length > existing.abstract.length) {
      existing.abstract = rec.abstract;
    }
    if (!existing.journal && rec.journal) existing.journal = rec.journal;
    if (!existing.year && rec.year) existing.year = rec.year;
    if (!existing.link && rec.link) existing.link = rec.link;
    if ((!existing.authors || existing.authors.length === 0) && rec.authors && rec.authors.length) {
      existing.authors = rec.authors;
      existing.authors_more = rec.authors_more;
    }
    for (const t of rec.types || []) {
      if (!existing.types.includes(t)) existing.types.push(t);
    }
    for (const field of ['subjects', 'age_groups', 'sex']) {
      for (const v of rec[field] || []) {
        if (!existing[field].includes(v)) existing[field].push(v);
      }
    }
    // The new record-level flags merge by their own rules: the
    // citation count keeps the highest figure any source reported,
    // and the two booleans are true if any source said so.
    if (
      typeof rec.cited_by === 'number' &&
      (typeof existing.cited_by !== 'number' || rec.cited_by > existing.cited_by)
    ) {
      existing.cited_by = rec.cited_by;
    }
    if (rec.free_full_text) existing.free_full_text = true;
    if (rec.preprint) existing.preprint = true;
    if (!existing.sources.includes(rec.source)) existing.sources.push(rec.source);
  }
  const merged = [...byKey.values()].map((rec) => {
    const { strength, basisType } = classifyDesign(rec.types);
    return {
      title: rec.title,
      authors: rec.authors || [],
      authors_more: !!rec.authors_more,
      journal: rec.journal || '',
      year: rec.year || null,
      doi: rec.doi || '',
      link: rec.link || '',
      abstract: rec.abstract || '',
      strength,
      strength_basis: basisType
        ? `Classified from the record's publication type: ${basisType}.`
        : 'No publication type on the record; classified Weak.',
      publication_types: rec.types,
      subjects: rec.subjects || [],
      age_groups: rec.age_groups || [],
      sex: rec.sex || [],
      ...(typeof rec.cited_by === 'number' ? { cited_by: rec.cited_by } : {}),
      ...(rec.free_full_text ? { free_full_text: true } : {}),
      ...(rec.preprint ? { preprint: true } : {}),
      sources: rec.sources,
      _relevance: rec._relevance || 0,
    };
  });
  merged.sort((a, b) => {
    const r = (b._relevance || 0) - (a._relevance || 0);
    if (r !== 0) return r;
    const s = STRENGTH_ORDER[b.strength] - STRENGTH_ORDER[a.strength];
    if (s !== 0) return s;
    return (Number(b.year) || 0) - (Number(a.year) || 0);
  });
  for (const rec of merged) delete rec._relevance;
  return merged;
}

async function handleResearchSearch(ctx, body) {
  const query = cleanText(body.query, 300);
  if (!query) return [400, { ok: false, error: 'query_required' }];
  const words = query.split(/\s+/).filter(Boolean);
  const mode = words.length >= 5 || CLAIM_MARKERS.test(query) ? 'claim' : 'topic';
  const terms = keyTerms(query).join(' ') || query;
  const sources = [
    ['pubmed', searchPubMed],
    ['europe_pmc', searchEuropePmc],
    ['semantic_scholar', searchSemanticScholar],
    ['openalex', searchOpenAlex],
  ];
  const settled = await Promise.allSettled(sources.map(([, fn]) => fn(terms)));
  const status = {};
  const all = [];
  settled.forEach((res, i) => {
    const name = sources[i][0];
    if (res.status === 'fulfilled') {
      status[name] = 'ok';
      res.value.forEach((rec, idx) => {
        rec._rank = idx;
        all.push(rec);
      });
    } else {
      // A failed source states its reason in the map, not just "error":
      // the theme only checks for 'ok', so the detail is safe to carry.
      status[name] = `error: ${(res.reason && res.reason.message) || 'fetch failed'}`;
      console.error(`research-search ${name}: ${res.reason && res.reason.message}`);
    }
  });
  if (all.length === 0 && Object.values(status).every((s) => s !== 'ok')) {
    return [502, { ok: false, error: 'sources_unavailable', sources: status }];
  }
  const results = mergeRecords(all).slice(0, 100);
  // Run this study: a result whose DOI is the paper behind one of
  // the store's protocols carries that protocol's handle, so the
  // papers page can link straight to it. The map is built from the
  // DOI inside each product's sfh citation (the same catalogue the
  // protocol search reads, cached for 60 seconds). A catalogue
  // failure never fails the search — the links simply do not ride.
  try {
    const doiMap = await loadProtocolDoiMap();
    for (const rec of results) {
      if (!rec.doi) continue;
      const handle = doiMap.get(
        rec.doi.toLowerCase().replace(/^https?:\/\/doi\.org\//, '').trim()
      );
      if (handle) rec.protocol_handle = handle;
    }
  } catch (err) {
    console.error(`research-search protocol map: ${err && err.message}`);
  }
  return [200, { ok: true, query, mode, terms, results, sources: status }];
}

async function loadProtocolDoiMap() {
  const { products } = await loadProtocolCatalogue();
  const map = new Map();
  for (const p of products) {
    const citation = p.fields && p.fields.citation;
    if (!citation) continue;
    const m = String(citation).match(/10\.\d{4,9}\/[^\s;,]+/);
    if (!m) continue;
    const doi = m[0].replace(/[.)\]]+$/, '').toLowerCase();
    if (doi && !map.has(doi)) map.set(doi, p.handle);
  }
  return map;
}

/* --- Protocol search ---------------------------------------------------- */

const PROTOCOLS_QUERY = `
  query SfhProtocols($first: Int!) {
    products(first: $first) {
      nodes {
        title
        handle
        description
        tags
        metafields(namespace: "sfh", first: 25) {
          nodes { key value }
        }
      }
    }
  }`;

const REVIEW_COUNTS_QUERY = `
  query SfhReviewCounts($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        protocolHandle: field(key: "protocol_handle") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

let protocolCatalogueCache = null;

async function loadProtocolCatalogue() {
  if (protocolCatalogueCache && Date.now() - protocolCatalogueCache.at < 60_000) {
    return protocolCatalogueCache;
  }
  const data = await adminGraphQL(PROTOCOLS_QUERY, { first: 100 });
  const reviewCounts = {};
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const page = await adminGraphQL(REVIEW_COUNTS_QUERY, {
      type: 'sfh_review',
      first: 100,
      after,
    });
    for (const node of page.metaobjects.nodes) {
      const h = node.protocolHandle && node.protocolHandle.value;
      if (h) reviewCounts[h] = (reviewCounts[h] || 0) + 1;
    }
    hasNext = page.metaobjects.pageInfo.hasNextPage;
    after = page.metaobjects.pageInfo.endCursor;
  }
  const products = (data.products.nodes || []).map((p) => {
    const fields = {};
    for (const mf of (p.metafields && p.metafields.nodes) || []) fields[mf.key] = mf.value;
    const pctRaw = fields.worked_pct;
    const pct = pctRaw === undefined || pctRaw === '' ? null : Number(pctRaw);
    return {
      title: p.title,
      handle: p.handle,
      description: p.description || '',
      tags: p.tags || [],
      fields,
      worked_pct: Number.isFinite(pct) ? pct : null,
      review_count: reviewCounts[p.handle] || 0,
    };
  });
  protocolCatalogueCache = { at: Date.now(), products };
  return protocolCatalogueCache;
}

function tokenizeForSearch(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !SEARCH_STOPWORDS.has(w));
}

async function handleProtocolSearch(ctx, body) {
  const problem = cleanText(body.problem || body.query, 300);
  if (!problem) return [400, { ok: false, error: 'query_required' }];
  const queryTokens = [...new Set(tokenizeForSearch(problem))];
  if (queryTokens.length === 0) {
    return [200, { ok: true, query: problem, results: [], total_protocols: 0 }];
  }
  const { products } = await loadProtocolCatalogue();
  const scored = [];
  for (const p of products) {
    const titleTokens = new Set(tokenizeForSearch(p.title));
    const tagTokens = new Set(tokenizeForSearch([...p.tags, p.fields.category || '', p.fields.topic || '', p.fields.topics || ''].join(' ')));
    const bodyTokens = new Set(
      tokenizeForSearch(
        [p.description, p.fields.claim_line || '', p.fields.study_summary || '', p.fields.you_need || ''].join(' ')
      )
    );
    let score = 0;
    const matched = [];
    for (const t of queryTokens) {
      let w = 0;
      if (titleTokens.has(t)) w = 3;
      else if (tagTokens.has(t)) w = 2;
      else if (bodyTokens.has(t)) w = 1;
      if (w > 0) {
        score += w;
        matched.push(t);
      }
    }
    if (score > 0) {
      scored.push({
        title: p.title,
        handle: p.handle,
        url: `/products/${p.handle}`,
        worked_pct: p.worked_pct,
        review_count: p.review_count,
        matched,
        score,
      });
    }
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pa = a.worked_pct === null ? -1 : a.worked_pct;
    const pb = b.worked_pct === null ? -1 : b.worked_pct;
    if (pb !== pa) return pb - pa;
    if (b.review_count !== a.review_count) return b.review_count - a.review_count;
    return a.title.localeCompare(b.title);
  });
  return [
    200,
    {
      ok: true,
      query: problem,
      results: scored.map(({ score, ...rest }) => rest),
      total_protocols: products.length,
    },
  ];
}

/* --- Recommendations and view tracking ---------------------------------- */
/*                                                                        */
/*   /recommendations — the protocol page's More Protocols rail. The      */
/*   request arrives through the signed proxy like every other route,     */
/*   so a signed-in member's identity is available from                   */
/*   logged_in_customer_id, but the route also answers signed out.        */
/*   Personal mode (member with history): protocols sharing               */
/*   category/topics with the ones they marked Worked rank first,         */
/*   then ones sharing category/topics with the ones they liked or        */
/*   saved, then the rest of the catalogue by Worked percentage and       */
/*   like count. The current protocol and everything the member has       */
/*   reviewed, liked, saved or viewed is excluded — viewed protocols      */
/*   are excluded outright rather than held back as filler, because       */
/*   the catalogue is large enough that the rail never needs them.        */
/*   Fallback mode (no member, or a member with no reviews, likes or      */
/*   saves yet): the catalogue by Worked percentage, then like count,     */
/*   current protocol excluded. The response names its mode so the        */
/*   theme can apply the visitor's browser-local seen list on top of      */
/*   a fallback answer.                                                   */
/*                                                                        */
/*   /seen — view tracking. A signed-in member's browser posts the        */
/*   protocol handle on page load; the handle is appended to (or          */
/*   refreshed in) the member's sfh.viewed metafield, capped at the       */
/*   most recent 200. Signed out, the call is a no-op: visitors keep       */
/*   their seen list in their own browser instead.                        */
/* ------------------------------------------------------------------------ */

const MEMBER_REVIEWS_QUERY = `
  query SfhMemberReviews($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        protocolHandle: field(key: "protocol_handle") { value }
        worked: field(key: "worked") { value }
        memberId: field(key: "member_id") { value }
        date: field(key: "date") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// The member's own reviews as handle -> worked, the latest review per
// protocol winning (dates are YYYY-MM-DD, so they sort as strings).
async function loadMemberReviews(memberId) {
  const mine = new Map();
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const page = await adminGraphQL(MEMBER_REVIEWS_QUERY, {
      type: 'sfh_review',
      first: 100,
      after,
    });
    for (const node of page.metaobjects.nodes) {
      if (!node.memberId || node.memberId.value !== String(memberId)) continue;
      const handle = node.protocolHandle && node.protocolHandle.value;
      if (!handle) continue;
      const date = (node.date && node.date.value) || '';
      const prev = mine.get(handle);
      if (!prev || date >= prev.date) {
        mine.set(handle, {
          worked: Boolean(node.worked && node.worked.value === 'true'),
          date,
        });
      }
    }
    hasNext = page.metaobjects.pageInfo.hasNextPage;
    after = page.metaobjects.pageInfo.endCursor;
  }
  const out = new Map();
  for (const [handle, r] of mine) out.set(handle, r.worked);
  return out;
}

// Category and topic keys a protocol carries: its "Letter — Category"
// tag gives the category, other tags and the category/topic metafields
// count as topics, and so do the significant words of its title (the
// same tokeniser the protocol search uses).
function protocolAffinityKeys(p) {
  const keys = new Set();
  for (const raw of p.tags || []) {
    const tag = String(raw).trim();
    if (!tag) continue;
    if (tag.includes(' — ')) {
      keys.add(`cat:${tag.split(' — ').pop().trim().toLowerCase()}`);
    } else {
      keys.add(`tag:${tag.toLowerCase()}`);
    }
  }
  const fields = p.fields || {};
  if (fields.category) keys.add(`cat:${String(fields.category).trim().toLowerCase()}`);
  const topicText = [fields.topic || '', fields.topics || '', p.title || ''].join(' ');
  for (const tok of tokenizeForSearch(topicText)) keys.add(`topic:${tok}`);
  return keys;
}

// The platform's one effective percentage: the stored Worked share
// once a protocol has reviews, 100 before the first review.
function effectiveWorkedPct(p) {
  if (!p.review_count) return 100;
  return p.worked_pct === null || p.worked_pct === undefined ? 100 : p.worked_pct;
}

function catalogueRank(a, b, likeOf) {
  const pctDiff = effectiveWorkedPct(b) - effectiveWorkedPct(a);
  if (pctDiff !== 0) return pctDiff;
  const likeDiff = likeOf(b) - likeOf(a);
  if (likeDiff !== 0) return likeDiff;
  return a.title.localeCompare(b.title);
}

async function handleRecommendations(ctx, body) {
  const current = cleanHandle(body.current_handle || body.handle);
  if (!current) return [400, { ok: false, error: 'bad_current_handle' }];
  const { products } = await loadProtocolCatalogue();
  const likeOf = (p) => parseInt((p.fields || {}).like_count, 10) || 0;
  const byRank = (a, b) => catalogueRank(a, b, likeOf);
  const fallback = () => [
    200,
    {
      ok: true,
      mode: 'fallback',
      handles: products
        .filter((p) => p.handle !== current)
        .sort(byRank)
        .slice(0, 8)
        .map((p) => p.handle),
    },
  ];

  if (!ctx.customerGid) return fallback();

  const { fields } = await readCustomer(ctx.customerGid);
  const reviews = await loadMemberReviews(ctx.customerId);
  const liked = new Set(asArray(fields.likes).filter((h) => typeof h === 'string'));
  const saved = new Set();
  for (const e of asArray(fields.to_run)) if (e && e.p) saved.add(e.p);
  for (const list of asArray(fields.lists)) {
    for (const item of asArray(list && list.items)) if (item && item.p) saved.add(item.p);
  }
  const viewed = new Set();
  for (const e of asArray(fields.viewed)) {
    const h = e && (e.handle || e.p);
    if (typeof h === 'string' && h) viewed.add(h);
  }

  const hasHistory = reviews.size > 0 || liked.size > 0 || saved.size > 0;
  if (!hasHistory) return fallback();

  const byHandle = new Map(products.map((p) => [p.handle, p]));
  const workedKeys = new Set();
  for (const [handle, worked] of reviews) {
    if (!worked) continue;
    const p = byHandle.get(handle);
    if (p) for (const k of protocolAffinityKeys(p)) workedKeys.add(k);
  }
  const likedKeys = new Set();
  for (const handle of [...liked, ...saved]) {
    const p = byHandle.get(handle);
    if (p) for (const k of protocolAffinityKeys(p)) likedKeys.add(k);
  }
  const affinityScore = (keys, wanted) => {
    let score = 0;
    for (const k of keys) {
      if (wanted.has(k)) score += k.startsWith('cat:') ? 1000 : 1;
    }
    return score;
  };

  const excluded = new Set([current, ...reviews.keys(), ...liked, ...saved, ...viewed]);
  const candidates = [];
  for (const p of products) {
    if (excluded.has(p.handle)) continue;
    const keys = protocolAffinityKeys(p);
    const workedScore = affinityScore(keys, workedKeys);
    if (workedScore > 0) {
      candidates.push({ p, tier: 0, score: workedScore });
      continue;
    }
    const likedScore = affinityScore(keys, likedKeys);
    if (likedScore > 0) {
      candidates.push({ p, tier: 1, score: likedScore });
      continue;
    }
    candidates.push({ p, tier: 2, score: 0 });
  }
  candidates.sort(
    (a, b) => a.tier - b.tier || b.score - a.score || byRank(a.p, b.p)
  );
  return [
    200,
    { ok: true, mode: 'personal', handles: candidates.slice(0, 8).map((c) => c.p.handle) },
  ];
}

async function handleSeen(ctx, body) {
  // Visitors keep their seen list in their own browser; a signed-out
  // call writes nothing and says so.
  if (!ctx.customerGid) return [200, { ok: true, recorded: false }];
  const handle = cleanHandle(body.handle || body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_handle' }];
  const { fields } = await readCustomer(ctx.customerGid);
  let list = asArray(fields.viewed)
    .filter((e) => e && (e.handle || e.p))
    .map((e) => ({ handle: e.handle || e.p, date: e.date || '' }));
  list = list.filter((e) => e.handle !== handle);
  list.push({ handle, date: todayInShopTz() });
  if (list.length > 200) list = list.slice(list.length - 200);
  await writeCustomerField(ctx.customerGid, 'viewed', list);
  return [200, { ok: true, recorded: true }];
}

/* --- Chat (public — no member identity) --------------------------------- */
/*                                                                     */
/*   /chat — the site assistant. It answers ONLY from the platform's   */
/*   own data: protocol questions run the protocol search, research    */
/*   questions run the research search, news questions read the News   */
/*   blog, and support requests are stored as sfh_support metaobjects  */
/*   (and emailed to the support inbox when SMTP is configured). No    */
/*   external AI, nothing generated, nothing faked: a question the     */
/*   data cannot answer gets a plain "no match" or the help text.      */
/* ---------------------------------------------------------------------- */

const CHAT_HELP =
  'Ask me about protocols, research or news. Name a problem and I will find the protocol for it. Name a study topic and I will find the papers. Or pick Support and leave your email and what you need.';

const SUPPORT_PATTERNS =
  /\b(support|contact|talk to|human|real person|my account|my order|refund|password|sign[ -]?in|log[ -]?in|help desk|customer service)\b/i;
const RESEARCH_PATTERNS =
  /\b(study|studies|paper|papers|citation|citations|claim|research|journal|doi|pubmed|evidence|trial|trials|meta[-\s]?analysis)\b/i;
const NEWS_PATTERNS = /\b(news|latest story|latest article|article|articles|headline|headlines|blog)\b/i;
const PROTOCOL_PATTERNS =
  /\b(protocol|protocols|run|fix|improve|help me|sleep|insomnia|stress|anxiety|focus|concentration|memory|tired|fatigue|energy|mood|depression|pain|weight|exercise|cold|light|caffeine|dopamine|serotonin|cortisol|breathing|meditation|fasting|sauna|recovery|addiction|habit|habits|procrastination|loneliness|anger|sadness|love)\b/i;

function classifyChat(message, mode) {
  const m = String(mode || '').toLowerCase();
  if (['support', 'protocol', 'research', 'news'].includes(m)) return m;
  const text = String(message || '');
  if (SUPPORT_PATTERNS.test(text)) return 'support';
  if (RESEARCH_PATTERNS.test(text)) return 'research';
  if (NEWS_PATTERNS.test(text)) return 'news';
  if (PROTOCOL_PATTERNS.test(text)) return 'protocol';
  return 'help';
}

function cleanEmail(v) {
  const s = typeof v === 'string' ? v.trim().slice(0, 200) : '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s : null;
}

/* --- Support mail (SMTP, no dependencies) ------------------------------ */

function smtpConfigured() {
  return !!(CONFIG.smtpHost && CONFIG.smtpUser && CONFIG.smtpPass && CONFIG.smtpFrom);
}

function smtpSession(socket) {
  let buffer = '';
  const waiters = [];
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      const w = waiters[0];
      if (!w) continue;
      w.lines.push(line);
      // A reply is complete when the 4th char is a space (not '-').
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        waiters.shift();
        w.resolve(w.lines);
      }
    }
  });
  return {
    readReply() {
      return new Promise((resolve, reject) => {
        const w = { lines: [], resolve, reject };
        waiters.push(w);
        setTimeout(() => reject(new Error('smtp timeout')), 15000);
      });
    },
    async command(socketRef, line, expect) {
      socketRef.write(`${line}\r\n`);
      const lines = await this.readReply();
      const code = Number((lines[lines.length - 1] || '').slice(0, 3));
      if (expect && code !== expect) {
        throw new Error(`smtp "${line.split(' ')[0]}" -> ${lines.join(' | ')}`);
      }
      return lines;
    },
  };
}

async function sendSupportEmail({ email, message, page }) {
  if (!smtpConfigured()) return false;
  const secure = CONFIG.smtpPort === 465;
  let socket = secure
    ? tls.connect({ host: CONFIG.smtpHost, port: CONFIG.smtpPort, servername: CONFIG.smtpHost })
    : net.connect({ host: CONFIG.smtpHost, port: CONFIG.smtpPort });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once(secure ? 'secureConnect' : 'connect', resolve);
  });
  const session = smtpSession(socket);
  try {
    await session.readReply(); // greeting
    let ehlo = await session.command(socket, `EHLO ${CONFIG.shopDomain || 'localhost'}`, 250);
    if (!secure && ehlo.some((l) => /STARTTLS/i.test(l))) {
      await session.command(socket, 'STARTTLS', 220);
      socket = tls.connect({ socket, servername: CONFIG.smtpHost });
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.once('secureConnect', resolve);
      });
      // Rebind the session to the upgraded socket.
      const upgraded = smtpSession(socket);
      session.readReply = upgraded.readReply;
      session.command = upgraded.command.bind(upgraded);
      ehlo = await session.command(socket, `EHLO ${CONFIG.shopDomain || 'localhost'}`, 250);
    }
    await session.command(socket, 'AUTH LOGIN', 334);
    await session.command(socket, Buffer.from(CONFIG.smtpUser).toString('base64'), 334);
    await session.command(socket, Buffer.from(CONFIG.smtpPass).toString('base64'), 235);
    await session.command(socket, `MAIL FROM:<${CONFIG.smtpFrom}>`, 250);
    await session.command(socket, `RCPT TO:<${CONFIG.supportEmail}>`, 250);
    await session.command(socket, 'DATA', 354);
    const bodyText = [
      `From: SFH Support <${CONFIG.smtpFrom}>`,
      `To: ${CONFIG.supportEmail}`,
      `Reply-To: ${email}`,
      `Subject: Support request from the site chat`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      `From: ${email}`,
      `Page: ${page || '(not given)'}`,
      `Date: ${todayInShopTz()}`,
      '',
      message,
      '',
    ].join('\r\n');
    await session.command(socket, `${bodyText}\r\n.`, 250);
    socket.write('QUIT\r\n');
    socket.end();
    return true;
  } catch (err) {
    try { socket.destroy(); } catch { /* already gone */ }
    console.error(`support email failed: ${err.message}`);
    return false;
  }
}

/* --- Support storage ---------------------------------------------------- */

const SUPPORT_CREATE = `
  mutation SfhSupportCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

async function storeSupportRequest({ email, message, page }) {
  const created = await adminGraphQL(SUPPORT_CREATE, {
    metaobject: {
      type: 'sfh_support',
      fields: [
        { key: 'email', value: email },
        { key: 'message', value: message },
        { key: 'date', value: todayInShopTz() },
        { key: 'page', value: page || '' },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_support');
  return created.metaobjectCreate.metaobject.id;
}

/* --- Feedback storage --------------------------------------------------- */
/*                                                                     */
/*   /feedback — the homepage Feedback section. Open to everyone: a    */
/*   visitor suggestion for a feature, a study, a protocol, or         */
/*   anything that would improve the site. Stored as an sfh_feedback   */
/*   metaobject (admin-only) and read by the owner from the daily      */
/*   mail sweep, exactly like support requests. The service emails     */
/*   nothing itself, and the response says so.                         */
/* ---------------------------------------------------------------------- */

const FEEDBACK_CREATE = `
  mutation SfhFeedbackCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

async function storeFeedback({ email, message, kind, page }) {
  const created = await adminGraphQL(FEEDBACK_CREATE, {
    metaobject: {
      type: 'sfh_feedback',
      fields: [
        { key: 'email', value: email || '' },
        { key: 'message', value: message },
        { key: 'date', value: todayInShopTz() },
        { key: 'page', value: page || '' },
        { key: 'kind', value: kind || '' },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_feedback');
  return created.metaobjectCreate.metaobject.id;
}

async function handleFeedback(ctx, body) {
  const message = cleanText(body.message, 2000);
  if (!message) return [400, { ok: false, error: 'message_required' }];
  // The email is optional — a suggestion stands on its own. It is
  // stored as given (length-capped) so the owner can reply when one
  // is left; no identity is taken from the proxy parameters.
  const email = cleanText(body.email, 200);
  // The kind is the sender's own label for the suggestion, picked
  // from the section's pills (Features / Studies / Protocols). It is
  // optional — most feedback arrives with none — and capped like the
  // other fields (cleanText trims to the cap).
  const kind = cleanText(body.kind, 40);
  const page = cleanText(body.page, 300);
  const id = await storeFeedback({ email, message, kind, page });
  return [200, { ok: true, stored: true, emailed: false, feedback_id: id }];
}

/* --- News ---------------------------------------------------------------- */

const NEWS_ARTICLES_QUERY = `
  query SfhNewsArticles($id: ID!) {
    blog(id: $id) {
      handle
      articles(first: 5, reverse: true) {
        nodes { title handle publishedAt }
      }
    }
  }`;

async function latestNews() {
  const data = await (async () => { const r = await fetch(`https://${CONFIG.shopDomain}/blogs/news.atom`, { headers: { Accept: 'application/atom+xml' } }); if (!r.ok) throw new Error('news feed HTTP ' + r.status); const x = await r.text(); const nodes = [...x.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, 5).map((m) => { const en = m[1]; const t = ((en.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim(); const l = (en.match(/<link[^>]*href="([^"]+)"/) || [])[1] || ''; const p = (en.match(/<published>([^<]+)<\/published>/) || [])[1] || ''; return { title: t, handle: l.split('/').filter(Boolean).pop() || '', publishedAt: p }; }).filter((a) => a.title); return { blog: { handle: 'news', articles: { nodes } } }; })();
  if (!data.blog) return { handle: 'news', articles: [] };
  return {
    handle: data.blog.handle || 'news',
    articles: (data.blog.articles.nodes || []).map((a) => ({
      title: a.title,
      url: `/blogs/${data.blog.handle || 'news'}/${a.handle}`,
      date: a.publishedAt ? String(a.publishedAt).slice(0, 10) : '',
    })),
  };
}

/* --- The chat handler ------------------------------------------------------ */

async function handleChat(ctx, body) {
  // Support submission: the client sends the collected details directly.
  const supportEmail = cleanEmail(body.support_email);
  const supportMessage = cleanText(body.support_message, 2000);
  if (supportEmail && supportMessage) {
    const page = cleanText(body.page, 300);
    await storeSupportRequest({ email: supportEmail, message: supportMessage, page });
    const emailed = await sendSupportEmail({ email: supportEmail, message: supportMessage, page });
    return [
      200,
      {
        ok: true,
        intent: 'support',
        stored: true,
        emailed,
        reply: emailed
          ? 'Sent. Your message is stored and emailed to us. We read every one.'
          : 'Stored. Your message is saved and we will read it in the admin. Nothing else is needed from you.',
      },
    ];
  }
  if (body.support_email || body.support_message) {
    return [
      400,
      {
        ok: false,
        error: 'support_details_incomplete',
        reply: 'I need both your email and what you need. Send both and I will pass it on.',
      },
    ];
  }

  const message = cleanText(body.message, 500);
  if (!message) {
    return [200, { ok: true, intent: 'help', reply: CHAT_HELP }];
  }
  const intent = classifyChat(message, body.mode);

  if (intent === 'support') {
    // A support message that already carries an email and a need is a
    // submission; otherwise ask for the two pieces.
    const emailMatch = message.match(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/);
    const email = emailMatch ? cleanEmail(emailMatch[0]) : null;
    const need = email ? message.replace(emailMatch[0], '').replace(/^[\s:,.-]+|[\s:,.-]+$/g, '').trim() : '';
    if (email && need.length >= 3) {
      const page = cleanText(body.page, 300);
      await storeSupportRequest({ email, message: need, page });
      const emailed = await sendSupportEmail({ email, message: need, page });
      return [
        200,
        {
          ok: true,
          intent: 'support',
          stored: true,
          emailed,
          reply: emailed
            ? 'Sent. Your message is stored and emailed to us. We read every one.'
            : 'Stored. Your message is saved and we will read it in the admin. Nothing else is needed from you.',
        },
      ];
    }
    return [
      200,
      {
        ok: true,
        intent: 'support',
        needs: 'support_details',
        reply: 'Leave your email and what you need, and I will pass it on.',
      },
    ];
  }

  if (intent === 'protocol') {
    const [status, payload] = await handleProtocolSearch(ctx, { problem: message });
    if (status !== 200) return [status, payload];
    const top = payload.results.slice(0, 3);
    if (top.length === 0) {
      return [
        200,
        {
          ok: true,
          intent: 'protocol',
          results: [],
          reply:
            'No protocol matches that yet. You can suggest the study behind it on the Study Suggestions page.',
          links: [{ label: 'Study Suggestions', url: '/pages/study-suggestions' }],
        },
      ];
    }
    const lines = top.map(
      (r) => `${r.title}${r.worked_pct !== null && r.worked_pct !== undefined ? ` — worked for ${r.worked_pct}%` : ''}`
    );
    return [
      200,
      {
        ok: true,
        intent: 'protocol',
        results: top,
        reply: `Protocols that match:\n${lines.join('\n')}`,
        links: top.map((r) => ({ label: r.title, url: r.url })),
      },
    ];
  }

  if (intent === 'research') {
    const [status, payload] = await handleResearchSearch(ctx, { query: message });
    if (status !== 200 || !payload.ok) {
      return [
        200,
        {
          ok: true,
          intent: 'research',
          results: [],
          reply: 'The research databases did not answer just now. Try again in a moment.',
          links: [{ label: 'Search Database', url: `/pages/papers?q=${encodeURIComponent(message)}` }],
        },
      ];
    }
    const top = payload.results.slice(0, 3);
    const papersUrl = `/pages/papers?q=${encodeURIComponent(message)}`;
    if (top.length === 0) {
      return [
        200,
        {
          ok: true,
          intent: 'research',
          results: [],
          reply: 'No papers matched that. The full database search may find more.',
          links: [{ label: 'Search Database', url: papersUrl }],
        },
      ];
    }
    const lines = top.map(
      (r) => `${r.title} — ${r.journal || 'Journal not recorded'}${r.year ? `, ${r.year}` : ''} · ${r.strength}`
    );
    return [
      200,
      {
        ok: true,
        intent: 'research',
        mode: payload.mode,
        results: top,
        reply: `Papers that match:\n${lines.join('\n')}`,
        links: [
          ...top.filter((r) => r.link).map((r) => ({ label: r.title, url: r.link })),
          { label: 'See all results in the database', url: papersUrl },
        ],
      },
    ];
  }

  if (intent === 'news') {
    try {
      const { articles } = await latestNews();
      if (articles.length === 0) {
        return [
          200,
          {
            ok: true,
            intent: 'news',
            results: [],
            reply: 'No stories yet. News starts at launch, one story a day.',
            links: [{ label: 'News', url: '/pages/news' }],
          },
        ];
      }
      return [
        200,
        {
          ok: true,
          intent: 'news',
          results: articles,
          reply: `Latest news:\n${articles.map((a) => a.title).join('\n')}`,
          links: articles.map((a) => ({ label: a.title, url: a.url })),
        },
      ];
    } catch (err) {
      console.error(`chat news: ${err.message}`);
      return [
        200,
        {
          ok: true,
          intent: 'news',
          results: [],
          reply: 'I could not reach the news list just now. The News page has everything.',
          links: [{ label: 'News', url: '/pages/news' }],
        },
      ];
    }
  }

  return [200, { ok: true, intent: 'help', reply: CHAT_HELP }];
}

/* --- Public route guard -------------------------------------------------- */

const publicHits = new Map();

function publicRateLimit(req) {
  const ip =
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    (req.socket && req.socket.remoteAddress) ||
    'unknown';
  const now = Date.now();
  const windowMs = 60_000;
  const max = 40;
  const arr = (publicHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    publicHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  publicHits.set(ip, arr);
  if (publicHits.size > 5000) publicHits.clear();
  return true;
}

const PUBLIC_ROUTES = {
  'research-search': handleResearchSearch,
  'protocol-search': handleProtocolSearch,
  chat: handleChat,
  feedback: handleFeedback,
};

// Routes that verify the proxy signature and take the rate limit like
// the public routes, but also read the member's identity from the
// signed logged_in_customer_id when Shopify supplies one. Signed out,
// /recommendations answers in fallback mode and /seen is a no-op.
const OPTIONAL_AUTH_ROUTES = {
  recommendations: handleRecommendations,
  seen: handleSeen,
};

const ROUTES = {
  'to-run': handleToRun,
  like: handleLike,
  review: handleReview,
  'list-create': handleListCreate,
  'list-item': handleListItem,
  'list-add': handleListAdd,
  comment: handleComment,
  'review-like': handleReviewLike,
  follow: handleFollow,
  'list-publish': handleListPublish,
  suggest: handleSuggest,
  'suggestion-vote': handleSuggestionVote,
  submission: handleSubmission,
  submissions: handleSubmissions,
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
    if (
      req.method !== 'POST' ||
      (!ROUTES[action] && !PUBLIC_ROUTES[action] && !OPTIONAL_AUTH_ROUTES[action])
    ) {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }

    const query = Object.fromEntries(url.searchParams.entries());

    // Public search routes: no member identity is taken or needed, but
    // the request still has to arrive through Shopify's signed proxy,
    // and it is rate limited per caller.
    if (PUBLIC_ROUTES[action] || OPTIONAL_AUTH_ROUTES[action]) {
      if (!CONFIG.allowUnverifiedDev) {
        if (!verifyProxySignature(query)) {
          return sendJson(res, 401, { ok: false, error: 'bad_signature' });
        }
        if (query.shop && query.shop !== CONFIG.shopDomain) {
          return sendJson(res, 401, { ok: false, error: 'wrong_shop' });
        }
      }
      if (!publicRateLimit(req)) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited' });
      }
      const rawPublic = await readBody(req);
      let publicBody = {};
      try {
        publicBody = rawPublic ? JSON.parse(rawPublic) : {};
      } catch {
        return sendJson(res, 400, { ok: false, error: 'bad_json' });
      }
      let pubCtx = {};
      if (OPTIONAL_AUTH_ROUTES[action]) {
        // Identity, when there is any, comes from Shopify's signed
        // proxy parameters only — never from the request body.
        let cid = null;
        if (CONFIG.allowUnverifiedDev && req.headers['x-sfh-dev-customer']) {
          cid = String(req.headers['x-sfh-dev-customer']);
        } else if (query.logged_in_customer_id) {
          cid = String(query.logged_in_customer_id);
        }
        pubCtx = cid
          ? { customerId: cid, customerGid: `gid://shopify/Customer/${cid}` }
          : { customerId: null, customerGid: null };
      }
      const handler = PUBLIC_ROUTES[action] || OPTIONAL_AUTH_ROUTES[action];
      const [pStatus, pPayload] = await handler(pubCtx, publicBody);
      return sendJson(res, pStatus, pPayload);
    }

    // Identity comes from Shopify's signed proxy parameters only.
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
