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
 *       written by /suggest. Suggesting takes a signed-in member
 *       with a username (user order 2026-12-17, reversing the
 *       public anonymous board of 2026-12-15): the entry is
 *       bylined with the member's username. One upvote per member,
 *       tracked in the member's sfh.suggestion_votes metafield,
 *       with the running count on the entry's vote_count field,
 *       moved by /suggestion-vote. A signed-in member comments on a
 *       suggestion's own page with /suggestion-comment, which
 *       appends a "C | date | name | text" line to the entry's
 *       comments log — the conversation lives on the suggestion
 *       itself.
 *   - Usernames: the member's sfh.username customer metafield,
 *       written by /username-set and probed by /username-check.
 *       Every public byline the service writes (reviews, comments,
 *       suggestions, public lists, follows, studies) carries the
 *       username when one is set; a member with none falls back
 *       to their first name only — never the full real name,
 *       never "Anonymous". Setting a username re-bylines the
 *       member's stored entries to match. A claim request carries
 *       the public name too — it is the name approval copies onto
 *       the public study. Only the article-submission byline
 *       (admin-only, read by the owner alone) keeps the full name
 *       from the customer record.
 *   - Feedback: sfh_feedback metaobjects (admin-only, storefront
 *       access NONE) written by /feedback. Open to any visitor — no
 *       identity is taken or needed; the homepage Feedback section
 *       posts through the same signed proxy and rate limit as the
 *       other public routes.
 *   - In-progress studies: sfh_study metaobjects (PUBLIC_READ)
 *       written by /study-create; their owner moves them up the
 *       status ladder with /study-status and posts updates with
 *       /study-update. Any signed-in member asks a question on a
 *       study with /study-question, and its owner answers with
 *       /study-answer — the conversation lives on the study's own
 *       page, in its updates log. The researcher tier is free — no
 *       payment or subscription check exists anywhere in this build.
 *   - Claim requests: sfh_claim metaobjects (admin-only, storefront
 *       NONE) written by /claim-request with status "pending", one
 *       pending claim per member per suggestion. Pending claims ride
 *       the daily mail sweep; approval happens in chat, never here.
 *   - Line votes: /line-vote carries the board's upvote down to the
 *       individual replies and comments under a post — a comment
 *       under a review (its count on the comment's own vote_count
 *       field) and each update, question and answer line in a
 *       study's updates log (counts on the study's line_votes
 *       field). The member's voted lines are tracked in their
 *       sfh.line_votes customer metafield, one vote per member per
 *       line, the /review-like pattern.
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
 *   - Retention feed: /feed blends what the member comes back for —
 *       reviews by runners they follow, public lists those runners
 *       published, events from the updates logs of studies they
 *       follow (a study is followed when its researcher is followed
 *       or when it is linked to a suggestion the member upvoted —
 *       there is no study-follow store), and recent protocols in the
 *       categories their own reviews, likes and saves touch.
 *       /similar-runners ranks members the caller has not followed by
 *       agreement on protocols both reviewed. /record is the
 *       member's own dated activity — their reviews, public lists,
 *       suggestions and study posts — newest first. /digest composes
 *       one member's weekly digest content from the same data (the
 *       content layer only; sending is wired up at the Klaviyo
 *       install). All four are member-only and read-only; nothing
 *       here writes.
 *   - Search demand log: /search-log folds every search on the
 *       three search surfaces into daily aggregates — one
 *       sfh_search_term metaobject per (term, surface, day) holding
 *       the day's search count and zero-result count. The log is
 *       anonymous by construction: no member id, customer data or
 *       caller address is read or stored, even when the signed
 *       proxy supplies an identity. /search-stats (member-only)
 *       reads the aggregates back as the top terms and top
 *       zero-result terms of a trailing window — the demand report
 *       the protocol catalogue is built from.
 *   - Paper data (2026-12-17): a member's reading of papers is
 *       theirs, in three customer metafields. sfh.paper_history
 *       (written by /paper-seen, and by /paper-like at the highest
 *       weight) records the papers they opened, copied, chased or
 *       saved, strongest action kept; /feed draws a paper stream
 *       from it. sfh.saved_papers (bookmarks, /paper-save) and
 *       sfh.liked_papers (endorsements, /paper-like) are the two
 *       shelves on the member's profile — a save is a bookmark, a
 *       like is an endorsement, and a paper's likes are never
 *       counted or shown publicly. Lists hold papers beside
 *       protocols ({ "kind": "paper", ... } items), and public
 *       list mirrors carry paper items through.
 *   - Paper threads: sfh_paper metaobjects, one per paper,
 *       created lazily by /paper-comment the first time anyone
 *       comments. The entry is keyed by its doi field — the
 *       paper's normalised DOI, or, for a paper with no DOI, the
 *       merge's own normalisation (normalised title + first-author
 *       surname). Its comments field is the kinded log the study
 *       pages use ("C | date | name | text" comments, "A | date |
 *       name | re:<comment date> | text" threaded replies), its
 *       line_votes field the per-line upvote counts /line-vote
 *       moves with target_type "paper". /paper-thread (public)
 *       reads a thread back; /research-search annotates results
 *       that have one.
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
  // Test hook only: when set, every research-search source cap becomes
  // this many milliseconds, so the local suite can exercise the
  // timeout path without waiting out the real caps. Unset in
  // production, where the per-source caps in the search section rule.
  searchTimeoutMs: Number(process.env.SFH_SEARCH_TIMEOUT_MS || 0),
  // Bane, the site chat's model (optional — see the Bane section at
  // /chat). Meta's Model API is OpenAI-compatible chat completions;
  // the model id and base URL can be overridden without a code
  // change. The API KEY is deliberately not held here: baneApiKey()
  // reads MUSE_API_KEY from the environment at call time, so the
  // local suite can exercise the keyed and unkeyed chat in one
  // process. The key comes from the owner's own dev.meta.ai account,
  // lives only in the environment, and is never logged or stored.
  museModel: process.env.MUSE_MODEL || 'muse-wonder-1.0',
  museApiBaseUrl: (process.env.MUSE_API_BASE_URL || 'https://api.meta.ai/v1').replace(/\/+$/, ''),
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

/* The customer read asks for the id and the sfh metafields ONLY.   */
/* Shopify name fields (firstName, lastName) are Protected Customer */
/* Data: without the app's protected-data approval the Admin API    */
/* refuses the whole query with ACCESS_DENIED, which took every     */
/* signed-in route down on 2026-12-18. Public names come from the   */
/* sfh.username metafield instead (see memberPublicName). Restore   */
/* the name fields here only once the approval lands.               */
const CUSTOMER_FIELDS_QUERY = `
  query SfhCustomerFields($id: ID!) {
    customer(id: $id) {
      id
      metafields(namespace: "sfh", first: 50) {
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
 *   line_votes : ["rc:<comment numeric id>",
 *                 "sl:<study numeric id>:<kind|date|author|occ>",
 *                 "sg:<suggestion numeric id>:<kind|date|author|occ>", ...]
 *             — the individual reply and comment lines the member has
 *             upvoted, written by /line-vote.
 *   lists   : [{ "name": "<list name>", "items": [{ "p": ..., "t": ... }] }]
 *   following : ["<member id>", ...] — written by /follow, together
 *             with the sfh_follow metaobject index the profiles count
 *             from. Public lists are NOT stored here: /list-publish
 *             mirrors a list into an sfh_list metaobject while public.
 *   username : "<username>" — the member's chosen public name,
 *             written by /username-set after /username-check's
 *             rules (3–24 of letters, numbers, underscore and dot;
 *             unique across members, case-insensitive; never a
 *             reserved word). Every public byline carries it; a
 *             member with none falls back to their first name only.
 *   viewed  : [{ "handle": "<product handle>", "date": "YYYY-MM-DD" }]
 *             — written by /seen, most recent last, capped at the
 *             most recent 200. /recommendations excludes these for a
 *             signed-in member, so the More Protocols rail only ever
 *             offers protocols the member has not opened yet.
 *   paper_history : [{ "key", "doi", "title", "topics": [...],
 *             "action", "weight", "date" }] — the papers the member
 *             has interacted with, newest first, capped at 100,
 *             deduped by key (the paper key of the Papers section:
 *             normalised DOI, else normalised title + first-author
 *             surname) keeping the strongest action: like 4 (via
 *             /paper-like), save 3, copy / citedby 2, open 1 (via
 *             /paper-seen). /feed's paper stream reads the topics.
 *   saved_papers / liked_papers : [{ "doi", "title", "authors",
 *             "journal", "year", "date" }] — the member's paper
 *             shelves, newest first, capped at 200, written by
 *             /paper-save and /paper-like. The date is the day the
 *             paper was shelved, so /record can place the save.
 *   review_defaults : { "age_band", "sex" } — the demographics the
 *             member last gave with a review, written by /review so
 *             the theme can prefill the next review's selectors.
 *             The values live on each sfh_review entry too (the
 *             review's own age_band / sex / days_run fields).
 *   runs    : [{ "handle", "started": "YYYY-MM-DD",
 *             "duration_days": <integer | null>,
 *             "days": { "YYYY-MM-DD": "done" | "skip" },
 *             "state": "active" | "completed" | "stopped" }]
 *             — the member's protocol runs, written by /run-start,
 *             /run-day and /run-stop, read by /today, /digest and
 *             /record. Private to the member: no other member's
 *             runs are ever returned.
 *   tier    : "ultra" | "pro" — the member's subscription tier,
 *             written by the subscription wiring (not by this
 *             service); /protocol-submit reads it as its first
 *             gate. Absent before launch, so nobody qualifies
 *             until the wiring sets it.
 *   saved_searches : [{ "id", "query", "constraints", "label",
 *             "created", "last_checked", "seen_keys": [...] }] —
 *             the member's saved database searches (tiered search,
 *             2026-12-18), written by /saved-search-save and
 *             /saved-search-delete, read by /saved-search-list,
 *             /saved-search-alerts and /digest.
 *   follows_search : [{ "kind": "author" | "journal" | "topic",
 *             "value" }] — the member's search follows (NOLAN),
 *             written by /follow-topic and /unfollow-topic, read by
 *             /feed and /digest.
 *   paper_notes : { "<normalised doi>": "<note>" } — the member's
 *             private notes on papers, written by /paper-note, read
 *             by /library-search. Never returned to anyone else.
 *   api_key_hash : "<sha256 hex>" — the hash of the member's API
 *             key (NOLAN), written by /api-key-create. The raw key
 *             is returned once at creation and never stored.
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

/* Review demographics (user ruling 2026-12-17, superseding the      */
/* 2026-12-13 no-days-count rule): every review may carry the          */
/* reviewer's age band and sex and the days they actually ran, asked   */
/* with every vote, prefilled from the last answer, never blocking.    */
/* The three are optional and validated against their sets; a value    */
/* outside its set is ignored — it never refuses the review. The       */
/* values are stamped on the review entry itself (a review keeps the   */
/* age its reviewer was when they ran it), and the age band and sex    */
/* are also kept on the member's sfh.review_defaults metafield so      */
/* the theme can prefill the next review's selectors.                  */
const REVIEW_AGE_BANDS = ['18-24', '25-34', '35-44', '45-54', '55-64', '65+'];
const REVIEW_SEXES = ['Female', 'Male', 'Another identity', 'Prefer not to say'];

function cleanAgeBand(v) {
  return REVIEW_AGE_BANDS.includes(v) ? v : null;
}
function cleanSex(v) {
  return REVIEW_SEXES.includes(v) ? v : null;
}
function cleanDaysRun(v) {
  return Number.isInteger(v) && v >= 0 && v <= 365 ? v : null;
}

async function handleReview(ctx, body) {
  const handle = cleanHandle(body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  if (typeof body.worked !== 'boolean') return [400, { ok: false, error: 'worked_required' }];
  const text = cleanText(body.text, 2000);
  // Any signed-in member may review right away — there is no tracking
  // gate. The demographics and days run are optional riders on the
  // vote (see the note above): invalid values are ignored, never
  // refused.
  const ageBand = cleanAgeBand(body.age_band);
  const sex = cleanSex(body.sex);
  const daysRun = cleanDaysRun(body.days_run);
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const product = await getProduct(handle);
  const memberName = memberPublicName(customer, fields);
  const reviewFields = [
    { key: 'protocol_handle', value: handle },
    { key: 'protocol_title', value: cleanTitle(body.protocol_title) || product.title },
    { key: 'member_id', value: String(ctx.customerId) },
    { key: 'member_name', value: memberName },
    { key: 'worked', value: body.worked ? 'true' : 'false' },
    { key: 'text', value: text },
    { key: 'date', value: todayInShopTz() },
  ];
  if (ageBand) reviewFields.push({ key: 'age_band', value: ageBand });
  if (sex) reviewFields.push({ key: 'sex', value: sex });
  if (daysRun !== null) reviewFields.push({ key: 'days_run', value: String(daysRun) });
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_review',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields: reviewFields,
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_review');
  if (ageBand || sex) {
    const prev =
      fields.review_defaults && typeof fields.review_defaults === 'object'
        ? fields.review_defaults
        : {};
    await writeCustomerField(ctx.customerGid, 'review_defaults', {
      age_band: ageBand || (typeof prev.age_band === 'string' ? prev.age_band : ''),
      sex: sex || (typeof prev.sex === 'string' ? prev.sex : ''),
    });
  }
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
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const memberName = memberPublicName(customer, fields);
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

// A list item is one of two kinds: a protocol, { "p", "t" } as it
// has always been, or a paper, { "kind": "paper", "doi", "title",
// "authors", "journal", "year" } (2026-12-17) — a reading list and a
// run list are the same list. Item filters keep both kinds: dropping
// the other kind on an unrelated edit would silently empty shelves.
function isListItem(e) {
  return Boolean(e && (e.p || e.kind === 'paper'));
}

async function handleListItem(ctx, body) {
  const name = cleanText(body.name, 80);
  if (!name) return [400, { ok: false, error: 'name_required' }];
  const on = body.on === true;
  // A paper item names its paper (a nested "paper" object, or the
  // paper's fields at the top level); anything else is the protocol
  // item this endpoint has always carried.
  const wantsPaper =
    (body.paper && typeof body.paper === 'object') || body.doi !== undefined;
  const handle = wantsPaper ? null : cleanHandle(body.protocol_handle);
  const paper = wantsPaper ? paperFieldsFrom(body) : null;
  const paperKey = paper ? paperKeyFor(paper.doi, paper.title, paper.authors) : '';
  if (!wantsPaper && !handle) return [400, { ok: false, error: 'bad_protocol_handle' }];
  if (wantsPaper && !paperKey) return [400, { ok: false, error: 'bad_paper' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && l.name);
  const list = lists.find((l) => l.name === name);
  if (!list) return [404, { ok: false, error: 'list_not_found' }];
  list.items = asArray(list.items).filter(isListItem);
  if (wantsPaper) {
    const has = list.items.some(
      (e) => e.kind === 'paper' && paperKeyFor(e.doi, e.title, e.authors) === paperKey
    );
    if (on && !has) {
      list.items.push({
        kind: 'paper',
        doi: paper.doi,
        title: paper.title,
        authors: paper.authors,
        journal: paper.journal,
        year: paper.year,
      });
    }
    if (!on) {
      list.items = list.items.filter(
        (e) => !(e.kind === 'paper' && paperKeyFor(e.doi, e.title, e.authors) === paperKey)
      );
    }
    if (on !== has) await writeCustomerField(ctx.customerGid, 'lists', lists);
    return [200, { ok: true, on }];
  }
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
  list.items = asArray(list.items).filter(isListItem);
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

/* ------------------------------------------------------------------ */
/* Usernames                                                           */
/*                                                                     */
/* Every member picks a username for the platform (user order         */
/* 2026-12-17, reversing the 2026-12-15 anonymity design). It may     */
/* be their real name if they choose — that is up to them — but no    */
/* one posts as "Anonymous" and no one is bylined with a forced       */
/* real name. The username lives in the member's sfh.username         */
/* customer metafield (json, like the other sfh fields). A member     */
/* with no username set falls back to the plain word "Member": the    */
/* service does not read Shopify's name fields at all (protected      */
/* customer data, approval pending — see CUSTOMER_FIELDS_QUERY).      */
/* ------------------------------------------------------------------ */

const USERNAME_RE = /^[A-Za-z0-9_.]{3,24}$/;
const USERNAME_RESERVED = ['admin', 'studyforahead', 'bane', 'support', 'anonymous'];

function cleanUsername(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return USERNAME_RE.test(s) ? s : null;
}

function storedUsername(fields) {
  return fields && typeof fields.username === 'string' && fields.username
    ? fields.username
    : '';
}

// The name the platform shows for a member: their username when one
// is set, else the plain word "Member". (Until the protected
// customer data approval lands the service holds no Shopify name
// fields to fall back to; the customer argument stays in the
// signature for the call sites and for that later restore.)
function memberPublicName(customer, fields) {
  const username = storedUsername(fields);
  if (username) return username;
  return 'Member';
}

const USERNAME_SCAN_QUERY = `
  query SfhUsernameScan($first: Int!, $after: String) {
    customers(first: $first, after: $after) {
      nodes {
        id
        username: metafield(namespace: "sfh", key: "username") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// The stored value is the json encoding writeCustomerField writes
// (a quoted string); a value written any other way reads as itself.
function parseStoredUsername(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return raw;
  }
}

// The gid of the customer already holding a username (compared
// case-insensitively), or null. exceptGid names the member asking:
// their own current name never counts as taken.
async function findUsernameOwner(username, exceptGid) {
  const wanted = username.toLowerCase();
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(USERNAME_SCAN_QUERY, { first: 100, after });
    for (const node of data.customers.nodes || []) {
      const held = parseStoredUsername(node.username && node.username.value);
      if (held && held.toLowerCase() === wanted && node.id !== exceptGid) return node.id;
    }
    hasNext = data.customers.pageInfo.hasNextPage;
    after = data.customers.pageInfo.endCursor;
  }
  return null;
}

const ATTRIBUTION_SWEEP_QUERY = `
  query SfhAttributionSweep($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        memberId: field(key: "member_id") { value }
        memberName: field(key: "member_name") { value }
        ownerId: field(key: "owner_id") { value }
        ownerName: field(key: "owner_name") { value }
        researcherId: field(key: "researcher_id") { value }
        researcherName: field(key: "researcher_name") { value }
        followerId: field(key: "follower_id") { value }
        followerName: field(key: "follower_name") { value }
        followeeId: field(key: "followee_id") { value }
        followeeName: field(key: "followee_name") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// Whose byline each stored entry type carries, as
// [type, id alias, name alias, stored name key]. A follow entry
// carries two bylines, one per side. Text logs (study updates,
// suggestion comments) are NOT swept: a line keeps the name written
// when it was posted.
const ATTRIBUTION_TARGETS = [
  ['sfh_review', 'memberId', 'memberName', 'member_name'],
  ['sfh_comment', 'memberId', 'memberName', 'member_name'],
  ['sfh_suggestion', 'memberId', 'memberName', 'member_name'],
  ['sfh_list', 'ownerId', 'ownerName', 'owner_name'],
  ['sfh_study', 'researcherId', 'researcherName', 'researcher_name'],
  ['sfh_follow', 'followerId', 'followerName', 'follower_name'],
  ['sfh_follow', 'followeeId', 'followeeName', 'followee_name'],
];

// Re-byline every stored entry of the member's to the username, so
// the platform shows the one name everywhere at once.
async function reattributeMember(memberId, username) {
  for (const [type, idKey, nameKey, storedKey] of ATTRIBUTION_TARGETS) {
    const nodes = await listAllMetaobjects(ATTRIBUTION_SWEEP_QUERY, type);
    for (const node of nodes) {
      if (fieldValue(node, idKey) !== memberId) continue;
      if (fieldValue(node, nameKey) === username) continue;
      const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
        id: node.id,
        metaobject: { fields: [{ key: storedKey, value: username }] },
      });
      assertNoUserErrors(updated.metaobjectUpdate, `metaobjectUpdate ${type} ${storedKey}`);
    }
  }
}

async function handleUsernameCheck(ctx, body) {
  const username = cleanUsername(body.username);
  if (!username) return [400, { ok: false, error: 'bad_username' }];
  if (USERNAME_RESERVED.includes(username.toLowerCase())) {
    return [200, { ok: true, available: false, reason: 'reserved' }];
  }
  const owner = await findUsernameOwner(username, ctx.customerGid);
  if (owner) return [200, { ok: true, available: false, reason: 'taken' }];
  return [200, { ok: true, available: true }];
}

async function handleUsernameSet(ctx, body) {
  const username = cleanUsername(body.username);
  if (!username) return [400, { ok: false, error: 'bad_username' }];
  if (USERNAME_RESERVED.includes(username.toLowerCase())) {
    return [400, { ok: false, error: 'username_reserved' }];
  }
  const owner = await findUsernameOwner(username, ctx.customerGid);
  if (owner) return [409, { ok: false, error: 'username_taken' }];
  await writeCustomerField(ctx.customerGid, 'username', username);
  await reattributeMember(String(ctx.customerId), username);
  return [200, { ok: true, username }];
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
            { key: 'follower_name', value: memberPublicName(me.customer, me.fields) },
            { key: 'followee_id', value: targetId },
            { key: 'followee_name', value: memberPublicName(target.customer, target.fields) },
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
// already splits on for its Completed block. A paper item mirrors as
// "paper:<paper key>~<paper title>": the first half names it a paper
// and carries its key (the normalised DOI, or the title key for a
// paper with no DOI), so the public list page renders both kinds
// from the one string.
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
    .filter(isListItem)
    .map((e) => {
      if (e.kind === 'paper') {
        return `paper:${paperKeyFor(e.doi, e.title, e.authors)}~${cleanTitle(e.title)}`;
      }
      return `${e.p}~${cleanTitle(e.t)}`;
    })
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
      { key: 'owner_name', value: memberPublicName(customer, fields) },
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

const SUGGESTION_COMMENT_BY_ID = `
  query SfhSuggestionCommentById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      comments: field(key: "comments") { value }
    }
  }`;

const SUGGESTION_CATEGORIES = [
  'Focus',
  'Unwind',
  'Circadian',
  'Keep Moving',
  'Mood',
  'Emotions',
];

async function handleSuggest(ctx, body) {
  // Suggesting takes a signed-in member with a username (user order
  // 2026-12-17, reversing the public anonymous board of 2026-12-15).
  // The route sits with the member routes, so a signed-out call is
  // refused 401 before it reaches this handler; a member with no
  // username set is refused below, and the entry is bylined with
  // the username — nobody suggests as "Anonymous".
  // Suggestions are unanswered questions (the board was redefined
  // 2026-12-15): the question is required and is stored in the entry's
  // title field; who it should be studied on, what it should measure
  // and what the suggester noticed ride along, all optional. The form
  // no longer sends a category; one sent anyway is still accepted and
  // validated. The retired form's title is still accepted as the
  // question so nothing that posted it breaks, and its link is still
  // stored when one is sent — a suggestion's own page shows a
  // reference link where an entry carries one.
  const question = cleanText(body.question, 200) || cleanText(body.title, 200);
  if (!question) return [400, { ok: false, error: 'question_required' }];
  const population = cleanText(body.population, 200);
  const outcome = cleanText(body.outcome, 200);
  const why = cleanText(body.why, 300);
  const category = cleanText(body.category, 40);
  if (category && !SUGGESTION_CATEGORIES.includes(category)) {
    return [400, { ok: false, error: 'bad_category' }];
  }
  const link = cleanText(body.link, 500);
  // The byline is the member's username, and a member without one
  // cannot suggest yet — the theme sends them to their profile to
  // choose one first.
  const { fields } = await readCustomer(ctx.customerGid);
  const memberName = storedUsername(fields);
  if (!memberName) return [422, { ok: false, error: 'username_required' }];
  const memberId = String(ctx.customerId);
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_suggestion',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields: [
        { key: 'title', value: question },
        { key: 'link', value: link },
        { key: 'population', value: population },
        { key: 'outcome', value: outcome },
        { key: 'why', value: why },
        { key: 'category', value: category },
        { key: 'member_id', value: memberId },
        { key: 'member_name', value: memberName },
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

async function handleSuggestionComment(ctx, body) {
  const suggestionId = cleanMetaobjectId(body.suggestion_id);
  if (!suggestionId) return [400, { ok: false, error: 'bad_suggestion_id' }];
  const text = cleanLogText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const data = await adminGraphQL(SUGGESTION_COMMENT_BY_ID, {
    id: `gid://shopify/Metaobject/${suggestionId}`,
  });
  const suggestion = data.metaobject;
  if (!suggestion || suggestion.type !== 'sfh_suggestion') {
    return [404, { ok: false, error: 'suggestion_not_found' }];
  }
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const name = memberPublicName(customer, fields);
  const current = suggestion.comments ? suggestion.comments.value || '' : '';
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${suggestionId}`,
    metaobject: {
      fields: [
        {
          key: 'comments',
          value: appendStudyLog(current, `C | ${todayInShopTz()} | ${name} | ${text}`),
        },
      ],
    },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_suggestion comments');
  return [200, { ok: true, suggestion_id: suggestionId }];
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
  const { customer, fields } = await readCustomer(ctx.customerGid);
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
        { key: 'member_name', value: memberPublicName(customer, fields) },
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
/* In-progress studies (the researcher portal)                         */
/*                                                                     */
/*   /study-create — a signed-in researcher posts a study they are     */
/*     running. Stored as an sfh_study metaobject (PUBLIC_READ) with   */
/*     status "In progress"; researcher_id is the signed customer id   */
/*     and researcher_name comes from the customer record, never the   */
/*     request body. The researcher tier is free (2026-12-15): there   */
/*     is no payment or subscription check anywhere in this build.     */
/*   /study-status — the study's owner moves it up the fixed ladder:   */
/*     In progress · Delayed (a revised expected completion is         */
/*     required) · Completed (refused without a paper link or DOI —    */
/*     the new one in the request, or one already on the entry) ·      */
/*     Withdrawn (one line of reason is required). Every change        */
/*     appends a dated line to the entry's updates log.                */
/*   /study-update — the owner posts an update, appended as a dated    */
/*     line to the same log.                                           */
/*   /study-question — any signed-in member asks the researcher a      */
/*     question, appended to the same log as a Q line carrying the     */
/*     asker's name from their customer record. A Withdrawn study is   */
/*     closed to new questions (study_closed).                         */
/*   /study-answer — the owner answers a question, appended as an A    */
/*     line carrying the owner's name and a "re:" reference to the     */
/*     date stamp of the question line it answers, so the study page   */
/*     threads the answer under its question. Owner-only, like an      */
/*     update.                                                         */
/*   /study-prefill — the registry does the typing: the researcher     */
/*     gives an NCT number (or a registry link holding one) and the    */
/*     service reads the study's record from the ClinicalTrials.gov    */
/*     API and maps it onto the study form's fields. Nothing is        */
/*     stored; the researcher checks and edits the pulled fields       */
/*     before posting. An unknown number answers not_found and an      */
/*     unreachable registry answers registry_unavailable.              */
/*   The updates log is one line per entry, in the form the study      */
/*   pages render: "U | YYYY-MM-DD | text" for an update,              */
/*   "Q | YYYY-MM-DD | asker name | text" for a question and           */
/*   "A | YYYY-MM-DD | owner name | re:YYYY-MM-DD | text" for an       */
/*   answer, the re: field naming the date of the question it          */
/*   answers.                                                          */
/*                                                                     */
/*   /claim-request — a signed-in member asks to claim a suggestion    */
/*     from the Study Suggestions board as the study they will run.    */
/*     Stored as an sfh_claim metaobject (admin-only, storefront       */
/*     NONE) with status "pending". One pending claim per member per   */
/*     suggestion; a second is refused. Pending claims ride the daily */
/*     mail sweep to the owner, who approves them in chat — approval   */
/*     creates the sfh_study entry with linked_suggestion set and      */
/*     marks the claim approved. This service never approves a claim.  */
/* ------------------------------------------------------------------ */

const STUDY_BY_ID = `
  query SfhStudyById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      researcherId: field(key: "researcher_id") { value }
      status: field(key: "status") { value }
      updates: field(key: "updates") { value }
      expected: field(key: "expected") { value }
      paperUrl: field(key: "paper_url") { value }
      recruiting: field(key: "recruiting") { value }
      recruitCriteria: field(key: "recruit_criteria") { value }
      recruitLink: field(key: "recruit_link") { value }
      preregText: field(key: "prereg_text") { value }
      preregDate: field(key: "prereg_date") { value }
    }
  }`;

const CLAIM_TARGET = `
  query SfhClaimTarget($id: ID!) {
    metaobject(id: $id) {
      id
      type
      title: field(key: "title") { value }
    }
  }`;

const CLAIM_REQUESTS_LIST = `
  query SfhClaimRequests($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        suggestionId: field(key: "suggestion_id") { value }
        researcherId: field(key: "researcher_id") { value }
        status: field(key: "status") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const STUDY_DESIGN_WORDS = ['Weak', 'Moderate', 'Strong', 'Strongest'];
const STUDY_STATUSES = ['In progress', 'Delayed', 'Completed', 'Withdrawn'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Expected completion is stored as "Month Year" text, the form the
// study pages parse. Anything else is refused rather than stored in
// a shape the pages cannot read.
function cleanExpected(v) {
  const s = cleanText(v, 40);
  const m = s.match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return null;
  const month = MONTH_NAMES.find((n) => n.toLowerCase() === m[1].toLowerCase());
  if (!month) return null;
  return `${month} ${m[2]}`;
}

function cleanDateField(v) {
  const s = cleanText(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10) === s ? s : null;
}

// A paper is named by a link or a DOI; either satisfies the
// Completed guard.
function cleanPaper(v) {
  const s = cleanText(v, 500);
  if (!s) return '';
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  if (/^10\.\d{4,9}\/\S+$/.test(s)) return s;
  if (/^doi\.org\/10\.\d{4,9}\/\S+$/i.test(s)) return s;
  return null;
}

function appendStudyLog(current, line) {
  const prev = typeof current === 'string' ? current.replace(/\s+$/, '') : '';
  let next = prev ? `${prev}\n${line}` : line;
  if (next.length > 20000) {
    next = next.slice(next.length - 20000);
    const nl = next.indexOf('\n');
    if (nl >= 0) next = next.slice(nl + 1);
  }
  return next;
}

async function readStudy(studyId) {
  const data = await adminGraphQL(STUDY_BY_ID, {
    id: `gid://shopify/Metaobject/${studyId}`,
  });
  const study = data.metaobject;
  if (!study || study.type !== 'sfh_study') return null;
  return study;
}

// An http(s) URL or nothing: the shape the recruit link and the
// document hub's links must take. '' when the value is empty,
// null when it is present but not a URL.
function cleanHttpUrl(v, max) {
  const s = cleanText(v, max || 500);
  if (!s) return '';
  return /^https?:\/\/\S+$/i.test(s) ? s : null;
}

// The recruiting and pre-registration fields a study write may
// carry (2026-12-18), shared by /study-create and /study-status.
// Only the keys the caller actually sent are written. recruiting
// is a boolean field and prereg_date a date field, so — like
// "started" — each is only sent when it carries a value; an empty
// recruit link writes nothing (a URL field cannot be cleared with
// an empty string). prereg_date is stamped by the service, never
// the caller: the store-timezone day the pre-registration text
// first appears — on create, or on the update that takes the
// stored text from empty to non-empty. A later edit of the text
// never moves the date. Returns { fields } or { error }.
function studyProfileFields(body, currentPreregText) {
  const fields = [];
  const present = (k) => body[k] !== undefined && body[k] !== null;
  if (present('recruiting')) {
    if (body.recruiting === true) fields.push({ key: 'recruiting', value: 'true' });
    else if (body.recruiting === false) fields.push({ key: 'recruiting', value: 'false' });
    else return { error: 'bad_recruiting' };
  }
  if (present('recruit_criteria')) {
    fields.push({ key: 'recruit_criteria', value: cleanText(body.recruit_criteria, 2000) });
  }
  if (present('recruit_link')) {
    const link = cleanHttpUrl(body.recruit_link, 500);
    if (link === null) return { error: 'bad_recruit_link' };
    if (link) fields.push({ key: 'recruit_link', value: link });
  }
  if (present('prereg_text')) {
    const text = cleanText(body.prereg_text, 5000);
    fields.push({ key: 'prereg_text', value: text });
    if (text && !currentPreregText) {
      fields.push({ key: 'prereg_date', value: todayInShopTz() });
    }
  }
  return { fields };
}

async function handleStudyCreate(ctx, body) {
  const question = cleanText(body.question, 300);
  if (!question) return [400, { ok: false, error: 'question_required' }];
  const category = cleanText(body.category, 40);
  if (category && !SUGGESTION_CATEGORIES.includes(category)) {
    return [400, { ok: false, error: 'bad_category' }];
  }
  const designWord = cleanText(body.design_word, 40);
  if (designWord && !STUDY_DESIGN_WORDS.includes(designWord)) {
    return [400, { ok: false, error: 'bad_design' }];
  }
  let expected = '';
  if (body.expected !== undefined && body.expected !== null && String(body.expected).trim() !== '') {
    expected = cleanExpected(body.expected);
    if (!expected) return [400, { ok: false, error: 'bad_expected' }];
  }
  let started = '';
  if (body.started !== undefined && body.started !== null && String(body.started).trim() !== '') {
    started = cleanDateField(body.started);
    if (!started) return [400, { ok: false, error: 'bad_started' }];
  }
  let preregistered = '';
  if (body.preregistered === true || body.preregistered === 'Yes') preregistered = 'Yes';
  else if (body.preregistered === false || body.preregistered === 'No') preregistered = 'No';
  else if (body.preregistered !== undefined && body.preregistered !== null && String(body.preregistered).trim() !== '') {
    return [400, { ok: false, error: 'bad_preregistered' }];
  }
  let linkedSuggestion = '';
  if (body.linked_suggestion !== undefined && body.linked_suggestion !== null && String(body.linked_suggestion).trim() !== '') {
    linkedSuggestion = cleanMetaobjectId(body.linked_suggestion);
    if (!linkedSuggestion) return [400, { ok: false, error: 'bad_linked_suggestion' }];
  }
  const profile = studyProfileFields(body, '');
  if (profile.error) return [400, { ok: false, error: profile.error }];
  const { customer, fields: memberFields } = await readCustomer(ctx.customerGid);
  const fields = [
    { key: 'question', value: question },
    { key: 'researcher_name', value: memberPublicName(customer, memberFields) },
    { key: 'researcher_id', value: String(ctx.customerId) },
    { key: 'institution', value: cleanText(body.institution, 200) },
    { key: 'design_word', value: designWord },
    { key: 'population', value: cleanText(body.population, 200) },
    { key: 'sample_target', value: cleanText(body.sample_target, 100) },
    { key: 'outcome', value: cleanText(body.outcome, 300) },
    { key: 'expected', value: expected },
    { key: 'status', value: 'In progress' },
    { key: 'linked_suggestion', value: linkedSuggestion },
    { key: 'paper_url', value: '' },
    { key: 'updates', value: '' },
    { key: 'category', value: category },
    { key: 'control_group', value: cleanText(body.control_group, 200) },
    { key: 'blinding', value: cleanText(body.blinding, 200) },
    { key: 'preregistered', value: preregistered },
    { key: 'duration', value: cleanText(body.duration, 200) },
    { key: 'co_researchers', value: cleanText(body.co_researchers, 300) },
    { key: 'independent_variable', value: cleanText(body.independent_variable, 300) },
    { key: 'dependent_variable', value: cleanText(body.dependent_variable, 300) },
    { key: 'instruments', value: cleanText(body.instruments, 300) },
    { key: 'data_collected', value: cleanText(body.data_collected, 300) },
    { key: 'purpose', value: cleanText(body.purpose, 2000) },
    { key: 'intended_implications', value: cleanText(body.intended_implications, 300) },
  ];
  // "started" is a date field: an empty string is not a date, so the
  // field is only sent when the form carried one.
  if (started) fields.push({ key: 'started', value: started });
  fields.push(...profile.fields);
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_study',
      capabilities: { publishable: { status: 'ACTIVE' } },
      fields,
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_study');
  const gid = created.metaobjectCreate.metaobject.id;
  return [200, { ok: true, study_id: gid, id: cleanMetaobjectId(gid), status: 'In progress' }];
}

/* --- /study-prefill: map a ClinicalTrials.gov record onto the form -- */

// The registry dates arrive as YYYY, YYYY-MM or YYYY-MM-DD. The
// study form's start field is a date input and its expected field is
// "Month Year" text; both are normalised here so the pulled record
// drops straight into the form.
function registryDate(value) {
  const s = String(value || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return cleanDateField(s) || '';
  if (/^\d{4}-\d{2}$/.test(s)) return `${s}-01`;
  if (/^\d{4}$/.test(s)) return `${s}-01-01`;
  return '';
}

function registryMonthYear(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return '';
  const month = MONTH_NAMES[Number(m[2]) - 1];
  return month ? `${month} ${m[1]}` : '';
}

// The platform's strength ladder, read off the registry's design:
// randomised → Strong, observational or controlled → Moderate, a
// meta-analysis or systematic review → Strongest, anything else
// (case reports, expanded access, other) → Weak.
function registryDesignWord(p) {
  const idm = p.identificationModule || {};
  const titles = `${idm.briefTitle || ''} ${idm.officialTitle || ''}`.toLowerCase();
  if (/meta-?analysis|systematic review/.test(titles)) return 'Strongest';
  const design = p.designModule || {};
  const info = design.designInfo || {};
  if (info.allocation === 'RANDOMIZED') return 'Strong';
  if (design.studyType === 'OBSERVATIONAL') return 'Moderate';
  if (design.studyType === 'INTERVENTIONAL') return 'Moderate';
  return 'Weak';
}

// Who the study is run on, in one line: the age span the registry
// states, the sexes it takes, and whether healthy volunteers are
// accepted.
function registryPopulation(p) {
  const e = p.eligibilityModule || {};
  const parts = [];
  if (e.minimumAge && e.maximumAge) parts.push(`${e.minimumAge} to ${e.maximumAge}`);
  else if (e.minimumAge) parts.push(`${e.minimumAge} and older`);
  else if (e.maximumAge) parts.push(`Up to ${e.maximumAge}`);
  if (e.sex === 'ALL') parts.push('all sexes');
  else if (e.sex === 'MALE') parts.push('male only');
  else if (e.sex === 'FEMALE') parts.push('female only');
  if (e.healthyVolunteers === true) parts.push('accepts healthy volunteers');
  return cleanText(parts.join(', '), 200);
}

function mapRegistryRecord(record) {
  const p = (record && record.protocolSection) || {};
  const idm = p.identificationModule || {};
  const status = p.statusModule || {};
  const sponsor = p.sponsorCollaboratorsModule || {};
  const design = p.designModule || {};
  const outcomes = ((p.outcomesModule || {}).primaryOutcomes || [])
    .map((o) => cleanText(o && o.measure, 300))
    .filter(Boolean);
  const collaborators = (sponsor.collaborators || [])
    .map((c) => cleanText(c && c.name, 300))
    .filter(Boolean);
  const lead = sponsor.leadSponsor || {};
  const enrollment = design.enrollmentInfo || {};
  return {
    question: cleanText(idm.briefTitle || idm.officialTitle, 300),
    design_word: registryDesignWord(p),
    population: registryPopulation(p),
    sample_target:
      enrollment.count !== undefined && enrollment.count !== null
        ? String(enrollment.count)
        : '',
    outcome: cleanText(outcomes.join('; '), 300),
    institution: cleanText(lead.name, 200),
    started: registryDate(status.startDateStruct && status.startDateStruct.date),
    expected: registryMonthYear(
      (status.primaryCompletionDateStruct && status.primaryCompletionDateStruct.date) ||
        (status.completionDateStruct && status.completionDateStruct.date),
    ),
    co_researchers: cleanText(collaborators.join(', '), 300),
  };
}

async function handleStudyPrefill(ctx, body) {
  const raw = cleanText(body.nct, 300);
  const m = raw.match(/NCT\d{8}/i);
  if (!m) return [400, { ok: false, error: 'bad_nct' }];
  const nct = m[0].toUpperCase();
  let record;
  try {
    record = await fetchJson(`https://clinicaltrials.gov/api/v2/studies/${nct}`);
  } catch (err) {
    if (err && String(err.message || '').includes('HTTP 404')) {
      return [404, { ok: false, error: 'not_found' }];
    }
    return [502, { ok: false, error: 'registry_unavailable' }];
  }
  if (!record || !record.protocolSection) {
    return [404, { ok: false, error: 'not_found' }];
  }
  return [200, { ok: true, nct, fields: mapRegistryRecord(record) }];
}

async function handleStudyStatus(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const status = cleanText(body.status, 40);
  if (!STUDY_STATUSES.includes(status)) return [400, { ok: false, error: 'bad_status' }];
  const study = await readStudy(studyId);
  if (!study) return [404, { ok: false, error: 'study_not_found' }];
  if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
    return [403, { ok: false, error: 'not_owner' }];
  }
  const profile = studyProfileFields(
    body,
    study.preregText ? study.preregText.value || '' : ''
  );
  if (profile.error) return [400, { ok: false, error: profile.error }];
  const fields = [{ key: 'status', value: status }, ...profile.fields];
  let logText = `Status set to ${status}.`;
  if (status === 'Delayed') {
    const expected = cleanExpected(body.expected);
    if (!expected) return [400, { ok: false, error: 'expected_required' }];
    fields.push({ key: 'expected', value: expected });
    logText = `Status set to Delayed. New expected completion: ${expected}.`;
  }
  if (status === 'Completed') {
    let paper = study.paperUrl ? study.paperUrl.value || '' : '';
    if (body.paper_url !== undefined && body.paper_url !== null && String(body.paper_url).trim() !== '') {
      paper = cleanPaper(body.paper_url);
      if (!paper) return [400, { ok: false, error: 'bad_paper_url' }];
    }
    if (!paper) return [400, { ok: false, error: 'paper_required' }];
    fields.push({ key: 'paper_url', value: paper });
    logText = `Status set to Completed. Paper: ${paper}.`;
  }
  if (status === 'Withdrawn') {
    const reason = cleanText(body.reason, 300);
    if (!reason) return [400, { ok: false, error: 'reason_required' }];
    logText = `Withdrawn. Reason: ${reason}`;
  }
  const currentLog = study.updates ? study.updates.value || '' : '';
  fields.push({
    key: 'updates',
    value: appendStudyLog(currentLog, `U | ${todayInShopTz()} | ${logText}`),
  });
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${studyId}`,
    metaobject: { fields },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_study status');
  return [200, { ok: true, study_id: studyId, status }];
}

async function handleStudyUpdate(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const text = cleanLogText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const study = await readStudy(studyId);
  if (!study) return [404, { ok: false, error: 'study_not_found' }];
  if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
    return [403, { ok: false, error: 'not_owner' }];
  }
  const currentLog = study.updates ? study.updates.value || '' : '';
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${studyId}`,
    metaobject: {
      fields: [
        { key: 'updates', value: appendStudyLog(currentLog, `U | ${todayInShopTz()} | ${text}`) },
      ],
    },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_study updates');
  return [200, { ok: true, study_id: studyId }];
}

// Log text is one line per entry: a pasted line break would split
// one entry into two, so breaks collapse to spaces before the text
// is appended.
function cleanLogText(v, max) {
  return cleanText(v, max).replace(/[\r\n]+/g, ' ');
}

async function handleStudyQuestion(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const text = cleanLogText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const study = await readStudy(studyId);
  if (!study) return [404, { ok: false, error: 'study_not_found' }];
  if (study.status && study.status.value === 'Withdrawn') {
    return [409, { ok: false, error: 'study_closed' }];
  }
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const name = memberPublicName(customer, fields);
  const currentLog = study.updates ? study.updates.value || '' : '';
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${studyId}`,
    metaobject: {
      fields: [
        { key: 'updates', value: appendStudyLog(currentLog, `Q | ${todayInShopTz()} | ${name} | ${text}`) },
      ],
    },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_study question');
  return [200, { ok: true, study_id: studyId }];
}

async function handleStudyAnswer(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const questionDate = cleanDateField(body.question_date);
  if (!questionDate) return [400, { ok: false, error: 'bad_question_date' }];
  const text = cleanLogText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const study = await readStudy(studyId);
  if (!study) return [404, { ok: false, error: 'study_not_found' }];
  if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
    return [403, { ok: false, error: 'not_owner' }];
  }
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const name = memberPublicName(customer, fields);
  const currentLog = study.updates ? study.updates.value || '' : '';
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: `gid://shopify/Metaobject/${studyId}`,
    metaobject: {
      fields: [
        { key: 'updates', value: appendStudyLog(currentLog, `A | ${todayInShopTz()} | ${name} | re:${questionDate} | ${text}`) },
      ],
    },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_study answer');
  return [200, { ok: true, study_id: studyId }];
}

async function handleClaimRequest(ctx, body) {
  const suggestionId = cleanMetaobjectId(body.suggestion_id);
  if (!suggestionId) return [400, { ok: false, error: 'bad_suggestion_id' }];
  const institution = cleanText(body.institution, 200);
  if (!institution) return [400, { ok: false, error: 'institution_required' }];
  const expected = cleanExpected(body.expected);
  if (!expected) return [400, { ok: false, error: 'expected_required' }];
  const target = await adminGraphQL(CLAIM_TARGET, {
    id: `gid://shopify/Metaobject/${suggestionId}`,
  });
  const suggestion = target.metaobject;
  if (!suggestion || suggestion.type !== 'sfh_suggestion') {
    return [404, { ok: false, error: 'suggestion_not_found' }];
  }
  // One pending claim per member per suggestion: a second pending
  // claim from the same member on the same question is refused. A
  // claim the owner has already decided no longer blocks a new one.
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(CLAIM_REQUESTS_LIST, {
      type: 'sfh_claim',
      first: 100,
      after,
    });
    for (const node of data.metaobjects.nodes) {
      if (
        node.suggestionId &&
        node.suggestionId.value === suggestionId &&
        node.researcherId &&
        node.researcherId.value === String(ctx.customerId) &&
        node.status &&
        node.status.value === 'pending'
      ) {
        return [409, { ok: false, error: 'claim_already_pending' }];
      }
    }
    hasNext = data.metaobjects.pageInfo.hasNextPage;
    after = data.metaobjects.pageInfo.endCursor;
  }
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_claim',
      fields: [
        { key: 'suggestion_id', value: suggestionId },
        { key: 'suggestion_question', value: suggestion.title ? suggestion.title.value || '' : '' },
        { key: 'researcher_id', value: String(ctx.customerId) },
        { key: 'researcher_name', value: memberPublicName(customer, fields) },
        { key: 'institution', value: institution },
        { key: 'expected', value: expected },
        { key: 'status', value: 'pending' },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_claim');
  const gid = created.metaobjectCreate.metaobject.id;
  return [200, { ok: true, claim_id: gid, id: cleanMetaobjectId(gid), status: 'pending' }];
}

/* ------------------------------------------------------------------ */
/* Line votes (upvotes on individual replies and comments)             */
/*                                                                     */
/*   /line-vote — one upvote per member on one line of conversation,   */
/*   the board's upvote carried down to the replies under a post.      */
/*   Four targets:                                                     */
/*     review_comment — a comment under a review (an sfh_comment       */
/*       metaobject). Its count lives on the comment's own             */
/*       vote_count field, the review like_count pattern.              */
/*     suggestion_comment — one line of an sfh_suggestion entry's      */
/*       comments log, named and counted exactly like a study line     */
/*       (kind "C"; a line with no kind prefix reads as a comment      */
/*       with no date or author, the suggestion page's rule).          */
/*     study_line — one line of an sfh_study entry's updates log       */
/*       (an update, a question or an answer). A line is named by      */
/*       its log coordinates, "kind|date|author|occ": kind, date and   */
/*       author are the line's own fields (an update line carries no   */
/*       author in the log; its author is the study's researcher),     */
/*       and occ is the line's 1-based position among the lines        */
/*       sharing those coordinates, in log order, so two lines by      */
/*       the same person on the same day still vote separately.        */
/*       Counts live on the study's line_votes field, one line per     */
/*       voted log line: "kind | date | author | occ | count" —        */
/*       the log's own separator style, so the study page reads the    */
/*       counts with the same split it reads the log with.             */
/*     paper — one line of an sfh_paper entry's comments log (a        */
/*       comment or a threaded reply), named and counted exactly       */
/*       like a suggestion comment, on the paper entry's own           */
/*       line_votes field.                                             */
/*   Either way the member's own voted lines are tracked in their      */
/*   sfh.line_votes customer metafield ("rc:<comment id>" for a        */
/*   review comment, "sl:<study id>:<line key>" for a study line,      */
/*   "sg:<suggestion id>:<line key>" for a suggestion comment,          */
/*   "pp:<paper id>:<line key>" for a paper line), one vote per        */
/*   member per line, toggled by the explicit on flag, the             */
/*   /review-like and /suggestion-vote pattern.                        */
/* ------------------------------------------------------------------ */

const LINE_VOTE_COMMENT_BY_ID = `
  query SfhLineVoteCommentById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      voteCount: field(key: "vote_count") { value }
    }
  }`;

const LINE_VOTE_STUDY_BY_ID = `
  query SfhLineVoteStudyById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      researcherName: field(key: "researcher_name") { value }
      updates: field(key: "updates") { value }
      lineVotes: field(key: "line_votes") { value }
    }
  }`;

const LINE_VOTE_SUGGESTION_BY_ID = `
  query SfhLineVoteSuggestionById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      comments: field(key: "comments") { value }
      lineVotes: field(key: "line_votes") { value }
    }
  }`;

const LINE_VOTE_PAPER_BY_ID = `
  query SfhLineVotePaperById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      comments: field(key: "comments") { value }
      lineVotes: field(key: "line_votes") { value }
    }
  }`;

// The vote key of every line in a suggestion's comments log, in log
// order — the same computation as studyLineKeys, with the comment
// kind: a "C" line carries its date and author; a line with no kind
// prefix reads as a comment with neither, the suggestion page's rule.
function suggestionCommentKeys(comments) {
  const seen = {};
  const keys = [];
  for (const raw of String(comments || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(' | ');
    let date = '';
    let author = '';
    if (parts[0] === 'C') {
      date = parts[1] || '';
      author = parts[2] || '';
    }
    const base = `C|${date}|${author}`;
    seen[base] = (seen[base] || 0) + 1;
    keys.push(`${base}|${seen[base]}`);
  }
  return keys;
}

// The vote key of every line in a study's updates log, in log order.
// The study page computes the same keys from the same log, so a vote
// cast on the page lands on the line the member tapped.
function studyLineKeys(updates, researcherName) {
  const seen = {};
  const keys = [];
  for (const raw of String(updates || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(' | ');
    let kind = parts[0];
    let date = '';
    let author = researcherName || '';
    if (kind === 'U') {
      date = parts[1] || '';
    } else if (kind === 'Q' || kind === 'A') {
      date = parts[1] || '';
      author = parts[2] || '';
    } else {
      // A line with no kind prefix reads as an update by the
      // researcher with no date, the study page's rule.
      kind = 'U';
    }
    const base = `${kind}|${date}|${author}`;
    seen[base] = (seen[base] || 0) + 1;
    keys.push(`${base}|${seen[base]}`);
  }
  return keys;
}

function cleanLineKey(v) {
  const s = cleanText(v, 300);
  return /^[UQAC]\|(?:\d{4}-\d{2}-\d{2})?\|[^|]*\|[1-9]\d{0,3}$/.test(s) ? s : null;
}

function parseLineVoteCounts(value) {
  const counts = new Map();
  for (const raw of String(value || '').split('\n')) {
    const parts = raw.trim().split(' | ');
    if (parts.length !== 5) continue;
    const n = Number(parts[4]) || 0;
    if (n > 0) counts.set(parts.slice(0, 4).join('|'), n);
  }
  return counts;
}

function formatLineVoteCounts(counts) {
  const lines = [];
  for (const [key, n] of counts) {
    if (n > 0) lines.push(`${key.split('|').join(' | ')} | ${n}`);
  }
  return lines.join('\n');
}

async function handleLineVote(ctx, body) {
  const targetType = cleanText(body.target_type, 40);
  if (
    targetType !== 'review_comment' &&
    targetType !== 'study_line' &&
    targetType !== 'suggestion_comment' &&
    targetType !== 'paper'
  ) {
    return [400, { ok: false, error: 'bad_target_type' }];
  }
  const targetId = cleanMetaobjectId(body.target_id);
  if (!targetId) return [400, { ok: false, error: 'bad_target_id' }];
  if (typeof body.on !== 'boolean') return [400, { ok: false, error: 'on_required' }];
  const on = body.on;
  const targetGid = `gid://shopify/Metaobject/${targetId}`;
  const { fields } = await readCustomer(ctx.customerGid);
  const mine = asArray(fields.line_votes).map(String);

  if (targetType === 'review_comment') {
    const data = await adminGraphQL(LINE_VOTE_COMMENT_BY_ID, { id: targetGid });
    const comment = data.metaobject;
    if (!comment || comment.type !== 'sfh_comment') {
      return [404, { ok: false, error: 'comment_not_found' }];
    }
    const current = comment.voteCount ? Number(comment.voteCount.value || 0) || 0 : 0;
    const voteKey = `rc:${targetId}`;
    const has = mine.includes(voteKey);
    if (on === has) return [200, { ok: true, on, vote_count: current }];
    const count = Math.max(0, current + (on ? 1 : -1));
    await writeCustomerField(
      ctx.customerGid,
      'line_votes',
      on ? [...mine, voteKey] : mine.filter((x) => x !== voteKey)
    );
    const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
      id: targetGid,
      metaobject: { fields: [{ key: 'vote_count', value: String(count) }] },
    });
    assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_comment vote_count');
    return [200, { ok: true, on, vote_count: count }];
  }

  const lineKey = cleanLineKey(body.line_key);
  if (!lineKey) return [400, { ok: false, error: 'bad_line_key' }];

  if (targetType === 'suggestion_comment') {
    const data = await adminGraphQL(LINE_VOTE_SUGGESTION_BY_ID, { id: targetGid });
    const suggestion = data.metaobject;
    if (!suggestion || suggestion.type !== 'sfh_suggestion') {
      return [404, { ok: false, error: 'suggestion_not_found' }];
    }
    const keys = suggestionCommentKeys(suggestion.comments ? suggestion.comments.value || '' : '');
    if (!keys.includes(lineKey)) return [404, { ok: false, error: 'line_not_found' }];
    const counts = parseLineVoteCounts(suggestion.lineVotes ? suggestion.lineVotes.value || '' : '');
    const current = counts.get(lineKey) || 0;
    const voteKey = `sg:${targetId}:${lineKey}`;
    const has = mine.includes(voteKey);
    if (on === has) return [200, { ok: true, on, vote_count: current }];
    const count = Math.max(0, current + (on ? 1 : -1));
    await writeCustomerField(
      ctx.customerGid,
      'line_votes',
      on ? [...mine, voteKey] : mine.filter((x) => x !== voteKey)
    );
    if (count > 0) counts.set(lineKey, count);
    else counts.delete(lineKey);
    const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
      id: targetGid,
      metaobject: { fields: [{ key: 'line_votes', value: formatLineVoteCounts(counts) }] },
    });
    assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_suggestion line_votes');
    return [200, { ok: true, on, vote_count: count }];
  }

  if (targetType === 'paper') {
    const data = await adminGraphQL(LINE_VOTE_PAPER_BY_ID, { id: targetGid });
    const paper = data.metaobject;
    if (!paper || paper.type !== 'sfh_paper') {
      return [404, { ok: false, error: 'paper_not_found' }];
    }
    const keys = paperLineKeys(paper.comments ? paper.comments.value || '' : '');
    if (!keys.includes(lineKey)) return [404, { ok: false, error: 'line_not_found' }];
    const counts = parseLineVoteCounts(paper.lineVotes ? paper.lineVotes.value || '' : '');
    const current = counts.get(lineKey) || 0;
    const voteKey = `pp:${targetId}:${lineKey}`;
    const has = mine.includes(voteKey);
    if (on === has) return [200, { ok: true, on, vote_count: current }];
    const count = Math.max(0, current + (on ? 1 : -1));
    await writeCustomerField(
      ctx.customerGid,
      'line_votes',
      on ? [...mine, voteKey] : mine.filter((x) => x !== voteKey)
    );
    if (count > 0) counts.set(lineKey, count);
    else counts.delete(lineKey);
    const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
      id: targetGid,
      metaobject: { fields: [{ key: 'line_votes', value: formatLineVoteCounts(counts) }] },
    });
    assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_paper line_votes');
    return [200, { ok: true, on, vote_count: count }];
  }

  const data = await adminGraphQL(LINE_VOTE_STUDY_BY_ID, { id: targetGid });
  const study = data.metaobject;
  if (!study || study.type !== 'sfh_study') {
    return [404, { ok: false, error: 'study_not_found' }];
  }
  const keys = studyLineKeys(
    study.updates ? study.updates.value || '' : '',
    study.researcherName ? study.researcherName.value || '' : ''
  );
  if (!keys.includes(lineKey)) return [404, { ok: false, error: 'line_not_found' }];
  const counts = parseLineVoteCounts(study.lineVotes ? study.lineVotes.value || '' : '');
  const current = counts.get(lineKey) || 0;
  const voteKey = `sl:${targetId}:${lineKey}`;
  const has = mine.includes(voteKey);
  if (on === has) return [200, { ok: true, on, vote_count: current }];
  const count = Math.max(0, current + (on ? 1 : -1));
  await writeCustomerField(
    ctx.customerGid,
    'line_votes',
    on ? [...mine, voteKey] : mine.filter((x) => x !== voteKey)
  );
  if (count > 0) counts.set(lineKey, count);
  else counts.delete(lineKey);
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: targetGid,
    metaobject: { fields: [{ key: 'line_votes', value: formatLineVoteCounts(counts) }] },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_study line_votes');
  return [200, { ok: true, on, vote_count: count }];
}

/* ------------------------------------------------------------------ */
/* Search engines (public — no member identity)                        */
/*                                                                     */
/* The two front doors of the platform, behind the same app proxy:     */
/*   /research-search — the Research Database. Queries the free        */
/*     public APIs of PubMed, Europe PMC, Semantic Scholar and         */
/*     OpenAlex, merges and dedupes the records, and names each        */
/*     paper's study design in words (design_label) from its           */
/*     publication-type and subject metadata. The database renders     */
/*     no strength grade on papers — the design name is the fact.      */
/*   /paper-links — the citation graph around one paper: the papers    */
/*     that cite it and the papers it rests on, from Semantic          */
/*     Scholar, in the same record shape the search returns.           */
/*   /protocol-search — Run Protocols. Searches the protocols that     */
/*     exist as products on the store and ranks them against the       */
/*     problem text.                                                   */
/* Search is public (the squares and the header search serve visitors  */
/* too), so these routes take no identity — but the request still      */
/* arrives through Shopify's proxy, so its signature is verified       */
/* exactly as for member writes, and the routes are rate limited.      */
/* The only cross-request caches are the protocol catalogue (60        */
/* seconds) and identical research searches (10 minutes, in memory —   */
/* responses, never a paper corpus). Nothing is invented: a source     */
/* that fails is reported in the response's sources map, and a         */
/* search with no matches returns an empty result list.                */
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

/* --- Design label --------------------------------------------------- */
/* The paper's study design in words, from the same publication-type  */
/* and subject metadata classifyDesign reads. This is the only design */
/* display the Research Database renders: papers are not the          */
/* platform's, so they carry the fact of their design, never a        */
/* grade. The most specific design the record states wins; a record   */
/* whose types name no design falls to its subjects (cell work,       */
/* animal work), and a record that supports nothing more specific is  */
/* a journal article.                                                 */

function designLabel(types, subjects) {
  const ts = (types || []).map((t) => String(t).toLowerCase());
  const has = (re) => ts.some((t) => re.test(t));
  if (has(/meta[-\s]?analysis|metaanalysis/)) return 'Meta-analysis';
  if (has(/randomi[sz]ed controlled trial/)) return 'Randomized controlled trial';
  if (has(/case-control/)) return 'Case-control study';
  if (has(/cohort/)) return 'Cohort study';
  if (has(/controlled clinical trial|controlled trial|clinical trial/)) return 'Controlled trial';
  if (has(/case reports?|case series/)) return 'Case report';
  if (has(/cross-sectional/)) return 'Cross-sectional study';
  if (has(/observational|prospective studies|retrospective studies/)) return 'Observational study';
  if (has(/review/)) return 'Review';
  const subs = subjects || [];
  if (subs.includes('cells')) return 'Cell study';
  if ((subs.includes('mice') || subs.includes('other_animals')) && !subs.includes('humans')) {
    return 'Animal study';
  }
  return 'Journal article';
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

/* --- Claim formulations: facets ----------------------------------- */
/* A claim is not a topic. Searched as bare keywords, "cortisol is    */
/* not a stress hormone" loses its negation — "not" is a stopword —   */
/* and returns the literature of the opposite position. So a claim    */
/* is searched as a set of formulations, and every formulation is a   */
/* FACET: a shelf of the answer, named for the piece of the claim it  */
/* hunts. Every formulation's records merge into the one ranked       */
/* list, and each merged record carries the facet that surfaced it    */
/* (a record found by several facets keeps the earliest facet in      */
/* FACET_ORDER), so the Check A Claim page can group the answer by    */
/* shelf instead of mixing it. The facets, in order:                  */
/*   definition — what the thing is. Two hunts: negated claims only,  */
/*                the claim's subject with the field's defining       */
/*                terms (the boolean sources get the OR group, the    */
/*                keyword sources — Semantic Scholar, OpenAlex —      */
/*                the bare words); and, on Europe PMC, the exact      */
/*                phrase searched in the BODY of the full texts it    */
/*                holds, where the definitional passages live.        */
/*                Europe PMC's field list (its own fields module)     */
/*                has no fullText field; BODY is the body of the      */
/*                full text, and it matches only articles whose       */
/*                full text Europe PMC holds.                         */
/*   evidence   — the topic formulation: the key terms, exactly as    */
/*                a topic search runs them — the literature of the    */
/*                claim's own terms.                                  */
/*   critical   — the topic terms ANDed with critique markers, on     */
/*                the boolean sources, to surface papers that         */
/*                question the conventional label.                    */
/*   phrase     — the key terms in original order as a quoted phrase, */
/*                on the two sources with real phrase search (PubMed  */
/*                and Europe PMC).                                    */
/*   triggers   — what raises or moves the claim's subject: the       */
/*                subject ANDed with rise markers on the boolean      */
/*                sources, bare on the keyword sources. Runs for      */
/*                any claim with a subject key term.                  */
/*   system     — the wider system the claim names: when a key term   */
/*                is a system-level label (SYSTEM_LABELS), that       */
/*                label's other actors ANDed with the subject on      */
/*                the boolean sources, bare on the keyword sources.   */
/* Per-formulation caps halve for claims (25 against the topic        */
/* search's 50), so a claim's merge stays bounded however many        */
/* formulations run, and the final cut is 100 as every search is.     */
/* A topic search is untouched: one formulation per source at the     */
/* full cap, no facet on any record, the response shape unchanged.    */

const FACET_ORDER = ['definition', 'evidence', 'critical', 'phrase', 'triggers', 'system'];
const CRITIQUE_MARKERS = [
  'critique',
  'misconception',
  'myth',
  'revisited',
  're-evaluated',
  'reconsidered',
  '"not a"',
];
const DEFINITION_MARKERS = ['function', 'role', 'physiology', 'mechanism'];
const TRIGGERS_MARKERS = ['rises', 'increase', 'response', 'secretion'];
/* System-level labels a claim can name, and the other actors of     */
/* each system — the hormones and pathways a reader has to see        */
/* beside the claim's subject to judge the label. Only stress's       */
/* actors were specified from outside; the rest follow the same       */
/* shape (the system's best-known signalling molecules and organs).   */
const SYSTEM_LABELS = [
  ['stress', ['catecholamines', 'adrenaline', 'noradrenaline', 'sympathetic']],
  ['sleep', ['melatonin', 'adenosine', 'circadian', 'orexin']],
  ['mood', ['serotonin', 'dopamine', 'noradrenaline', 'endorphins']],
  ['memory', ['acetylcholine', 'dopamine', 'glutamate', 'hippocampus']],
  ['appetite', ['ghrelin', 'leptin', 'insulin', 'dopamine']],
];
const NEGATED_CLAIM =
  /\b(not|never|cannot|can['’]t|isn['’]t|aren['’]t|doesn['’]t|don['’]t|no\s+(?:evidence|effect|link|association|benefit|difference|role))\b/i;

function isNegatedClaim(query) {
  return NEGATED_CLAIM.test(query);
}

function systemLabelFor(kt) {
  for (const [label, actors] of SYSTEM_LABELS) {
    if (kt.includes(label)) return { label, actors };
  }
  return null;
}

function buildSearchPlans(query, mode, opts = {}) {
  const kt = keyTerms(query);
  const topic = kt.join(' ') || query;
  const step = (facet, q) => ({ facet, query: q });
  const plans = {
    pubmed: [step(null, topic)],
    europe_pmc: [step(null, topic)],
    semantic_scholar: [step(null, topic)],
    openalex: [step(null, topic)],
  };
  if (mode !== 'claim') {
    // WAYNE and up (tiered search, 2026-12-18): a topic search also
    // runs inside the full texts Europe PMC holds — the BODY pass,
    // the same field the claim plans use for their definition
    // shelf. The facet stays null: facet is claim machinery, and a
    // topic response carries none. The records merge by the usual
    // dedupe key, so a paper found in both places is one record.
    if (opts.tiered) {
      const bodyQuery = kt.length >= 2 ? `BODY:"${topic}"` : `BODY:${topic}`;
      plans.europe_pmc.push(step(null, bodyQuery));
    }
    return { terms: topic, limit: 50, plans };
  }
  for (const name of Object.keys(plans)) plans[name] = [step('evidence', topic)];
  if (kt.length >= 2) {
    const phrase = `"${topic}"`;
    plans.pubmed.push(step('phrase', phrase));
    plans.europe_pmc.push(step('phrase', phrase));
    // The full-text pass: the same phrase inside the body of the
    // full texts Europe PMC holds (the BODY field — its field list
    // has no fullText field), tagged definition, because that is
    // where a paper states what the thing is rather than naming it
    // in a title. Records the metadata searches already found keep
    // the earlier facet by the usual earliest-facet rule.
    plans.europe_pmc.push(step('definition', `BODY:${phrase}`));
    const critical = `(${topic}) AND (${CRITIQUE_MARKERS.join(' OR ')})`;
    plans.pubmed.push(step('critical', critical));
    plans.europe_pmc.push(step('critical', critical));
  }
  if (kt.length >= 1 && isNegatedClaim(query)) {
    const subject = kt[0];
    const definition = `${subject} AND (${DEFINITION_MARKERS.join(' OR ')})`;
    plans.pubmed.push(step('definition', definition));
    plans.europe_pmc.push(step('definition', definition));
    const bare = `${subject} ${DEFINITION_MARKERS.slice(0, 3).join(' ')}`;
    plans.semantic_scholar.push(step('definition', bare));
    plans.openalex.push(step('definition', bare));
  }
  if (kt.length >= 1) {
    const subject = kt[0];
    const triggers = `${subject} AND (${TRIGGERS_MARKERS.join(' OR ')})`;
    plans.pubmed.push(step('triggers', triggers));
    plans.europe_pmc.push(step('triggers', triggers));
    const bare = `${subject} ${TRIGGERS_MARKERS.slice(0, 3).join(' ')}`;
    plans.semantic_scholar.push(step('triggers', bare));
    plans.openalex.push(step('triggers', bare));
  }
  const sys = systemLabelFor(kt);
  if (kt.length >= 1 && sys) {
    const subject = kt[0];
    const system = `${subject} AND (${sys.actors.join(' OR ')})`;
    plans.pubmed.push(step('system', system));
    plans.europe_pmc.push(step('system', system));
    const bare = `${subject} ${sys.actors.slice(0, 3).join(' ')}`;
    plans.semantic_scholar.push(step('system', bare));
    plans.openalex.push(step('system', bare));
  }
  return { terms: topic, limit: 25, plans };
}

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

/* --- Publication dates ---------------------------------------------- */
/* Every record also carries the fullest publication date its source  */
/* states, as `date`: "YYYY-MM-DD" when the source gives a day,       */
/* "YYYY-MM" when it gives only a year and a month, and no field at   */
/* all when it gives only a year — a day or month the source did not  */
/* state is never invented. The date rides beside the year it has     */
/* always carried; the year stays the record's coarse fact and the    */
/* date the fine one, and a date window (see parseSearchConstraints)  */
/* reads the date at the precision the window itself states.          */

const MONTH_NAME_TO_NUM = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

/* Builds the stored form from a year, month and day the source       */
/* actually stated: null when the month is missing or not a real      */
/* month (a year alone earns no date), the year-month when the day    */
/* is missing, and the full date when the day is a real day of that   */
/* month — a day that cannot exist (February 31) degrades the date    */
/* to its year-month rather than standing as a fact it is not.        */
function pubDateString(year, month, day) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 1000 || y > 2100) return null;
  if (month === null || month === undefined || month === '') return null;
  const m = Number(month);
  if (!Number.isInteger(m) || m < 1 || m > 12) return null;
  const ym = `${y}-${pad2(m)}`;
  if (day === null || day === undefined || day === '') return ym;
  const d = Number(day);
  if (!Number.isInteger(d) || d < 1 || d > 31) return ym;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return ym;
  }
  return `${ym}-${pad2(d)}`;
}

/* Reads a source's own ISO-shaped date string — "2026-12-18",        */
/* "2026-12", "2026" — into the stored form, or null when it carries  */
/* no more than a year or cannot be read at all. OpenAlex's           */
/* publication_date, Semantic Scholar's publicationDate and Europe    */
/* PMC's firstPublicationDate / firstIndexDate all arrive in this     */
/* shape.                                                             */
function parseIsoPubDate(value) {
  const s = String(value || '').trim();
  const m = s.match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/);
  if (!m || m[2] === undefined) return null;
  return pubDateString(m[1], m[2], m[3]);
}

/* PubMed states a date two ways: the structured PubDate elements     */
/* (Year, Month, Day — the month a name or a number) and the          */
/* MedlineDate string ("2026 Dec 18", "2026 Dec", "2026", a season    */
/* like "2026 Winter", or a range like "2025 Dec-2026 Jan"). Both     */
/* are read for exactly what they carry: a range yields its first     */
/* stated year and month and no day, since neither end's day is       */
/* stated, and a season yields no date at all.                        */
function pubmedDate(pubDateBlock, medlineDate) {
  const yearEl = xmlFirst(pubDateBlock, 'Year');
  if (yearEl) {
    const monthEl = xmlFirst(pubDateBlock, 'Month');
    let month = null;
    if (monthEl) {
      const asNum = Number(monthEl);
      month = Number.isInteger(asNum)
        ? asNum
        : MONTH_NAME_TO_NUM[monthEl.slice(0, 3).toLowerCase()] || null;
    }
    const dayEl = xmlFirst(pubDateBlock, 'Day');
    return pubDateString(yearEl, month, dayEl === '' ? null : dayEl);
  }
  const md = String(medlineDate || '');
  const ym = md.match(/\d{4}/);
  if (!ym) return null;
  const rest = md.slice(ym.index + 4);
  const mm = rest.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i);
  if (!mm) return null;
  const month = MONTH_NAME_TO_NUM[mm[1].slice(0, 3).toLowerCase()];
  const after = rest.slice(mm.index + mm[0].length);
  const dm = after.match(/^\s+(\d{1,2})\b/);
  return pubDateString(ym[0], month, dm ? dm[1] : null);
}

/* Date precision: a full date outranks a year-month, which outranks  */
/* no date at all. When two sources state the same work's date at    */
/* different precision, the merged record keeps the most precise      */
/* statement; at equal precision the first statement stands.          */
function datePrecision(d) {
  if (!d) return 0;
  return d.length >= 10 ? 2 : 1;
}

function mergeDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return datePrecision(b) > datePrecision(a) ? b : a;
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

async function searchPubMed(terms, limit = 50, opts = {}) {
  // View constraints (see parseSearchConstraints): the year window
  // rides inside the term as a publication-date range, PubMed's own
  // way of bounding a search, and a Newest view asks for its date
  // sort. A date window rides the same range at day precision, in
  // PubMed's own YYYY/MM/DD form, in place of the year bounds.
  // PubMed has no citation sort, so a Most Cited view keeps
  // the relevance pool and the merge orders by the citation counts
  // the other sources carry. No constraints, the URL is exactly the
  // one this search has always sent.
  let term = terms;
  if (opts.yearFrom != null || opts.yearTo != null || opts.dateFrom != null || opts.dateTo != null) {
    const from = opts.dateFrom ? opts.dateFrom.replace(/-/g, '/') : opts.yearFrom || 1000;
    const to = opts.dateTo ? opts.dateTo.replace(/-/g, '/') : opts.yearTo || 3000;
    term += ` AND (${from}[dp] : ${to}[dp])`;
  }
  const sort = opts.sort === 'newest' ? 'pub_date' : 'relevance';
  const esearch = await fetchJson(
    'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=' +
      limit +
      '&sort=' +
      sort +
      '&term=' +
      encodeURIComponent(term)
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
    const medlineDate = xmlFirst(pubDateBlock, 'MedlineDate');
    if (!year) {
      const ym = medlineDate.match(/\d{4}/);
      year = ym ? ym[0] : '';
    }
    const date = pubmedDate(pubDateBlock, medlineDate);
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
      ...(date ? { date } : {}),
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

async function searchEuropePmc(terms, limit = 50, opts = {}) {
  // resultType=core at pageSize 50 is a ~300KB body; on a slow network
  // it outruns the shared 9s default and the fetch aborts mid-download
  // (measured locally), so this source's single attempt gets the full
  // 12s of its per-source cap (see SEARCH_SOURCE_TIMEOUT_MS below).
  // The cap is enforced around the whole source call, retries and
  // all, so a second attempt never extends the search past it.
  // View constraints ride in the query itself: the year window as a
  // first-publication-date range, full text and preprints as the
  // source's own query fields, and the sort as its sort parameter
  // (citations or date). A date window rides the same range at its
  // own day precision. No constraints, the URL is unchanged.
  let query = terms;
  if (opts.yearFrom != null || opts.yearTo != null || opts.dateFrom != null || opts.dateTo != null) {
    const from = opts.dateFrom || (opts.yearFrom ? `${opts.yearFrom}-01-01` : '1000-01-01');
    const to = opts.dateTo || (opts.yearTo ? `${opts.yearTo}-12-31` : '3000-12-31');
    query += ` AND (FIRST_PDATE:[${from} TO ${to}])`;
  }
  if (opts.fulltext) query += ' AND HAS_FT:y';
  if (opts.preprints) query += ' AND SRC:PPR';
  const sortParam =
    opts.sort === 'most_cited'
      ? '&sort=CITED%20desc'
      : opts.sort === 'newest'
        ? '&sort=FIRST_PDATE%20desc'
        : '';
  const data = await fetchJson(
    'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=' +
      limit +
      sortParam +
      '&query=' +
      encodeURIComponent(query),
    { timeoutMs: 12000 }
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
      // The fullest date the record states: its first publication
      // date, falling back to the date Europe PMC first indexed it.
      // Either may carry a year and month only, or nothing usable.
      const date = parseIsoPubDate(r.firstPublicationDate) || parseIsoPubDate(r.firstIndexDate);
      return {
        title: String(r.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors(authors),
        journal: (r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title) || '',
        year: r.pubYear ? Number(r.pubYear) || r.pubYear : null,
        ...(date ? { date } : {}),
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
        // Author affiliations ride as an internal field for the
        // tiered search's institution power filter; the search
        // handler strips it before any payload leaves the service.
        ...(() => {
          const affs = ((r.authorList && r.authorList.author) || [])
            .map((a) => a && a.affiliation)
            .filter(Boolean)
            .map((s) => String(s).slice(0, 200));
          return affs.length ? { _institutions: [...new Set(affs)].slice(0, 12) } : {};
        })(),
        ...subjectTagsFromMesh(meshNames),
        source: 'Europe PMC',
      };
    });
}

/* --- Semantic Scholar ------------------------------------------------ */

async function searchSemanticScholar(terms, limit = 50, opts = {}) {
  // View constraints: the year window rides as the API's own year
  // range, and Most Cited / Newest ask for its citation / date
  // sorts. A date window rides as the API's publicationDateOrYear
  // range, at day precision, in place of the year range. The
  // citation count joins the field list only on a constrained
  // call, so the merged record can carry the count this source
  // reports; the publication date rides the field list on every
  // call, since the merged record carries it whenever it is known.
  let extra = '';
  if (opts.dateFrom != null || opts.dateTo != null) {
    extra += `&publicationDateOrYear=${opts.dateFrom || ''}:${opts.dateTo || ''}`;
  } else if (opts.yearFrom != null || opts.yearTo != null) {
    extra += `&year=${opts.yearFrom || ''}-${opts.yearTo || ''}`;
  }
  if (opts.sort === 'most_cited') extra += '&sort=citationCount:desc';
  else if (opts.sort === 'newest') extra += '&sort=publicationDate:desc';
  const fields =
    'title,authors,year,publicationDate,abstract,externalIds,venue,publicationTypes,url' +
    (opts.constrained ? ',citationCount' : '');
  const data = await fetchJson(
    'https://api.semanticscholar.org/graph/v1/paper/search?limit=' +
      limit +
      '&fields=' +
      fields +
      extra +
      '&query=' +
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
      const date = parseIsoPubDate(p.publicationDate);
      return {
        title: String(p.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors((p.authors || []).map((a) => a.name)),
        journal: p.venue || '',
        year: p.year || null,
        ...(date ? { date } : {}),
        doi,
        link: doi ? `https://doi.org/${doi}` : p.url || '',
        abstract: truncateAbstract(p.abstract || ''),
        types: p.publicationTypes || [],
        // The graph's own citation count, carried only when the
        // record has one — the same rule OpenAlex's count follows.
        ...(typeof p.citationCount === 'number' ? { cited_by: p.citationCount } : {}),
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

async function searchOpenAlex(terms, limit = 50, opts = {}) {
  // Anonymous OpenAlex calls count against a daily budget shared by
  // every user of the caller's IP (its 429 body says so), which a cloud
  // host's shared egress exhausts; a free API key gives the service its
  // own budget. The mailto (polite pool) is kept either way.
  // View constraints ride as this API's own filter and sort
  // parameters: publication-date bounds, full text, preprints, and
  // citation or date order. A date window's bounds ride the same
  // filters at their own day precision, in place of the dates the
  // year bounds derive. No constraints, the URL is unchanged.
  const filters = [];
  if (opts.dateFrom != null) filters.push(`from_publication_date:${opts.dateFrom}`);
  else if (opts.yearFrom != null) filters.push(`from_publication_date:${opts.yearFrom}-01-01`);
  if (opts.dateTo != null) filters.push(`to_publication_date:${opts.dateTo}`);
  else if (opts.yearTo != null) filters.push(`to_publication_date:${opts.yearTo}-12-31`);
  if (opts.fulltext) filters.push('has_fulltext:true');
  if (opts.preprints) filters.push('type:preprint');
  const sortParam =
    opts.sort === 'most_cited'
      ? '&sort=cited_by_count:desc'
      : opts.sort === 'newest'
        ? '&sort=publication_date:desc'
        : '';
  const data = await fetchJson(
    'https://api.openalex.org/works?per-page=' +
      limit +
      '&mailto=letters@studyforahead.com&search=' +
      encodeURIComponent(terms) +
      (filters.length ? `&filter=${filters.join(',')}` : '') +
      sortParam +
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
      const date = parseIsoPubDate(w.publication_date);
      return {
        title: String(w.title).replace(/\s+/g, ' ').trim(),
        ...cleanAuthors((w.authorships || []).map((a) => a.author && a.author.display_name)),
        journal:
          (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || '',
        year: w.publication_year || null,
        ...(date ? { date } : {}),
        doi,
        link: doi ? `https://doi.org/${doi}` : w.id || '',
        abstract: truncateAbstract(openAlexAbstract(w)),
        types,
        // OpenAlex's own citation count for the work; carried only
        // when the record has one, so the papers page's "Cited N
        // times — OpenAlex" line never appears without it.
        ...(typeof w.cited_by_count === 'number' ? { cited_by: w.cited_by_count } : {}),
        // OpenAlex flags a retracted work on the record itself; the
        // merge reads the flag (and the publication types the other
        // sources carry) to sink the paper and mark it.
        ...(w.is_retracted ? { retracted: true } : {}),
        // Institution names ride as an internal field for the
        // tiered search's institution power filter; the search
        // handler strips it before any payload leaves the service.
        ...(() => {
          const insts = (w.authorships || [])
            .flatMap((a) => (a && a.institutions) || [])
            .map((i) => i && i.display_name)
            .filter(Boolean)
            .map((s) => String(s).slice(0, 200));
          return insts.length ? { _institutions: [...new Set(insts)].slice(0, 12) } : {};
        })(),
        source: 'OpenAlex',
      };
    });
}

/* --- Merge + dedupe ---------------------------------------------------- */

function normalisedTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function dedupeKey(rec) {
  if (rec.doi) return `doi:${rec.doi.toLowerCase().replace(/^https?:\/\/doi\.org\//, '').trim()}`;
  return `title:${normalisedTitle(rec.title)}`;
}

/* The first author's surname, from whichever shape a source uses:   */
/* "Burkhart K" and "Phelps JR" (PubMed, Europe PMC) carry the       */
/* initials last, a full name (OpenAlex, Semantic Scholar) carries   */
/* the surname last.                                                 */
function firstAuthorSurname(rec) {
  const name = String((rec.authors && rec.authors[0]) || '').trim();
  if (!name) return '';
  const clean = (s) => s.toLowerCase().replace(/[^a-z'-]/g, '');
  const parts = name.split(/\s+/);
  if (parts.length > 1 && clean(parts[parts.length - 1]).length <= 2) return clean(parts[0]);
  return clean(parts[parts.length - 1]);
}

/* Folds one merged entry into another for the best-version pass:    */
/* the base keeps its own fields (the caller passes the published    */
/* version as the base) and takes from the folded entry only what    */
/* it lacks, the longer abstract, and the unions — the same rules    */
/* the DOI merge applies to a second source's record of one work.    */
function foldEntryInto(base, other) {
  base._relevance += other._relevance || 0;
  // The folded record keeps the earliest facet that surfaced
  // either version, by the merge's own rule.
  if (
    other.facet &&
    (!base.facet || FACET_ORDER.indexOf(other.facet) < FACET_ORDER.indexOf(base.facet))
  ) {
    base.facet = other.facet;
  }
  if (other.abstract && (!base.abstract || other.abstract.length > base.abstract.length)) {
    base.abstract = other.abstract;
  }
  if (!base.journal && other.journal) base.journal = other.journal;
  if (!base.year && other.year) base.year = other.year;
  if (other.date) base.date = mergeDate(base.date, other.date);
  if (
    (!base.authors || base.authors.length === 0) &&
    other.authors &&
    other.authors.length
  ) {
    base.authors = other.authors;
    base.authors_more = other.authors_more;
  }
  // A preprint's DOI and link name the preprint, not the paper, so
  // they never fill a published record's gaps.
  if (!other.preprint) {
    if (!base.doi && other.doi) base.doi = other.doi;
    if (!base.link && other.link) base.link = other.link;
  }
  for (const t of other.types || []) {
    if (!base.types.includes(t)) base.types.push(t);
  }
  for (const field of ['subjects', 'age_groups', 'sex']) {
    for (const v of other[field] || []) {
      if (!base[field].includes(v)) base[field].push(v);
    }
  }
  if (
    typeof other.cited_by === 'number' &&
    (typeof base.cited_by !== 'number' || other.cited_by > base.cited_by)
  ) {
    base.cited_by = other.cited_by;
  }
  if (other.free_full_text) base.free_full_text = true;
  if (other.retracted) base.retracted = true;
  if (other._institutions && other._institutions.length) {
    const have = new Set(base._institutions || []);
    for (const inst of other._institutions) have.add(inst);
    base._institutions = [...have].slice(0, 16);
  }
  for (const s of other.sources || []) {
    if (!base.sources.includes(s)) base.sources.push(s);
  }
  return base;
}

/* --- Best-version merge ------------------------------------------- */
/* The DOI merge cannot see that a preprint and the journal article  */
/* it became are one study: their DOIs differ by design. This pass   */
/* groups the merged entries by normalised title and first-author    */
/* surname and folds together those whose years sit within a year    */
/* of each other — a preprint's year and its article's rarely match  */
/* exactly. The published version is the base, so the folded record  */
/* leads with the article's journal and DOI; a study that exists     */
/* only as a preprint stands as it was. Entries with no first        */
/* author or no year cannot be matched this way and stay separate.   */

function bestVersionMerge(entries) {
  const groups = new Map();
  for (const e of entries) {
    const surname = firstAuthorSurname(e);
    const year = Number(e.year) || 0;
    if (!surname || !year) continue;
    const key = `${normalisedTitle(e.title)}|${surname}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const foldedAway = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => (Number(a.year) || 0) - (Number(b.year) || 0));
    const clusters = [[sorted[0]]];
    for (let i = 1; i < sorted.length; i++) {
      const cluster = clusters[clusters.length - 1];
      if ((Number(sorted[i].year) || 0) - (Number(cluster[0].year) || 0) <= 1) {
        cluster.push(sorted[i]);
      } else {
        clusters.push([sorted[i]]);
      }
    }
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const base = cluster.find((e) => !e.preprint) || cluster[0];
      for (const e of cluster) {
        if (e === base) continue;
        foldEntryInto(base, e);
        foldedAway.add(e);
      }
    }
  }
  return entries.filter((e) => !foldedAway.has(e));
}

/* --- Best Match score ---------------------------------------------- */
/* The default order is a blend, not a single signal: the sources'   */
/* own relevance (points per surfacing, as the merge has always      */
/* counted it) stays the largest term; the record's design strength  */
/* is a real component rather than a late tiebreak (eight points a   */
/* step on the platform's scale, so a meta-analysis outranks a case  */
/* report of equal relevance by a clear margin); citations count     */
/* log-scaled, so the difference between 10 and 100 citations moves  */
/* the score as much as the difference between 100 and 1,000 and no  */
/* blockbuster swamps the list; and recency is a mild quarter point  */
/* per year since 1990, capped, so new work edges old work without   */
/* burying it. The reader's other two sorts are computed on the      */
/* page from the year and cited_by fields and keep their pure        */
/* meanings: Newest is the year, Most Cited is the count.            */

function bestMatchScore(rec) {
  let score = rec._relevance || 0;
  score += (STRENGTH_ORDER[rec.strength] - 1) * 8;
  if (typeof rec.cited_by === 'number') {
    score += Math.round(4 * Math.log10(1 + rec.cited_by));
  }
  const year = Number(rec.year) || 0;
  if (year) score += Math.min(Math.max(year - 1990, 0), 40) * 0.25;
  return score;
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
        facet: rec._facet || null,
        _relevance: relevance,
      });
      continue;
    }
    existing._relevance += relevance;
    // A record surfaced by several facets keeps the earliest one
    // in FACET_ORDER, whichever source or formulation found it
    // first — the shelf is a property of the hunt, not of the
    // order the sources happened to answer in.
    if (
      rec._facet &&
      (!existing.facet || FACET_ORDER.indexOf(rec._facet) < FACET_ORDER.indexOf(existing.facet))
    ) {
      existing.facet = rec._facet;
    }
    if (!existing.abstract && rec.abstract) existing.abstract = rec.abstract;
    if (existing.abstract && rec.abstract && rec.abstract.length > existing.abstract.length) {
      existing.abstract = rec.abstract;
    }
    if (!existing.journal && rec.journal) existing.journal = rec.journal;
    if (!existing.year && rec.year) existing.year = rec.year;
    // The date merges by precision, not by arrival: the most
    // precise statement any source made is the one kept.
    if (rec.date) existing.date = mergeDate(existing.date, rec.date);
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
    if (rec.retracted) existing.retracted = true;
    if (rec._institutions && rec._institutions.length) {
      const have = new Set(existing._institutions || []);
      for (const inst of rec._institutions) have.add(inst);
      existing._institutions = [...have].slice(0, 16);
    }
    if (!existing.sources.includes(rec.source)) existing.sources.push(rec.source);
  }
  const merged = bestVersionMerge([...byKey.values()]).map((rec) => {
    const { strength, basisType } = classifyDesign(rec.types);
    // A paper is retracted when a source says so in so many words:
    // Europe PMC and PubMed type it a Retracted Publication (the
    // notice itself is typed a Retraction of Publication), and
    // OpenAlex flags the work directly. The merged record carries
    // the flag only when retracted, like the preprint flag.
    const retracted =
      rec.retracted === true ||
      (rec.types || []).some((t) => /retract/i.test(String(t)));
    return {
      title: rec.title,
      authors: rec.authors || [],
      authors_more: !!rec.authors_more,
      journal: rec.journal || '',
      year: rec.year || null,
      ...(rec.date ? { date: rec.date } : {}),
      doi: rec.doi || '',
      link: rec.link || '',
      abstract: rec.abstract || '',
      design_label: designLabel(rec.types, rec.subjects),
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
      ...(retracted ? { retracted: true } : {}),
      // Claim-mode records carry the facet that surfaced them;
      // topic records never do, so the Research Database response
      // keeps its shape exactly.
      ...(rec.facet ? { facet: rec.facet } : {}),
      // Internal: institution names for the tiered power filter.
      // Stripped by the search handler before the payload leaves.
      ...(rec._institutions && rec._institutions.length
        ? { _institutions: rec._institutions }
        : {}),
      sources: rec.sources,
      _relevance: rec._relevance || 0,
    };
  });
  merged.sort((a, b) => {
    // A retracted paper sinks below everything, however it scored:
    // it stays in the list, flagged, where a claim check can find
    // it and see that it fell.
    if (!!a.retracted !== !!b.retracted) return a.retracted ? 1 : -1;
    const s = bestMatchScore(b) - bestMatchScore(a);
    if (s !== 0) return s;
    const r = (b._relevance || 0) - (a._relevance || 0);
    if (r !== 0) return r;
    return (Number(b.year) || 0) - (Number(a.year) || 0);
  });
  for (const rec of merged) delete rec._relevance;
  return merged;
}

/* --- Per-source timeouts ------------------------------------------- */
/* A hard cap per source, enforced around the whole source call —     */
/* every formulation and every retry — so one laggard can never hold  */
/* the response: at the cap the source settles as failed with the     */
/* timeout as its reason in the sources map, and the other sources'   */
/* records still merge and answer. The fetch layer's per-attempt      */
/* timeouts stay as they are; this cap is the guarantee they cannot   */
/* give (a 9s attempt, a backoff and a second attempt ran to ~19s,    */
/* and Europe PMC's old 30s attempt pair to ~a minute). 8s for most   */
/* sources; Europe PMC gets 12s because its core response is a        */
/* ~300KB body that historically outran even a 9s allowance, while    */
/* its sources are the platform's richest records. The worst case     */
/* for a full search is now the slowest cap, 12s, plus merge time.    */
/* SFH_SEARCH_TIMEOUT_MS (CONFIG.searchTimeoutMs) overrides every     */
/* cap; it exists for the local test suite and is unset in            */
/* production.                                                        */

const SEARCH_SOURCE_TIMEOUT_MS = {
  pubmed: CONFIG.searchTimeoutMs || 8000,
  europe_pmc: CONFIG.searchTimeoutMs || 12000,
  semantic_scholar: CONFIG.searchTimeoutMs || 8000,
  openalex: CONFIG.searchTimeoutMs || 8000,
};

function withSourceTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/* --- Search response cache ----------------------------------------- */
/* Identical searches repeat constantly — the same claim checked      */
/* from two pages, a topic re-typed — so a successful response is     */
/* kept in memory for ten minutes, keyed by the normalised query      */
/* and, for a constrained view, its full constraint set (see          */
/* searchCacheKeyFor below), so two views of one query never share    */
/* a cached answer.                                                   */
/* This caches responses only; no paper corpus is stored, and a       */
/* failed (502) search is never cached. The map is bounded at 100     */
/* entries with the oldest evicted first, and an expired entry is a   */
/* miss. Callers get a deep copy, so a cached payload is never        */
/* mutated by a later step.                                           */

const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 100;
const searchCache = new Map();

function searchCacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return JSON.parse(JSON.stringify(hit.payload));
}

function searchCacheSet(key, payload) {
  if (!searchCache.has(key) && searchCache.size >= SEARCH_CACHE_MAX) {
    searchCache.delete(searchCache.keys().next().value);
  }
  searchCache.set(key, { at: Date.now(), payload: JSON.parse(JSON.stringify(payload)) });
}

/* Runs one source's formulations and concatenates their records,     */
/* each tagged with its rank inside its own formulation's list (the   */
/* merge scores 50 − rank per surfacing, as it always has) and with   */
/* the facet its formulation hunted, which the merge resolves to      */
/* the record's shelf. A source fails only when every formulation     */
/* fails; the first error is the one thrown.                          */
async function runSourceFormulations(fn, formulations, limit, opts) {
  const settled = await Promise.allSettled(formulations.map((f) => fn(f.query, limit, opts)));
  const records = [];
  let firstError = null;
  settled.forEach((res, i) => {
    if (res.status === 'fulfilled') {
      res.value.forEach((rec, idx) => {
        rec._rank = idx;
        rec._facet = formulations[i].facet || null;
        records.push(rec);
      });
    } else if (!firstError) {
      firstError = res.reason;
    }
  });
  if (records.length === 0 && firstError) throw firstError;
  return records;
}

/* --- The definitional canon ----------------------------------------- */
/* A claim's definition shelf has a second source beyond the facet     */
/* formulations: the references of the claim's own top review. A       */
/* review of what a thing is rests on the papers that defined it,      */
/* and those papers are filed under the phenomena, not the claim —     */
/* exactly the ones the keyword hunts miss. So for a claim, the        */
/* top-ranked review-type record in the merged list lends its          */
/* reference list, pulled through the same Semantic Scholar graph      */
/* path /paper-links uses, and the references that speak the claim's   */
/* own key terms join the results on the definition shelf. The pull    */
/* is capped like a source (the graph's key allows one request a      */
/* second and the fetch layer's backoff lives within it), it adds      */
/* at most ten records inside the standing cap of 100 — the canon      */
/* takes the tail seats, displacing the weakest ranked records —       */
/* and it degrades silently: a graph that cannot be reached is a       */
/* note in the sources map, never a failed search.                     */

async function fetchPaperReferences(paper) {
  let found = null;
  if (paper.doi) {
    found = await s2GraphFetch(
      `paper/DOI:${encodeURIComponent(paper.doi)}?fields=${S2_PAPER_FIELDS}`
    );
  }
  if ((!found || !found.paperId) && paper.title) {
    const data = await s2GraphFetch(
      `paper/search?limit=1&fields=${S2_PAPER_FIELDS}&query=${encodeURIComponent(paper.title)}`
    );
    found = (data.data || [])[0] || null;
  }
  if (!found || !found.paperId) return [];
  const data = await s2GraphFetch(
    `paper/${encodeURIComponent(found.paperId)}/references?limit=100&fields=${S2_PAPER_FIELDS}`
  );
  return (data.data || [])
    .map((row) => row && row.citedPaper)
    .filter((p) => p && p.title)
    .map(s2PaperRecord)
    .sort((a, b) => (b.cited_by || 0) - (a.cited_by || 0));
}

/* Returns the canon records in the search response's own shape,      */
/* or an empty list. A reference speaks the claim's terms when its    */
/* title or abstract names the claim's subject together with at      */
/* least one more key term, or any three key terms — a lone shared   */
/* word is not the canon, it is a coincidence.                        */
async function pullClaimCanon(results, kt, status) {
  const review = results.find((rec) =>
    (rec.publication_types || []).some((t) => /review|meta[-\s]?analysis/i.test(String(t)))
  );
  if (!review || (!review.doi && !review.title) || kt.length === 0) return [];
  let refs;
  try {
    refs = await withSourceTimeout(
      fetchPaperReferences(review),
      SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
    );
  } catch (err) {
    status.canon = `error: ${(err && err.message) || 'fetch failed'}`;
    console.error(`research-search canon: ${err && err.message}`);
    return [];
  }
  const subject = kt[0];
  const matches = refs.filter((rec) => {
    const tokens = new Set(tokenizeForSearch(`${rec.title} ${rec.abstract}`));
    const shared = kt.filter((t) => tokens.has(t)).length;
    return shared >= 3 || (tokens.has(subject) && shared >= 2);
  });
  if (matches.length === 0) return [];
  const raw = matches.slice(0, 10).map((rec) => ({
    ...rec,
    source: 'Semantic Scholar',
    _facet: 'definition',
  }));
  return mergeRecords(raw);
}

/* --- Search tiers: SELINA, WAYNE, NOLAN ---------------------------- */
/* The tiered search (owner's order, 2026-12-18): every member gets    */
/* the same correct answer; what the tier buys is depth and tooling.   */
/* SELINA is the standing engine — signed-out visitors and Runner      */
/* members, behaviour unchanged in every particular. WAYNE (Ultra      */
/* Runner) pulls a far deeper pool per source, adds a Europe PMC       */
/* full-text pass, honours the author / journal / institution power    */
/* filters, and unlocks similar papers, exports and saved searches     */
/* with alerts. NOLAN (Pro Researcher) is everything WAYNE has, plus   */
/* a Muse semantic re-rank of Best Match, the two-hop citation        */
/* graph, author / journal / topic follows, a retraction watch over    */
/* the member's saved papers, a searchable own library with private    */
/* notes, shared lab collections, and API-key access. The tier comes   */
/* only from the signed customer's sfh.tier metafield — never from     */
/* the request body — and the active engine's name rides every search  */
/* response so the theme can show which engine answered.               */

const TIER_RANK = { ultra: 1, pro: 2 };
const tierRankOf = (tier) => TIER_RANK[tier] || 0;

function engineForTier(tier) {
  return tier === 'pro' ? 'NOLAN' : tier === 'ultra' ? 'WAYNE' : 'SELINA';
}

/* Tier reads are cached per member for five minutes: a search         */
/* consults the tier on every call (cache key, pool size, engine       */
/* name), and the customer read behind it is a full Admin round-trip.  */
/* The protocol-submit gate keeps reading the tier uncached — a gate   */
/* wants the freshest word; a search wants speed. A context may also   */
/* carry a tierOverride, set only by the service itself (the API-key   */
/* route, whose caller authenticated as a Pro member).                 */
const tierCache = new Map();
const TIER_CACHE_TTL_MS = 5 * 60 * 1000;

async function resolveTier(ctx) {
  if (ctx && ctx.tierOverride) return ctx.tierOverride;
  if (!ctx || !ctx.customerGid) return '';
  const hit = tierCache.get(ctx.customerGid);
  if (hit && Date.now() - hit.at < TIER_CACHE_TTL_MS) return hit.tier;
  let tier = '';
  try {
    const { customer, fields } = await readCustomer(ctx.customerGid);
    tier = memberTier(customer, fields);
  } catch (err) {
    console.error(`resolveTier: ${err && err.message}`);
  }
  tierCache.set(ctx.customerGid, { tier, at: Date.now() });
  return tier;
}

/* The per-source pool a tiered search asks for. The sources cap what  */
/* they will return in one call — PubMed and Europe PMC take 500,      */
/* OpenAlex 200 per page, Semantic Scholar 100 — so WAYNE and NOLAN    */
/* ask for the cap: a topic search pulls 500 / 500 / 100 / 200         */
/* records pre-merge against SELINA's 50 each. A claim's formulations  */
/* are several per source, so the claim target is 250, still five      */
/* times the standing 25. The per-source timeouts are untouched: a     */
/* deeper pull that outruns its cap settles as that source's error,    */
/* exactly as a shallow one does.                                      */
const TIERED_SOURCE_CAPS = { pubmed: 500, europe_pmc: 500, semantic_scholar: 100, openalex: 200 };

function sourceFetchLimit(name, baseLimit, constraints, tiered, mode) {
  let limit = constraints.widePool ? Math.max(baseLimit, CONSTRAINED_FETCH_LIMIT) : baseLimit;
  if (!tiered) return limit;
  const target = mode === 'claim' ? 250 : 500;
  return Math.min(TIERED_SOURCE_CAPS[name] || limit, Math.max(limit, target));
}

/* The merged cap: SELINA answers at most 100 results, as it always    */
/* has. A tiered search's deeper pool earns a deeper answer: 250.      */
const TIERED_RESULT_CAP = 250;

/* The power filters (WAYNE and up): author and journal match as       */
/* case-insensitive substrings over the merged record's own fields;    */
/* institution matches over the affiliation names the sources          */
/* carried (Europe PMC author affiliations, OpenAlex institutions)     */
/* — a record whose sources named no institution is not excluded by    */
/* an institution filter, because absence is not a mismatch: the       */
/* filter narrows where it can speak and stays silent where it         */
/* cannot. Applied in the merge step, over the whole pool, before      */
/* the cap — never as a cut of the capped slice.                       */
function parsePowerFilters(body) {
  return {
    author: cleanText(body && body.author, 120).toLowerCase(),
    journal: cleanText(body && body.journal, 120).toLowerCase(),
    institution: cleanText(body && body.institution, 120).toLowerCase(),
  };
}

function hasPowerFilters(power) {
  return !!(power.author || power.journal || power.institution);
}

function applyPowerFilters(records, power) {
  return records.filter((r) => {
    if (
      power.author &&
      !(r.authors || []).some((a) => String(a).toLowerCase().includes(power.author))
    ) {
      return false;
    }
    if (power.journal && !String(r.journal || '').toLowerCase().includes(power.journal)) {
      return false;
    }
    if (
      power.institution &&
      (r._institutions || []).length > 0 &&
      !r._institutions.some((i) => String(i).toLowerCase().includes(power.institution))
    ) {
      return false;
    }
    return true;
  });
}

/* --- View constraints ---------------------------------------------- */
/* The Research Database's dropdown views — Most Cited Classics,      */
/* Before 2000, the citation and access filters — used to be a        */
/* client-side cut of one default fetch: the page asked for the       */
/* newest-heavy "neuroscience" haul and filtered the slice it got,    */
/* so a classics view only ever saw the classics that happened to     */
/* sit inside a recent slice (measured live Dec 17: All Papers page   */
/* 1 was 24 papers from 2026 and 1 from 2027, and the classics view   */
/* filled by luck). The fix the owner ordered: the view's own         */
/* constraints ride the request and the SERVICE applies them at       */
/* query time. Each source takes the constraints it can express       */
/* natively (its own date bounds, sorts and filter fields — see the   */
/* four search functions), and the merge then applies the whole set   */
/* over the fetched pool, so a constraint no source can express        */
/* still binds. A year-bounded or Most Cited view fetches a wider     */
/* pool per source (200 against the standing 50), because the         */
/* records it wants are exactly the ones a relevance-capped fetch     */
/* leaves behind; the per-source timeouts still cap the wait. The     */
/* response shape never changes: same fields, same 100 cap, and an    */
/* unconstrained request runs exactly the search it always has —      */
/* the cache key proves it, since only a constrained request keys     */
/* on anything beyond the query.                                      */
/*                                                                    */
/* A date window (date_from / date_to, YYYY-MM-DD) is the same kind   */
/* of constraint at day precision — the papers page's This Week and   */
/* This Month views send one. Each source expresses it natively at    */
/* that precision, the fetch widens the same way, and the merge       */
/* enforces it at the precision the window itself states: a window   */
/* spanning whole calendar years admits a record that knows only     */
/* its year, while a narrower window admits only records carrying a  */
/* full date inside it — a record whose date is missing, or coarser  */
/* than the window, is excluded, never guessed in.                    */

const CONSTRAINED_FETCH_LIMIT = 200;

function parseSearchConstraints(body) {
  const year = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1000 && n <= 2100 ? n : null;
  };
  let yearFrom = year(body.year_from);
  let yearTo = year(body.year_to);
  // A window given backwards is the same window read the other way.
  if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
    const t = yearFrom;
    yearFrom = yearTo;
    yearTo = t;
  }
  // A date bound counts only as a real calendar date in full
  // YYYY-MM-DD form; anything else is no bound at all, never a
  // guessed one.
  const fullDate = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    const [y, m, d] = v.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
      ? v
      : null;
  };
  let dateFrom = fullDate(body.date_from);
  let dateTo = fullDate(body.date_to);
  if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
    const t = dateFrom;
    dateFrom = dateTo;
    dateTo = t;
  }
  const sort = ['best', 'newest', 'most_cited'].includes(body.sort) ? body.sort : 'best';
  const flag = (v) => v === true || v === 1 || v === '1' || v === 'true';
  const c = {
    yearFrom,
    yearTo,
    dateFrom,
    dateTo,
    sort,
    fulltext: flag(body.fulltext),
    preprints: flag(body.preprints),
    cited100: flag(body.cited100),
    cross: flag(body.cross),
  };
  c.constrained =
    c.yearFrom !== null ||
    c.yearTo !== null ||
    c.dateFrom !== null ||
    c.dateTo !== null ||
    c.sort !== 'best' ||
    c.fulltext ||
    c.preprints ||
    c.cited100 ||
    c.cross;
  // The wider pool is for the views whose records a relevance fetch
  // buries: anything bounded above by a year or a date, anything
  // bounded below by a date, and the citation order.
  c.widePool =
    c.yearTo !== null || c.dateFrom !== null || c.dateTo !== null || c.sort === 'most_cited';
  return c;
}

function searchCacheKeyFor(query, c) {
  const base = query.toLowerCase().replace(/\s+/g, ' ');
  if (!c.constrained) return base;
  const parts = [base];
  if (c.yearFrom !== null) parts.push(`from:${c.yearFrom}`);
  if (c.yearTo !== null) parts.push(`to:${c.yearTo}`);
  if (c.dateFrom !== null) parts.push(`dfrom:${c.dateFrom}`);
  if (c.dateTo !== null) parts.push(`dto:${c.dateTo}`);
  if (c.sort !== 'best') parts.push(`sort:${c.sort}`);
  if (c.fulltext) parts.push('fulltext');
  if (c.preprints) parts.push('preprints');
  if (c.cited100) parts.push('cited100');
  if (c.cross) parts.push('cross');
  return parts.join('|');
}

/* Applies the whole constraint set to the merged list: the year     */
/* window, the date window and the four flags as filters (a record   */
/* that cannot prove it sits inside a window, at the precision the   */
/* window states, falls), then the view's own order for Newest and  */
/* Most Cited — pure meanings, the same ones the page computes,      */
/* with a retracted paper still sunk below everything, as Best Match */
/* has always held it. Best leaves the merged order untouched.       */
function applySearchConstraints(records, c) {
  let out = records;
  if (c.yearFrom !== null || c.yearTo !== null) {
    out = out.filter((r) => {
      const y = Number(r.year) || null;
      if (y === null) return false;
      if (c.yearFrom !== null && y < c.yearFrom) return false;
      if (c.yearTo !== null && y > c.yearTo) return false;
      return true;
    });
  }
  if (c.dateFrom !== null || c.dateTo !== null) {
    // A date window binds at the precision the window itself
    // states. A window whose bounds sit on whole calendar years
    // (a January 1 start, a December 31 end, either end open) asks
    // at year precision, so a record is judged by the fullest date
    // it carries: a full date against the bounds themselves, a
    // year-month against the bounds' year-months, a bare year
    // against the bounds' years. Any narrower window asks at day
    // precision, and only a record carrying a full date inside it
    // stands — a year-month or a bare year is never guessed in.
    const yearAligned =
      (c.dateFrom === null || c.dateFrom.slice(5) === '01-01') &&
      (c.dateTo === null || c.dateTo.slice(5) === '12-31');
    out = out.filter((r) => {
      if (r.date && r.date.length >= 10) {
        if (c.dateFrom !== null && r.date < c.dateFrom) return false;
        if (c.dateTo !== null && r.date > c.dateTo) return false;
        return true;
      }
      if (!yearAligned) return false;
      if (r.date) {
        if (c.dateFrom !== null && r.date < c.dateFrom.slice(0, 7)) return false;
        if (c.dateTo !== null && r.date > c.dateTo.slice(0, 7)) return false;
        return true;
      }
      const y = Number(r.year) || null;
      if (y === null) return false;
      if (c.dateFrom !== null && y < Number(c.dateFrom.slice(0, 4))) return false;
      if (c.dateTo !== null && y > Number(c.dateTo.slice(0, 4))) return false;
      return true;
    });
  }
  if (c.fulltext) out = out.filter((r) => r.free_full_text === true);
  if (c.preprints) out = out.filter((r) => r.preprint === true);
  if (c.cited100) out = out.filter((r) => (r.cited_by || 0) >= 100);
  if (c.cross) out = out.filter((r) => (r.sources || []).length > 1);
  if (c.sort === 'most_cited' || c.sort === 'newest') {
    out = [...out].sort((a, b) => {
      if (!!a.retracted !== !!b.retracted) return a.retracted ? 1 : -1;
      const primary =
        c.sort === 'most_cited'
          ? (b.cited_by || 0) - (a.cited_by || 0)
          : (Number(b.year) || 0) - (Number(a.year) || 0);
      if (primary !== 0) return primary;
      const secondary =
        c.sort === 'most_cited'
          ? (Number(b.year) || 0) - (Number(a.year) || 0)
          : (b.cited_by || 0) - (a.cited_by || 0);
      return secondary;
    });
  }
  return out;
}

async function handleResearchSearch(ctx, body) {
  const query = cleanText(body.query, 300);
  if (!query) return [400, { ok: false, error: 'query_required' }];
  const constraints = parseSearchConstraints(body || {});
  // The caller's tier decides the engine. A signed-out visitor and
  // a Runner member run SELINA: the cache key, the pool and the cap
  // are exactly the ones this search has always used. A tiered
  // member's key carries the engine name and any power filters, so
  // a deep WAYNE answer can never be served to a SELINA caller or
  // the other way round.
  const tier = await resolveTier(ctx);
  const tiered = tierRankOf(tier) >= 1;
  const engine = engineForTier(tier);
  const power = parsePowerFilters(body);
  const powerActive = tiered && hasPowerFilters(power);
  let cacheKey = searchCacheKeyFor(query, constraints);
  if (tiered) {
    cacheKey = `${engine}|${cacheKey}`;
    if (powerActive) {
      if (power.author) cacheKey += `|author:${power.author}`;
      if (power.journal) cacheKey += `|journal:${power.journal}`;
      if (power.institution) cacheKey += `|institution:${power.institution}`;
    }
  }
  const cached = searchCacheGet(cacheKey);
  if (cached) {
    cached.engine = engine;
    const annotated = await annotatePaperThreads(cached);
    return [200, await maybeRerankSearch(tier, body, constraints, annotated)];
  }
  const words = query.split(/\s+/).filter(Boolean);
  const mode = words.length >= 5 || CLAIM_MARKERS.test(query) ? 'claim' : 'topic';
  const { terms, limit, plans } = buildSearchPlans(query, mode, { tiered });
  const resultCap = tiered ? TIERED_RESULT_CAP : 100;
  const sources = [
    ['pubmed', searchPubMed],
    ['europe_pmc', searchEuropePmc],
    ['semantic_scholar', searchSemanticScholar],
    ['openalex', searchOpenAlex],
  ];
  const settled = await Promise.allSettled(
    sources.map(([name, fn]) =>
      withSourceTimeout(
        runSourceFormulations(
          fn,
          plans[name],
          sourceFetchLimit(name, limit, constraints, tiered, mode),
          constraints
        ),
        SEARCH_SOURCE_TIMEOUT_MS[name]
      )
    )
  );
  const status = {};
  const all = [];
  settled.forEach((res, i) => {
    const name = sources[i][0];
    if (res.status === 'fulfilled') {
      status[name] = 'ok';
      all.push(...res.value);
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
  let mergedAll = mergeRecords(all);
  if (constraints.constrained) mergedAll = applySearchConstraints(mergedAll, constraints);
  if (powerActive) mergedAll = applyPowerFilters(mergedAll, power);
  let results = mergedAll.slice(0, resultCap);
  // The definitional canon (claims only): the top review's own
  // references that speak the claim's terms join the definition
  // shelf, inside the cap — see pullClaimCanon above.
  if (mode === 'claim') {
    const canon = await pullClaimCanon(results, keyTerms(query), status);
    if (canon.length) {
      const seen = new Set(results.map(dedupeKey));
      const fresh = canon.filter((rec) => !seen.has(dedupeKey(rec)));
      if (fresh.length) {
        results = [...results.slice(0, Math.max(0, resultCap - fresh.length)), ...fresh];
        // A constrained claim view keeps its bounds over the canon
        // too: the shelf joins inside the view, not around it.
        if (constraints.constrained) results = applySearchConstraints(results, constraints);
        if (powerActive) results = applyPowerFilters(results, power);
      }
    }
  }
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
  // The institution names were merge-step working data for the
  // power filter; they never leave the service.
  for (const rec of results) delete rec._institutions;
  const payload = { ok: true, query, mode, terms, results, sources: status, engine };
  searchCacheSet(cacheKey, payload);
  // Thread annotation runs on the returned copy, after the cache
  // has taken its own: a thread started a minute ago shows on a
  // cached search too, and the cache never freezes a thread count.
  // The NOLAN re-rank likewise runs on the returned copy only, so
  // the cache always holds the standing order.
  const annotated = await annotatePaperThreads(payload);
  return [200, await maybeRerankSearch(tier, body, constraints, annotated)];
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

/* --- Paper links (cited-by chasing) ----------------------------------- */
/*   /paper-links — the evidence chain around one paper: the papers       */
/*   that cite it and the papers it rests on, from Semantic Scholar's     */
/*   citation graph — the one source that holds both directions. It       */
/*   stands on the same public footing as the research search (signed     */
/*   proxy, rate limit, no identity) and degrades the same honest way:    */
/*   the response names the source in its sources map, a paper the        */
/*   graph does not carry answers with empty lists and the miss stated,   */
/*   and a source that cannot be reached at all returns the research      */
/*   search's sources_unavailable shape. Nothing is invented: a list      */
/*   is what the graph returned, most-cited first, at most ten each way.  */

const S2_PAPER_FIELDS =
  'title,authors,year,publicationDate,abstract,externalIds,venue,publicationTypes,url,citationCount';

function s2PaperRecord(p) {
  const doi = (p.externalIds && p.externalIds.DOI) || '';
  const date = parseIsoPubDate(p.publicationDate);
  return {
    title: String(p.title || '').replace(/\s+/g, ' ').trim(),
    ...cleanAuthors((p.authors || []).map((a) => a && a.name)),
    journal: p.venue || '',
    year: p.year || null,
    ...(date ? { date } : {}),
    doi,
    link: doi ? `https://doi.org/${doi}` : p.url || '',
    abstract: truncateAbstract(p.abstract || ''),
    ...(typeof p.citationCount === 'number' ? { cited_by: p.citationCount } : {}),
  };
}

async function s2GraphFetch(path) {
  return fetchJson(`https://api.semanticscholar.org/graph/v1/${path}`, {
    // The fetch layer's own backoff answers a 429 (the key's limit
    // is one request a second) by waiting and retrying, which is
    // how this service already lives within the source's limits.
    retries: 2,
    headers: CONFIG.semanticScholarApiKey ? { 'x-api-key': CONFIG.semanticScholarApiKey } : null,
  });
}

async function handlePaperLinks(ctx, body) {
  const doi = cleanText(body.doi, 200)
    .replace(/^https?:\/\/doi\.org\//i, '')
    .trim()
    .toLowerCase();
  const title = cleanText(body.title, 300);
  if (!doi && !title) return [400, { ok: false, error: 'doi_or_title_required' }];
  // Tiered depth: SELINA lists at most ten each way, as it always
  // has; WAYNE and NOLAN list twenty-five.
  const tier = await resolveTier(ctx);
  const engine = engineForTier(tier);
  const linkCap = tierRankOf(tier) >= 1 ? 25 : 10;
  let paper = null;
  try {
    if (doi) {
      paper = await s2GraphFetch(
        `paper/DOI:${encodeURIComponent(doi)}?fields=${S2_PAPER_FIELDS}`
      );
    } else {
      const data = await s2GraphFetch(
        `paper/search?limit=1&fields=${S2_PAPER_FIELDS}&query=${encodeURIComponent(title)}`
      );
      paper = (data.data || [])[0] || null;
    }
  } catch (err) {
    return [
      502,
      {
        ok: false,
        error: 'sources_unavailable',
        sources: { semantic_scholar: `error: ${(err && err.message) || 'fetch failed'}` },
      },
    ];
  }
  if (!paper || !paper.paperId) {
    return [
      200,
      {
        ok: true,
        citing: [],
        references: [],
        sources: { semantic_scholar: 'error: paper not found' },
        engine,
      },
    ];
  }
  const id = encodeURIComponent(paper.paperId);
  const [citations, references] = await Promise.allSettled([
    s2GraphFetch(`paper/${id}/citations?limit=100&fields=${S2_PAPER_FIELDS}`),
    s2GraphFetch(`paper/${id}/references?limit=100&fields=${S2_PAPER_FIELDS}`),
  ]);
  const unwrap = (res, key) => {
    if (res.status !== 'fulfilled') return null;
    return (res.value.data || [])
      .map((row) => row && row[key])
      .filter((p) => p && p.title)
      .map(s2PaperRecord)
      .sort((a, b) => (b.cited_by || 0) - (a.cited_by || 0))
      .slice(0, linkCap);
  };
  const citing = unwrap(citations, 'citingPaper');
  const refs = unwrap(references, 'citedPaper');
  if (citing === null && refs === null) {
    const reason =
      (citations.reason && citations.reason.message) || 'fetch failed';
    return [
      502,
      {
        ok: false,
        error: 'sources_unavailable',
        sources: { semantic_scholar: `error: ${reason}` },
      },
    ];
  }
  const failed = [citations, references].find((r) => r.status === 'rejected');
  return [
    200,
    {
      ok: true,
      citing: citing || [],
      references: refs || [],
      sources: {
        semantic_scholar: failed
          ? `error: ${(failed.reason && failed.reason.message) || 'fetch failed'}`
          : 'ok',
      },
      engine,
    },
  ];
}

/* --- Tiered search endpoints (WAYNE and NOLAN) ------------------------ */
/* The endpoints the tier buys, beyond the deeper search itself. Each     */
/* one reads the caller's tier from the signed customer record and        */
/* refuses below its tier with 403 tier_required; the tier never comes    */
/* from the request body. Nothing here returns a verdict or a grade.      */

/* -- NOLAN: the semantic re-rank -------------------------------------- */
/* Best Match's standing order is the merge's own arithmetic. NOLAN      */
/* adds one Muse pass over the top thirty merged results, ordered by   */
/* what the query means rather than by term overlap — the same model     */
/* client Bane uses, a short timeout, a strict JSON-only reply. Any      */
/* failure — no key configured, a timeout, a reply that is not the       */
/* JSON array asked for — falls back silently to the standing order,     */
/* and the response says reranked: true only when the pass actually      */
/* reordered the list. The re-rank runs on the returned copy; the        */
/* response cache always holds the standing order.                       */

const RERANK_TIMEOUT_MS = 8000;
const RERANK_POOL = 30;

async function callMuseShort(messages, maxTokens) {
  const res = await fetch(`${CONFIG.museApiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${baneApiKey()}`,
    },
    body: JSON.stringify({
      model: CONFIG.museModel,
      messages,
      max_tokens: maxTokens,
    }),
    signal:
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(RERANK_TIMEOUT_MS)
        : undefined,
  });
  if (!res.ok) throw new Error(`muse model HTTP ${res.status}`);
  const data = await res.json();
  const choice = data && data.choices && data.choices[0];
  const text = choice && choice.message && choice.message.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('muse model empty reply');
  return text.trim();
}

async function rerankSearchResults(query, results) {
  const top = results.slice(0, RERANK_POOL);
  const listing = top
    .map((r, i) => {
      const authors = (r.authors || []).slice(0, 3).join(', ');
      const head = `${i}. ${r.title} — ${authors}${r.year ? ` (${r.year})` : ''}${r.journal ? `, ${r.journal}` : ''}`;
      return `${head}\n${String(r.abstract || '').slice(0, 240)}`;
    })
    .join('\n');
  const text = await callMuseShort(
    [
      {
        role: 'developer',
        content:
          'You rank research papers by how well each one answers the meaning of a search query. Reply with only a JSON array of the result numbers, best first, each number exactly once. No other text.',
      },
      { role: 'user', content: `RERANK_JSON\nQuery: ${query}\n\nResults:\n${listing}` },
    ],
    512
  );
  const m = text.match(/\[[\d,\s]+\]/);
  if (!m) return null;
  let order;
  try {
    order = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(order)) return null;
  const seen = new Set();
  const picked = [];
  for (const n of order) {
    const idx = Number(n);
    if (!Number.isInteger(idx) || idx < 0 || idx >= top.length || seen.has(idx)) continue;
    seen.add(idx);
    picked.push(top[idx]);
  }
  if (picked.length === 0) return null;
  for (let i = 0; i < top.length; i++) {
    if (!seen.has(i)) picked.push(top[i]);
  }
  return [...picked, ...results.slice(RERANK_POOL)];
}

async function maybeRerankSearch(tier, body, constraints, payload) {
  if (tier !== 'pro') return payload;
  if (!baneApiKey()) return payload;
  if (!(body && body.rerank === true) && constraints.sort !== 'best') return payload;
  if (!payload || !Array.isArray(payload.results) || payload.results.length < 2) return payload;
  try {
    const reordered = await rerankSearchResults(payload.query, payload.results);
    if (!reordered) return payload;
    payload.results = reordered;
    payload.reranked = true;
    return payload;
  } catch (err) {
    console.error(`research-search rerank: ${err && err.message}`);
    return payload;
  }
}

/* -- WAYNE: more like this -------------------------------------------- */
/* /paper-similar — the nearest neighbours of one paper: Semantic        */
/* Scholar's recommendations for it, plus the related works OpenAlex     */
/* names for the same DOI. Each leg states itself in the sources map     */
/* and degrades on its own: a leg that fails or finds nothing never      */
/* sinks the other. The seed paper itself never appears in its own       */
/* neighbour list.                                                       */

async function resolveS2Paper(doi, title) {
  if (doi) {
    const p = await s2GraphFetch(
      `paper/DOI:${encodeURIComponent(doi)}?fields=${S2_PAPER_FIELDS}`
    );
    if (p && p.paperId) return p;
  }
  if (title) {
    const data = await s2GraphFetch(
      `paper/search?limit=1&fields=${S2_PAPER_FIELDS}&query=${encodeURIComponent(title)}`
    );
    const p = (data.data || [])[0] || null;
    if (p && p.paperId) return p;
  }
  return null;
}

async function handlePaperSimilar(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const doi = normaliseDoi(body.doi);
  const title = cleanText(body.title, 300);
  if (!doi && !title) return [400, { ok: false, error: 'doi_or_title_required' }];
  const sources = {};
  const found = [];
  try {
    const paper = await withSourceTimeout(
      resolveS2Paper(doi, title),
      SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
    );
    if (paper) {
      const data = await withSourceTimeout(
        fetchJson(
          `https://api.semanticscholar.org/recommendations/v1/papers/forpaper/${encodeURIComponent(paper.paperId)}?limit=20&fields=${S2_PAPER_FIELDS}`,
          {
            retries: 1,
            headers: CONFIG.semanticScholarApiKey
              ? { 'x-api-key': CONFIG.semanticScholarApiKey }
              : null,
          }
        ),
        SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
      );
      for (const p of data.recommendedPapers || []) {
        if (p && p.title) found.push(s2PaperRecord(p));
      }
      sources.semantic_scholar = 'ok';
    } else {
      sources.semantic_scholar = 'error: paper not found';
    }
  } catch (err) {
    sources.semantic_scholar = `error: ${(err && err.message) || 'fetch failed'}`;
  }
  if (doi) {
    try {
      const work = await withSourceTimeout(
        openAlexPaperByDoi(doi),
        SEARCH_SOURCE_TIMEOUT_MS.openalex
      );
      const related = (work && work.related_works) || [];
      const ids = related
        .slice(0, 25)
        .map((u) => String(u).split('/').pop())
        .filter(Boolean);
      if (ids.length) {
        const data = await withSourceTimeout(
          fetchJson(
            'https://api.openalex.org/works?per-page=25&mailto=letters@studyforahead.com&filter=' +
              encodeURIComponent(`ids.openalex:${ids.join('|')}`) +
              (CONFIG.openAlexApiKey
                ? `&api_key=${encodeURIComponent(CONFIG.openAlexApiKey)}`
                : ''),
            { retries: 1 }
          ),
          SEARCH_SOURCE_TIMEOUT_MS.openalex
        );
        for (const w of data.results || []) {
          if (!w || !w.title) continue;
          const wdoi = String(w.doi || '').replace(/^https?:\/\/doi\.org\//, '');
          found.push({
            title: String(w.title).replace(/\s+/g, ' ').trim(),
            ...cleanAuthors((w.authorships || []).map((a) => a.author && a.author.display_name)),
            journal:
              (w.primary_location &&
                w.primary_location.source &&
                w.primary_location.source.display_name) ||
              '',
            year: w.publication_year || null,
            doi: wdoi,
            link: wdoi ? `https://doi.org/${wdoi}` : w.id || '',
            abstract: truncateAbstract(openAlexAbstract(w)),
            ...(typeof w.cited_by_count === 'number' ? { cited_by: w.cited_by_count } : {}),
          });
        }
      }
      sources.openalex = 'ok';
    } catch (err) {
      sources.openalex = `error: ${(err && err.message) || 'fetch failed'}`;
    }
  }
  const seedTitle = title ? normalisedTitle(title) : '';
  const seen = new Set();
  const similar = [];
  for (const rec of found) {
    if (seedTitle && normalisedTitle(rec.title) === seedTitle) continue;
    const key = dedupeKey(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    similar.push(rec);
  }
  similar.sort((a, b) => (b.cited_by || 0) - (a.cited_by || 0));
  return [
    200,
    { ok: true, similar: similar.slice(0, 20), sources, engine: engineForTier(tier) },
  ];
}

/* -- WAYNE: exports ---------------------------------------------------- */
/* /search-export runs the member's own tier search over the request's   */
/* query and constraints and returns the result set as a file: CSV with  */
/* a header row, BibTeX entries keyed by first-author surname and year,  */
/* or RIS (TY/JOUR … ER) that Zotero and EndNote import directly.        */

function bibtexClean(s) {
  return String(s || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

function bibtexKeyFor(rec, used) {
  const first = (rec.authors || [])[0] || 'paper';
  // Author names arrive in both shapes the sources use — full
  // ("Kimberly Burkhart") and abbreviated ("Burkhart K") — so a
  // lone trailing initial is not the surname; the first token is.
  const parts = String(first).split(/\s+/).filter(Boolean);
  let surname = parts[parts.length - 1] || 'paper';
  if (/^[A-Za-z]$/.test(surname) && parts.length > 1) surname = parts[0];
  surname = surname.replace(/[^A-Za-z0-9]/g, '') || 'paper';
  const base = `${surname}${rec.year || ''}`;
  let key = base;
  let n = 0;
  while (used.has(key)) {
    n += 1;
    key = base + String.fromCharCode(96 + n);
  }
  used.add(key);
  return key;
}

function exportBibtex(results) {
  const used = new Set();
  const entries = results.map((r) => {
    const lines = [`@article{${bibtexKeyFor(r, used)},`];
    if (r.title) lines.push(`  title = {${bibtexClean(r.title)}},`);
    if ((r.authors || []).length) {
      lines.push(`  author = {${bibtexClean(r.authors.join(' and '))}},`);
    }
    if (r.journal) lines.push(`  journal = {${bibtexClean(r.journal)}},`);
    if (r.year) lines.push(`  year = {${r.year}},`);
    if (r.doi) lines.push(`  doi = {${bibtexClean(r.doi)}},`);
    if (r.link) lines.push(`  url = {${bibtexClean(r.link)}},`);
    if (r.abstract) lines.push(`  abstract = {${bibtexClean(r.abstract)}},`);
    lines.push('}');
    return lines.join('\n');
  });
  return entries.join('\n\n') + '\n';
}

function exportRis(results) {
  const out = [];
  for (const r of results) {
    out.push('TY  - JOUR');
    if (r.title) out.push(`TI  - ${String(r.title).replace(/\s+/g, ' ')}`);
    for (const a of r.authors || []) out.push(`AU  - ${a}`);
    if (r.journal) out.push(`JO  - ${r.journal}`);
    if (r.year) out.push(`PY  - ${r.year}`);
    if (r.doi) out.push(`DO  - ${r.doi}`);
    if (r.link) out.push(`UR  - ${r.link}`);
    if (r.abstract) out.push(`N2  - ${String(r.abstract).replace(/\s+/g, ' ')}`);
    out.push('ER  - ');
    out.push('');
  }
  return out.join('\n');
}

function exportCsv(results) {
  const rows = [
    ['title', 'authors', 'journal', 'year', 'doi', 'link', 'cited_by', 'abstract'].join(','),
  ];
  for (const r of results) {
    rows.push(
      [
        r.title || '',
        (r.authors || []).join('; '),
        r.journal || '',
        r.year || '',
        r.doi || '',
        r.link || '',
        typeof r.cited_by === 'number' ? r.cited_by : '',
        r.abstract || '',
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return rows.join('\n') + '\n';
}

async function handleSearchExport(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const format = cleanText(body.format, 10).toLowerCase();
  if (!['csv', 'bibtex', 'ris'].includes(format)) {
    return [400, { ok: false, error: 'bad_format' }];
  }
  const [status, payload] = await handleResearchSearch(ctx, body);
  if (status !== 200) return [status, payload];
  const stamp = todayInShopTz();
  if (format === 'csv') {
    return [
      200,
      null,
      {
        contentType: 'text/csv; charset=utf-8',
        body: exportCsv(payload.results),
        filename: `sfh-search-${stamp}.csv`,
      },
    ];
  }
  if (format === 'bibtex') {
    return [
      200,
      null,
      {
        contentType: 'application/x-bibtex; charset=utf-8',
        body: exportBibtex(payload.results),
        filename: `sfh-search-${stamp}.bib`,
      },
    ];
  }
  return [
    200,
    null,
    {
      contentType: 'application/x-research-info-systems; charset=utf-8',
      body: exportRis(payload.results),
      filename: `sfh-search-${stamp}.ris`,
    },
  ];
}

/* -- WAYNE: saved searches and alerts --------------------------------- */
/* A saved search is the query plus the view constraints it was saved    */
/* under, stored on the member's record (sfh.saved_searches). Saving      */
/* runs the search once and seeds the entry's seen set with what it      */
/* returns today, so an alert means a paper the search had not returned   */
/* before — records carry a year, not a date, so "new" also requires      */
/* the paper's year to reach the year the entry last checked.             */
/* /saved-search-alerts is the consuming call: it re-runs each saved      */
/* search (at most ten per call), returns the new items, and advances     */
/* last_checked and the seen set. /digest peeks at the same computation   */
/* without advancing anything. Caps: 50 saved searches for Ultra, 200     */
/* for Pro.                                                               */

const SAVED_SEARCH_CAPS = { ultra: 50, pro: 200 };
const SAVED_SEARCH_ALERT_RUNS = 10;

function loadSavedSearches(fields) {
  return asArray(fields.saved_searches).filter(
    (e) => e && typeof e === 'object' && typeof e.query === 'string' && e.query
  );
}

function savedSearchPublic(entry) {
  return {
    id: entry.id,
    query: entry.query,
    constraints: entry.constraints || {},
    label: entry.label || '',
    created: entry.created || '',
    last_checked: entry.last_checked || '',
  };
}

async function handleSavedSearchSave(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const query = cleanText(body.query, 300);
  if (!query) return [400, { ok: false, error: 'query_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const entries = loadSavedSearches(fields);
  const cap = SAVED_SEARCH_CAPS[tier] || SAVED_SEARCH_CAPS.ultra;
  if (entries.length >= cap) return [409, { ok: false, error: 'saved_search_cap' }];
  const constraints =
    body.constraints && typeof body.constraints === 'object' && !Array.isArray(body.constraints)
      ? body.constraints
      : {};
  const now = new Date().toISOString();
  const entry = {
    id: `ss${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    query,
    constraints,
    label: cleanText(body.label, 120),
    created: now,
    last_checked: now,
    seen_keys: [],
  };
  try {
    const [status, payload] = await handleResearchSearch(ctx, { ...constraints, query });
    if (status === 200 && payload && Array.isArray(payload.results)) {
      entry.seen_keys = payload.results
        .map((r) => paperKeyFor(r.doi, r.title, r.authors))
        .filter(Boolean)
        .slice(0, 300);
    }
  } catch (err) {
    console.error(`saved-search-save seed: ${err && err.message}`);
  }
  entries.unshift(entry);
  await writeCustomerField(ctx.customerGid, 'saved_searches', entries);
  return [
    200,
    { ok: true, saved_search: savedSearchPublic(entry), engine: engineForTier(tier) },
  ];
}

async function handleSavedSearchList(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  return [
    200,
    {
      ok: true,
      saved_searches: loadSavedSearches(fields).map(savedSearchPublic),
      engine: engineForTier(tier),
    },
  ];
}

async function handleSavedSearchDelete(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const id = cleanText(body.id, 80);
  if (!id) return [400, { ok: false, error: 'id_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const entries = loadSavedSearches(fields);
  const next = entries.filter((e) => e.id !== id);
  if (next.length === entries.length) {
    return [404, { ok: false, error: 'saved_search_not_found' }];
  }
  await writeCustomerField(ctx.customerGid, 'saved_searches', next);
  return [200, { ok: true, saved_searches: next.map(savedSearchPublic) }];
}

async function savedSearchNewItems(ctx, entry) {
  const [status, payload] = await handleResearchSearch(ctx, {
    ...(entry.constraints || {}),
    query: entry.query,
  });
  if (status !== 200 || !payload || !Array.isArray(payload.results)) return null;
  const seen = new Set(asArray(entry.seen_keys));
  const sinceYear = entry.last_checked
    ? Number(String(entry.last_checked).slice(0, 4)) || 0
    : 0;
  const fresh = [];
  const allKeys = [];
  for (const r of payload.results) {
    const key = paperKeyFor(r.doi, r.title, r.authors);
    if (!key) continue;
    allKeys.push(key);
    if (seen.has(key)) continue;
    if (sinceYear && (Number(r.year) || 0) < sinceYear) continue;
    fresh.push({ key, rec: r });
  }
  return { fresh, allKeys };
}

function savedSearchAlertItem(entry, rec) {
  return {
    saved_search_id: entry.id,
    label: entry.label || '',
    doi: rec.doi || '',
    title: rec.title,
    authors: rec.authors || [],
    journal: rec.journal || '',
    year: rec.year || null,
  };
}

async function handleSavedSearchAlerts(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tierRankOf(tier) < 1) return [403, { ok: false, error: 'tier_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const entries = loadSavedSearches(fields);
  const alerts = [];
  let changed = false;
  for (const entry of entries.slice(0, SAVED_SEARCH_ALERT_RUNS)) {
    const res = await savedSearchNewItems(ctx, entry);
    if (!res) {
      alerts.push({
        saved_search_id: entry.id,
        label: entry.label || '',
        query: entry.query,
        count: 0,
        items: [],
        error: 'search_failed',
      });
      continue;
    }
    alerts.push({
      saved_search_id: entry.id,
      label: entry.label || '',
      query: entry.query,
      count: res.fresh.length,
      items: res.fresh.slice(0, 10).map(({ rec }) => savedSearchAlertItem(entry, rec)),
    });
    entry.seen_keys = [...new Set([...asArray(entry.seen_keys), ...res.allKeys])].slice(-300);
    entry.last_checked = new Date().toISOString();
    changed = true;
  }
  if (changed) await writeCustomerField(ctx.customerGid, 'saved_searches', entries);
  return [200, { ok: true, alerts, engine: engineForTier(tier) }];
}

/* The digest's peek at the same computation: what is new across the     */
/* member's first five saved searches, newest items capped at three.     */
/* A peek never writes: last_checked advances only when the member       */
/* actually calls /saved-search-alerts.                                  */
async function digestSavedSearchAlerts(ctx, fields) {
  const items = [];
  let count = 0;
  for (const entry of loadSavedSearches(fields).slice(0, 5)) {
    const res = await savedSearchNewItems(ctx, entry);
    if (!res) continue;
    count += res.fresh.length;
    for (const { rec } of res.fresh) {
      if (items.length < 3) items.push(savedSearchAlertItem(entry, rec));
    }
  }
  return { count, items };
}

/* -- NOLAN: the citation graph ---------------------------------------- */
/* /paper-graph walks Semantic Scholar's citation graph two hops out     */
/* from one paper, in both directions: an edge A → B reads "A cites B".   */
/* The first hop takes the forty most-cited papers each way; the second   */
/* expands the six most-cited of those. The walk stops at 120 nodes —     */
/* the response says truncated when the cap is what stopped it.           */

async function s2LinkedPapers(paperId, kind) {
  const data = await s2GraphFetch(
    `paper/${encodeURIComponent(paperId)}/${kind}?limit=100&fields=${S2_PAPER_FIELDS}`
  );
  const key = kind === 'citations' ? 'citingPaper' : 'citedPaper';
  return (data.data || [])
    .map((row) => row && row[key])
    .filter((p) => p && p.title);
}

async function handlePaperGraph(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const doi = normaliseDoi(body.doi);
  const title = cleanText(body.title, 300);
  if (!doi && !title) return [400, { ok: false, error: 'doi_or_title_required' }];
  let seed = null;
  try {
    seed = await withSourceTimeout(
      resolveS2Paper(doi, title),
      SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
    );
  } catch (err) {
    seed = null;
  }
  if (!seed) {
    return [
      502,
      {
        ok: false,
        error: 'sources_unavailable',
        sources: { semantic_scholar: 'error: paper not found' },
      },
    ];
  }
  const NODE_CAP = 120;
  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();
  const s2IdByKey = new Map();
  const nodeKey = (rec) =>
    rec.doi ? `doi:${rec.doi.toLowerCase()}` : `title:${normalisedTitle(rec.title)}`;
  const addNode = (rec, depth) => {
    const key = nodeKey(rec);
    const existing = nodes.get(key);
    if (existing) {
      if (depth < existing.depth) existing.depth = depth;
      return key;
    }
    if (nodes.size >= NODE_CAP) return null;
    nodes.set(key, {
      doi: rec.doi || '',
      title: rec.title,
      authors: rec.authors || [],
      year: rec.year || null,
      cited_by: typeof rec.cited_by === 'number' ? rec.cited_by : 0,
      depth,
    });
    return key;
  };
  const addEdge = (from, to) => {
    if (!from || !to || from === to) return;
    const k = `${from}>${to}`;
    if (edgeKeys.has(k)) return;
    edgeKeys.add(k);
    edges.push({ from, to });
  };
  const expand = async (paperId, parentKey, depth) => {
    const [cits, refs] = await Promise.allSettled([
      withSourceTimeout(
        s2LinkedPapers(paperId, 'citations'),
        SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
      ),
      withSourceTimeout(
        s2LinkedPapers(paperId, 'references'),
        SEARCH_SOURCE_TIMEOUT_MS.semantic_scholar
      ),
    ]);
    const out = [];
    const take = (res, isCiting) => {
      if (res.status !== 'fulfilled') return;
      const recs = res.value
        .map((p) => ({ raw: p, rec: s2PaperRecord(p) }))
        .sort((a, b) => (b.rec.cited_by || 0) - (a.rec.cited_by || 0))
        .slice(0, 40);
      for (const { raw, rec } of recs) {
        const key = addNode(rec, depth);
        if (!key) continue;
        if (raw.paperId && !s2IdByKey.has(key)) s2IdByKey.set(key, raw.paperId);
        if (isCiting) addEdge(key, parentKey);
        else addEdge(parentKey, key);
        out.push({ key, cited_by: rec.cited_by || 0 });
      }
    };
    take(cits, true);
    take(refs, false);
    return out;
  };
  const seedKey = addNode(s2PaperRecord(seed), 0);
  s2IdByKey.set(seedKey, seed.paperId);
  const hop1 = await expand(seed.paperId, seedKey, 1);
  const hop2Seeds = [...hop1].sort((a, b) => b.cited_by - a.cited_by).slice(0, 6);
  for (const s of hop2Seeds) {
    if (nodes.size >= NODE_CAP) break;
    const pid = s2IdByKey.get(s.key);
    if (pid) await expand(pid, s.key, 2);
  }
  return [
    200,
    {
      ok: true,
      nodes: [...nodes.values()],
      edges,
      truncated: nodes.size >= NODE_CAP,
      engine: 'NOLAN',
    },
  ];
}

/* -- NOLAN: follows ---------------------------------------------------- */
/* A member follows an author, a journal or a topic (sfh.follows_         */
/* search). New papers matching a follow surface in the member's feed     */
/* paper stream and in the digest's followed_papers section. A topic      */
/* follow matches the search's own results for the topic; an author or    */
/* journal follow runs the same search and keeps the records whose        */
/* authors / journal name the followed value.                             */

const SEARCH_FOLLOW_KINDS = ['author', 'journal', 'topic'];

function loadSearchFollows(fields) {
  return asArray(fields.follows_search).filter(
    (f) =>
      f &&
      SEARCH_FOLLOW_KINDS.includes(f.kind) &&
      typeof f.value === 'string' &&
      f.value
  );
}

async function handleFollowTopic(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const kind = cleanText(body.kind, 20).toLowerCase();
  const value = cleanText(body.value, 160);
  if (!SEARCH_FOLLOW_KINDS.includes(kind)) return [400, { ok: false, error: 'bad_kind' }];
  if (!value) return [400, { ok: false, error: 'value_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const follows = loadSearchFollows(fields);
  if (
    !follows.some((f) => f.kind === kind && f.value.toLowerCase() === value.toLowerCase())
  ) {
    follows.push({ kind, value });
    await writeCustomerField(ctx.customerGid, 'follows_search', follows);
  }
  return [200, { ok: true, follows, engine: 'NOLAN' }];
}

async function handleUnfollowTopic(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const kind = cleanText(body.kind, 20).toLowerCase();
  const value = cleanText(body.value, 160);
  if (!SEARCH_FOLLOW_KINDS.includes(kind)) return [400, { ok: false, error: 'bad_kind' }];
  if (!value) return [400, { ok: false, error: 'value_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const follows = loadSearchFollows(fields).filter(
    (f) => !(f.kind === kind && f.value.toLowerCase() === value.toLowerCase())
  );
  await writeCustomerField(ctx.customerGid, 'follows_search', follows);
  return [200, { ok: true, follows, engine: 'NOLAN' }];
}

async function followSearchResults(follow) {
  const [status, payload] = await handleResearchSearch({}, { query: follow.value });
  if (status !== 200 || !payload || !Array.isArray(payload.results)) return [];
  const needle = follow.value.toLowerCase();
  if (follow.kind === 'author') {
    return payload.results.filter((r) =>
      (r.authors || []).some((a) => String(a).toLowerCase().includes(needle))
    );
  }
  if (follow.kind === 'journal') {
    return payload.results.filter((r) =>
      String(r.journal || '').toLowerCase().includes(needle)
    );
  }
  return payload.results;
}

/* -- NOLAN: the retraction watch --------------------------------------- */
/* The member's saved papers, re-checked against the sources: a paper     */
/* is flagged when Europe PMC types it a Retracted Publication or        */
/* OpenAlex flags the work retracted — the same evidence the search       */
/* merge sinks a paper on. /retraction-watch answers on demand; /today    */
/* carries the same check as retraction_alerts.                           */

async function paperRetractionFlag(paper) {
  const doi = normaliseDoi(paper && paper.doi);
  if (doi) {
    const [epmc, oa] = await Promise.allSettled([
      withSourceTimeout(europePmcByDoi(doi), SEARCH_SOURCE_TIMEOUT_MS.europe_pmc),
      withSourceTimeout(openAlexPaperByDoi(doi), SEARCH_SOURCE_TIMEOUT_MS.openalex),
    ]);
    if (epmc.status === 'fulfilled' && epmc.value) {
      if (europePmcPaperShape(epmc.value).retracted) return true;
    }
    if (oa.status === 'fulfilled' && oa.value && oa.value.is_retracted) return true;
    return false;
  }
  if (paper && paper.title) {
    try {
      const rec = await withSourceTimeout(
        europePmcByTitle(paper.title),
        SEARCH_SOURCE_TIMEOUT_MS.europe_pmc
      );
      return rec ? europePmcPaperShape(rec).retracted : false;
    } catch (err) {
      return false;
    }
  }
  return false;
}

async function retractionAlertsFor(fields, cap) {
  const saved = asArray(fields.saved_papers).filter((p) => p && (p.doi || p.title));
  const flagged = [];
  for (const p of saved.slice(0, cap || 10)) {
    let isRetracted = false;
    try {
      isRetracted = await paperRetractionFlag(p);
    } catch (err) {
      isRetracted = false;
    }
    if (isRetracted) flagged.push({ doi: p.doi || '', title: p.title || '' });
  }
  return flagged;
}

async function handleRetractionWatch(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const flagged = await retractionAlertsFor(fields, 25);
  return [200, { ok: true, flagged, engine: 'NOLAN' }];
}

/* -- NOLAN: the member's own library ----------------------------------- */
/* /library-search searches the papers the member has shelved — saved     */
/* and liked — by title, authors and journal, plus the text of their      */
/* private notes. /paper-note stores one private note per paper, keyed    */
/* by normalised DOI on the member's record (sfh.paper_notes); an empty   */
/* note clears it. Notes are the member's alone: no other response        */
/* carries them.                                                          */

function loadPaperNotes(fields) {
  const notes = fields.paper_notes;
  return notes && typeof notes === 'object' && !Array.isArray(notes) ? notes : {};
}

async function handlePaperNote(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const doi = normaliseDoi(body.doi);
  if (!doi) return [400, { ok: false, error: 'doi_required' }];
  const note = cleanText(body.note, 2000);
  const { fields } = await readCustomer(ctx.customerGid);
  const notes = { ...loadPaperNotes(fields) };
  if (note) notes[doi] = note;
  else delete notes[doi];
  await writeCustomerField(ctx.customerGid, 'paper_notes', notes);
  return [200, { ok: true, doi, note, engine: 'NOLAN' }];
}

async function handleLibrarySearch(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const q = cleanText(body.query, 200).toLowerCase();
  if (!q) return [400, { ok: false, error: 'query_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const notes = loadPaperNotes(fields);
  const byKey = new Map();
  const consider = (paper, shelf) => {
    if (!paper || typeof paper !== 'object') return;
    const key = paperKeyFor(paper.doi, paper.title, paper.authors);
    if (!key) return;
    const note = notes[normaliseDoi(paper.doi)] || '';
    const hay =
      `${paper.title || ''} ${(paper.authors || []).join(' ')} ${paper.journal || ''} ${note}`.toLowerCase();
    if (!hay.includes(q)) return;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.shelves.includes(shelf)) existing.shelves.push(shelf);
      return;
    }
    byKey.set(key, {
      doi: paper.doi || '',
      title: paper.title || '',
      authors: paper.authors || [],
      journal: paper.journal || '',
      year: paper.year || null,
      shelves: [shelf],
      ...(note ? { note } : {}),
    });
  };
  for (const p of asArray(fields.saved_papers)) consider(p, 'saved');
  for (const p of asArray(fields.liked_papers)) consider(p, 'liked');
  return [200, { ok: true, results: [...byKey.values()], engine: 'NOLAN' }];
}

/* -- NOLAN: shared collections ------------------------------------------ */
/* A member's list (the standing sfh lists, keyed by name) can carry a     */
/* lab: /list-share {list_id, lab} stamps the lab name onto the caller's   */
/* own list — an empty lab unshares it. The lab name is the shared key:    */
/* any member who presents the same list name and the same lab string to   */
/* /list-get reads the list, whoever owns it. There is no lab registry     */
/* and no membership table — the string is the whole model, chosen by      */
/* the lab itself. A member always reads their own lists first, lab or     */
/* not.                                                                    */

const CUSTOMER_LISTS_SCAN = `
  query SfhCustomerLists($first: Int!, $after: String) {
    customers(first: $first, after: $after) {
      nodes {
        id
        lists: metafield(namespace: "sfh", key: "lists") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function handleListShare(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const listId = cleanText(body.list_id, 160);
  const lab = cleanText(body.lab, 120);
  if (!listId) return [400, { ok: false, error: 'list_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const lists = asArray(fields.lists).filter((l) => l && typeof l === 'object');
  const list = lists.find((l) => l.name === listId);
  if (!list) return [404, { ok: false, error: 'list_not_found' }];
  if (lab) list.lab = lab;
  else delete list.lab;
  await writeCustomerField(ctx.customerGid, 'lists', lists);
  return [
    200,
    {
      ok: true,
      list: { name: list.name, lab: list.lab || '', items: asArray(list.items) },
      engine: 'NOLAN',
    },
  ];
}

async function handleListGet(ctx, body) {
  const listId = cleanText(body.list_id, 160);
  if (!listId) return [400, { ok: false, error: 'list_required' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const own = asArray(fields.lists).find((l) => l && l.name === listId);
  if (own) {
    return [
      200,
      {
        ok: true,
        list: {
          name: own.name,
          lab: own.lab || '',
          items: asArray(own.items),
          owner_id: String(ctx.customerId),
          own: true,
        },
      },
    ];
  }
  const lab = cleanText(body.lab, 120);
  if (!lab) return [404, { ok: false, error: 'list_not_found' }];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await adminGraphQL(CUSTOMER_LISTS_SCAN, { first: 50, after });
    const conn = data.customers || {};
    for (const node of conn.nodes || []) {
      if (!node.lists || !node.lists.value) continue;
      let theirs;
      try {
        theirs = JSON.parse(node.lists.value);
      } catch (err) {
        continue;
      }
      const match = asArray(theirs).find((l) => l && l.name === listId && l.lab === lab);
      if (match) {
        return [
          200,
          {
            ok: true,
            list: {
              name: match.name,
              lab: match.lab,
              items: asArray(match.items),
              owner_id: String(node.id).replace('gid://shopify/Customer/', ''),
              own: false,
            },
          },
        ];
      }
    }
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return [404, { ok: false, error: 'list_not_found' }];
}

/* -- NOLAN: API access --------------------------------------------------- */
/* /api-key-create mints the member's API key: the raw key is returned     */
/* once, in this response, and never stored — the record keeps only its   */
/* SHA-256 hash (sfh.api_key_hash). Creating a new key replaces the old   */
/* one. The key authenticates /api/research-search (header x-sfh-key)      */
/* without the storefront signature; the dispatcher resolves the key's     */
/* owner by hashing the presented key and matching it across members,     */
/* and the search runs at NOLAN tier.                                      */

function hashApiKey(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

async function handleApiKeyCreate(ctx, body) {
  const tier = await resolveTier(ctx);
  if (tier !== 'pro') return [403, { ok: false, error: 'tier_required' }];
  const raw = `sfh_${crypto.randomBytes(24).toString('hex')}`;
  await writeCustomerField(ctx.customerGid, 'api_key_hash', hashApiKey(raw));
  return [200, { ok: true, api_key: raw, engine: 'NOLAN' }];
}

const CUSTOMER_API_KEY_SCAN = `
  query SfhCustomerApiKeys($first: Int!, $after: String) {
    customers(first: $first, after: $after) {
      nodes {
        id
        apiKeyHash: metafield(namespace: "sfh", key: "api_key_hash") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function findApiKeyOwner(rawKey) {
  const hash = hashApiKey(rawKey);
  let after = null;
  for (let page = 0; page < 40; page++) {
    const data = await adminGraphQL(CUSTOMER_API_KEY_SCAN, { first: 50, after });
    const conn = data.customers || {};
    for (const node of conn.nodes || []) {
      const stored = node.apiKeyHash && node.apiKeyHash.value;
      if (!stored) continue;
      let parsed = stored;
      try {
        parsed = JSON.parse(stored);
      } catch (err) {
        parsed = stored;
      }
      if (parsed === hash) return node.id;
    }
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return null;
}

/* --- Protocol search ---------------------------------------------------- */

const PROTOCOLS_QUERY = `
  query SfhProtocols($first: Int!) {
    products(first: $first) {
      nodes {
        title
        handle
        description
        createdAt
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
      created_at: (p.createdAt || '').slice(0, 10),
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

/* --- Search demand log -------------------------------------------------- */
/*                                                                        */
/*   /search-log — the demand side of the platform, folded into daily     */
/*   aggregates. The theme posts every search on the three search         */
/*   surfaces (the Research Database, Check A Claim and the protocol      */
/*   search) with the surface, the query as typed and how many            */
/*   results came back. The service normalises the query (lowercase,      */
/*   trimmed, whitespace collapsed) and folds it into one                 */
/*   sfh_search_term entry per (term, surface, day): the entry's          */
/*   searches count rises by one, and its zero_results count rises        */
/*   too when the search came back empty. A cluster of zero-result        */
/*   searches is a building order — the topics visitors asked for         */
/*   that have no protocol behind them yet.                               */
/*                                                                        */
/*   The log is anonymous by construction. The route is public like       */
/*   the searches themselves (signed proxy, rate limit), and the          */
/*   handler never reads an identity: no member id, no customer           */
/*   data, no caller address is stored, even when the proxy               */
/*   supplies one. An aggregate entry names a term, a surface and a       */
/*   day — nothing that can be traced back to a searcher.                 */
/*                                                                        */
/*   /search-stats — the read side, member-only: the top terms and        */
/*   the top zero-result terms of a trailing window (30 days unless       */
/*   the body names 1–365), aggregated across the window's daily          */
/*   entries, sorted by count, capped at 50 each. In top_zero the         */
/*   "searches" figure is the zero-result count — the shape mirrors       */
/*   top_searches so a report renders both lists the same way.            */
/* ------------------------------------------------------------------------ */

const SEARCH_TERMS_QUERY = `
  query SfhSearchTerms($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        term: field(key: "term") { value }
        surface: field(key: "surface") { value }
        day: field(key: "day") { value }
        searches: field(key: "searches") { value }
        zeroResults: field(key: "zero_results") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const SEARCH_LOG_SURFACES = ['papers', 'claim', 'protocols'];

function normaliseSearchTerm(v) {
  return cleanText(v, 300).toLowerCase().replace(/\s+/g, ' ').trim();
}

function daysAgoInShopTz(days) {
  const d = new Date(`${todayInShopTz()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return d.toISOString().slice(0, 10);
}

async function handleSearchLog(ctx, body) {
  const surface = cleanText(body.surface, 20);
  if (!SEARCH_LOG_SURFACES.includes(surface)) {
    return [400, { ok: false, error: 'bad_surface' }];
  }
  const term = normaliseSearchTerm(body.query);
  if (!term) return [400, { ok: false, error: 'query_required' }];
  if (!Number.isInteger(body.result_count) || body.result_count < 0) {
    return [400, { ok: false, error: 'bad_result_count' }];
  }
  const day = todayInShopTz();
  const zero = body.result_count === 0 ? 1 : 0;
  const nodes = await listAllMetaobjects(SEARCH_TERMS_QUERY, 'sfh_search_term');
  const existing = nodes.find(
    (n) =>
      fieldValue(n, 'term') === term &&
      fieldValue(n, 'surface') === surface &&
      fieldValue(n, 'day') === day
  );
  if (existing) {
    const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
      id: existing.id,
      metaobject: {
        fields: [
          { key: 'searches', value: String((Number(fieldValue(existing, 'searches')) || 0) + 1) },
          {
            key: 'zero_results',
            value: String((Number(fieldValue(existing, 'zeroResults')) || 0) + zero),
          },
        ],
      },
    });
    assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_search_term');
    return [200, { ok: true }];
  }
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_search_term',
      fields: [
        { key: 'term', value: term },
        { key: 'surface', value: surface },
        { key: 'day', value: day },
        { key: 'searches', value: '1' },
        { key: 'zero_results', value: String(zero) },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_search_term');
  return [200, { ok: true }];
}

async function handleSearchStats(ctx, body) {
  const days =
    Number.isInteger(body.days) && body.days >= 1 && body.days <= 365 ? body.days : 30;
  const cutoff = daysAgoInShopTz(days);
  const nodes = await listAllMetaobjects(SEARCH_TERMS_QUERY, 'sfh_search_term');
  const totals = new Map();
  const zeros = new Map();
  for (const n of nodes) {
    const day = fieldValue(n, 'day');
    if (!day || day < cutoff) continue;
    const term = fieldValue(n, 'term');
    const surface = fieldValue(n, 'surface');
    if (!term || !surface) continue;
    const key = `${surface}\n${term}`;
    totals.set(key, (totals.get(key) || 0) + (Number(fieldValue(n, 'searches')) || 0));
    const z = Number(fieldValue(n, 'zeroResults')) || 0;
    if (z > 0) zeros.set(key, (zeros.get(key) || 0) + z);
  }
  const shape = (map) =>
    [...map.entries()]
      .map(([key, searches]) => {
        const [surface, term] = key.split('\n');
        return { term, surface, searches };
      })
      .sort((a, b) => b.searches - a.searches || a.term.localeCompare(b.term))
      .slice(0, 50);
  return [200, { ok: true, days, top_searches: shape(totals), top_zero: shape(zeros) }];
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

/* --- Member-created protocols ------------------------------------------ */
/*                                                                        */
/*   /protocol-submit — a paid-tier member offers a protocol of their     */
/*   own: a researched one built on a paper, or an anecdotal one from     */
/*   their own running. The service only stores and reports: approval     */
/*   happens outside the service (the owner approves in chat and the      */
/*   product is built by hand, with a creator byline — and an             */
/*   'Anecdotal' mark in place of a Study Conditions rung for the         */
/*   anecdotal kind). Entries live in sfh_protocol_submission             */
/*   (storefront NONE: admin-read only, surfaced to the owner in the      */
/*   daily email like claims and support requests).                       */
/*                                                                        */
/*   The machine gate, in order:                                          */
/*     TIER        — the caller's sfh.tier customer metafield must be     */
/*                   'ultra' or 'pro'. The subscription wiring sets it;   */
/*                   until then nobody carries it, which is correct       */
/*                   before launch — every call is refused.               */
/*     RATE        — at most 2 entries with status 'pending' per          */
/*                   creator; a third waits for a decision on the         */
/*                   earlier ones.                                        */
/*     COMPLETENESS — title, category (one of the six), science,          */
/*                   protocol, dose, timing, frequency, duration and      */
/*                   discontinue are all required; the refusal names      */
/*                   the first missing field.                             */
/*     DOSE FORM   — the dose must follow the platform rule: a number     */
/*                   and a measurement ('20 minutes'), an en-dash         */
/*                   range ('20–40 minutes'), a per form ('5 mg/kg'),     */
/*                   or the ceiling form ('up to 30 minutes').            */
/*     KIND        — 'research' requires a citation and a DOI;            */
/*                   'anecdotal' takes neither requirement and any        */
/*                   citation or DOI sent with it is ignored (not         */
/*                   stored).                                             */
/*     DUPLICATES  — the normalised title must not match a catalogue      */
/*                   product or another pending submission, and the       */
/*                   DOI must not match a product's citation DOI or       */
/*                   another pending submission's DOI.                    */
/*     DOI CHECK   — (research only) the DOI is resolved through the      */
/*                   source stack (OpenAlex, then Semantic Scholar)       */
/*                   and the returned paper title must substantially      */
/*                   match the paper title inside the submitted           */
/*                   citation. Unresolved or mismatched is refused.       */
/*     LINKS       — no external links anywhere in the submitted text;    */
/*                   the DOI itself (bare, or as a doi.org link inside    */
/*                   the citation) is the one exception.                  */
/*                                                                        */
/*   /protocol-submissions-mine — the caller's own submissions with       */
/*   their status and, on a rejection, its one-line reason.               */

const PROTOCOL_SUBMISSIONS_QUERY = `
  query SfhProtocolSubmissions($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        creatorId: field(key: "creator_id") { value }
        creatorName: field(key: "creator_name") { value }
        title: field(key: "title") { value }
        category: field(key: "category") { value }
        kind: field(key: "kind") { value }
        doi: field(key: "doi") { value }
        status: field(key: "status") { value }
        reason: field(key: "reason") { value }
        date: field(key: "date") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function loadProtocolSubmissions() {
  const nodes = await listAllMetaobjects(
    PROTOCOL_SUBMISSIONS_QUERY,
    'sfh_protocol_submission'
  );
  return nodes.map((n) => ({
    id: n.id,
    creatorId: fieldValue(n, 'creatorId'),
    creatorName: fieldValue(n, 'creatorName'),
    title: fieldValue(n, 'title'),
    category: fieldValue(n, 'category'),
    kind: fieldValue(n, 'kind'),
    doi: fieldValue(n, 'doi'),
    status: fieldValue(n, 'status'),
    reason: fieldValue(n, 'reason'),
    date: fieldValue(n, 'date'),
  }));
}

// The caller's subscription tier, from the sfh.tier customer
// metafield the subscription wiring sets. readCustomer parses
// json values; a tier stored as a plain string metafield does not
// parse, so the raw node value is read as well — either storage
// answers the same question.
function memberTier(customer, fields) {
  if (typeof fields.tier === 'string' && fields.tier) {
    return fields.tier.trim().toLowerCase();
  }
  const nodes =
    customer && customer.metafields && Array.isArray(customer.metafields.nodes)
      ? customer.metafields.nodes
      : [];
  for (const node of nodes) {
    if (node.key !== 'tier') continue;
    return String(node.value || '')
      .trim()
      .replace(/^"|"$/g, '')
      .toLowerCase();
  }
  return '';
}

// The platform dose rule as a form: a number and a measurement,
// nothing else — an en-dash range, a slash per form, or the
// four-word ceiling. The measurement is letters with at most one
// slash pair (mg/kg, ml/day).
const DOSE_MEASUREMENT = '[a-zµμ]+(?:\\/[a-zµμ]+)?';
const DOSE_FORM_RE = new RegExp(
  '^(?:' +
    '\\d+(?:\\.\\d+)? ' +
    DOSE_MEASUREMENT +
    '|\\d+(?:\\.\\d+)?–\\d+(?:\\.\\d+)? ' +
    DOSE_MEASUREMENT +
    '|up to \\d+(?:\\.\\d+)? ' +
    DOSE_MEASUREMENT +
    ')$',
  'i'
);

function doseFormOk(dose) {
  return DOSE_FORM_RE.test(String(dose || '').trim());
}

// External links in submitted text: any http(s) URL or bare www.
// host. The submitted DOI is removed from the text first (bare and
// in its doi.org link form), since the DOI is the one link a
// submission is allowed to carry.
function submissionHasLink(texts, doi) {
  const bare = String(doi || '');
  for (const raw of texts) {
    let text = String(raw || '');
    if (bare) {
      // The DOI in its full link forms first (scheme included, so
      // no 'https://' remnant survives), then the bare DOI.
      text = text.split(`https://doi.org/${bare}`).join(' ');
      text = text.split(`http://doi.org/${bare}`).join(' ');
      text = text.split(`doi.org/${bare}`).join(' ');
      text = text.split(bare).join(' ');
    }
    if (/https?:\/\//i.test(text) || /(^|\s)www\./i.test(text)) return true;
  }
  return false;
}

// Whether a citation carries a paper title: the title's words of
// three or more letters must mostly appear in the citation. A
// citation is authors, journal and year around the title, so the
// title's significant words are the test — at least 70% of them
// present in the citation's own words counts as a match.
function citationMatchesTitle(citation, paperTitle) {
  const titleWords = String(paperTitle || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  if (titleWords.length === 0) return false;
  const citationWords = new Set(
    String(citation || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  );
  let present = 0;
  for (const w of titleWords) if (citationWords.has(w)) present += 1;
  return present / titleWords.length >= 0.7;
}

// Resolve a DOI to its paper's title through the source stack:
// OpenAlex by DOI first (the file's standing DOI lookup), then
// Semantic Scholar's graph. Null when neither source carries it.
async function resolveDoiTitle(doi) {
  try {
    const work = await openAlexPaperByDoi(doi);
    if (work && work.title) {
      return String(work.title).replace(/\s+/g, ' ').trim();
    }
  } catch {
    /* fall through to the next source */
  }
  try {
    const paper = await s2GraphFetch(
      `paper/DOI:${encodeURIComponent(doi)}?fields=title`
    );
    if (paper && paper.title) {
      return String(paper.title).replace(/\s+/g, ' ').trim();
    }
  } catch {
    /* unresolved */
  }
  return null;
}

async function handleProtocolSubmit(ctx, body) {
  const { customer, fields } = await readCustomer(ctx.customerGid);
  // TIER
  const tier = memberTier(customer, fields);
  if (tier !== 'ultra' && tier !== 'pro') {
    return [403, { ok: false, error: 'tier_required' }];
  }
  const allSubmissions = await loadProtocolSubmissions();
  const mine = allSubmissions.filter(
    (s) => s.creatorId === String(ctx.customerId)
  );
  // RATE
  if (mine.filter((s) => s.status === 'pending').length >= 2) {
    return [429, { ok: false, error: 'too_many_pending' }];
  }
  // COMPLETENESS
  const title = cleanTitle(body.title);
  const category = cleanText(body.category, 40);
  const science = cleanText(body.science, 1200);
  const protocol = cleanText(body.protocol, 300);
  const dose = cleanText(body.dose, 100);
  const timing = cleanText(body.timing, 200);
  const frequency = cleanText(body.frequency, 200);
  const duration = cleanText(body.duration, 200);
  const discontinue = cleanText(body.discontinue, 500);
  const required = [
    ['title', title],
    ['category', category],
    ['science', science],
    ['protocol', protocol],
    ['dose', dose],
    ['timing', timing],
    ['frequency', frequency],
    ['duration', duration],
    ['discontinue', discontinue],
  ];
  for (const [name, value] of required) {
    if (!value) return [400, { ok: false, error: 'missing_field', field: name }];
  }
  if (!SUGGESTION_CATEGORIES.includes(category)) {
    return [400, { ok: false, error: 'bad_category' }];
  }
  // DOSE FORM
  if (!doseFormOk(dose)) return [400, { ok: false, error: 'bad_dose' }];
  // KIND
  const kind = cleanText(body.kind, 20).toLowerCase();
  if (kind !== 'research' && kind !== 'anecdotal') {
    return [400, { ok: false, error: 'bad_kind' }];
  }
  let citation = '';
  let doi = '';
  let abstract = '';
  if (kind === 'research') {
    citation = cleanText(body.citation, 1200);
    if (!citation) {
      return [400, { ok: false, error: 'missing_field', field: 'citation' }];
    }
    doi = normaliseDoi(body.doi);
    if (!doi) return [400, { ok: false, error: 'missing_field', field: 'doi' }];
    abstract = cleanText(body.abstract, 4000);
  }
  // DUPLICATES
  const wantedTitle = normalisedTitle(title);
  const { products } = await loadProtocolCatalogue();
  if (
    wantedTitle &&
    products.some((p) => normalisedTitle(p.title) === wantedTitle)
  ) {
    return [409, { ok: false, error: 'duplicate' }];
  }
  const pending = allSubmissions.filter((s) => s.status === 'pending');
  if (
    wantedTitle &&
    pending.some((s) => normalisedTitle(s.title) === wantedTitle)
  ) {
    return [409, { ok: false, error: 'duplicate' }];
  }
  if (doi) {
    const doiMap = await loadProtocolDoiMap();
    if (doiMap.has(doi)) return [409, { ok: false, error: 'duplicate' }];
    if (pending.some((s) => s.doi && normaliseDoi(s.doi) === doi)) {
      return [409, { ok: false, error: 'duplicate' }];
    }
  }
  // DOI CHECK
  if (kind === 'research') {
    const paperTitle = await resolveDoiTitle(doi);
    if (!paperTitle || !citationMatchesTitle(citation, paperTitle)) {
      return [400, { ok: false, error: 'bad_doi' }];
    }
  }
  // LINKS
  if (
    submissionHasLink(
      [title, science, protocol, dose, timing, frequency, duration, discontinue, citation, abstract],
      doi
    )
  ) {
    return [400, { ok: false, error: 'links_not_allowed' }];
  }
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: {
      type: 'sfh_protocol_submission',
      fields: [
        { key: 'creator_id', value: String(ctx.customerId) },
        { key: 'creator_name', value: memberPublicName(customer, fields) },
        { key: 'title', value: title },
        { key: 'category', value: category },
        { key: 'kind', value: kind },
        { key: 'science', value: science },
        { key: 'protocol', value: protocol },
        { key: 'dose', value: dose },
        { key: 'timing', value: timing },
        { key: 'frequency', value: frequency },
        { key: 'duration', value: duration },
        { key: 'discontinue', value: discontinue },
        { key: 'citation', value: citation },
        { key: 'doi', value: doi },
        { key: 'abstract', value: abstract },
        { key: 'status', value: 'pending' },
        { key: 'reason', value: '' },
        { key: 'date', value: todayInShopTz() },
      ],
    },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_protocol_submission');
  return [
    200,
    { ok: true, submission_id: created.metaobjectCreate.metaobject.id, status: 'pending' },
  ];
}

async function handleProtocolSubmissionsMine(ctx, body) {
  const mine = (await loadProtocolSubmissions())
    .filter((s) => s.creatorId === String(ctx.customerId))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return [
    200,
    {
      ok: true,
      submissions: mine.map((s) => ({
        submission_id: cleanMetaobjectId(s.id),
        title: s.title,
        category: s.category,
        kind: s.kind,
        status: s.status,
        reason: s.reason || '',
        date: s.date,
      })),
    },
  ];
}

/* --- The retention feed, similar runners and the member's record ------ */
/*                                                                        */
/*   /feed — the blended stream a signed-in member comes back for.        */
/*   Five kinds of item, all derived from data the platform already       */
/*   holds (nothing new is stored):                                       */
/*     review   — a review by a runner the member follows (their          */
/*                sfh.following metafield names who).                     */
/*     list     — a followed runner's public list: the sfh_list           */
/*                mirror is dated at publish and at every re-publish,     */
/*                so one item per list, on its mirror's date. Draft       */
/*                (unpublished) mirrors never appear.                     */
/*     study    — events on studies the member follows. There is no       */
/*                study-follow store, so a study counts as followed       */
/*                when its researcher is a followed runner OR when        */
/*                the study is linked to a suggestion the member          */
/*                upvoted (their sfh.suggestion_votes). Events are         */
/*                the study's own updates-log lines — every "U |           */
/*                date | text" line is one event, which is where           */
/*                updates, status changes and completions are all         */
/*                recorded.                                               */
/*     protocol — recently created protocols in the categories the        */
/*                member has engaged with: the categories of the          */
/*                protocols they reviewed, liked, saved to To run or      */
/*                put in a list. A member who has engaged with            */
/*                nothing gets the newest protocols overall.              */
/*     paper    — papers the member has not seen, from the research       */
/*                search over the topics their paper history weighs       */
/*                heaviest (see the Papers section); at most five,        */
/*                and none at all when the history is empty.              */
/*   Ranking is a weighted recency: each item scores its date plus a      */
/*   kind bonus — study +72h, review +48h, paper +36h, list +24h,         */
/*   protocol +0 — so at equal age a study event or a followed            */
/*   runner's review outranks a category protocol, and a social item      */
/*   stays ahead of a protocol item up to its bonus newer. Ties fall      */
/*   to the newer date, then to the kind order above. Identical           */
/*   events are deduped, and the stream is capped at 40 items. A           */
/*   member's feed is cached in memory for five minutes, in the           */
/*   search cache's idiom; the cache holds responses only, never          */
/*   member data at rest beyond the TTL.                                  */
/*                                                                        */
/*   /similar-runners — members the caller does not follow (and not       */
/*   the caller), ranked by agreement on protocols both reviewed:         */
/*   both counts the protocols where both members hold a latest           */
/*   review, agreed counts the ones where the Worked / Did not work       */
/*   answers match. A candidate needs both >= 2 to appear.                */
/*                                                                        */
/*   /digest — one member's weekly digest content over a seven-day       */
/*   window, composed below from the same stores; see its own block.      */
/*                                                                        */
/*   /record — the member's own activity, newest first, from the          */
/*   stores that carry dates: their reviews (sfh_review date), their      */
/*   public lists (the mirror's date), their suggestions (sfh_          */
/*   suggestion date) and their study posts. A study entry carries        */
/*   no creation date — "started" is the only date on it — so a           */
/*   study is recorded on its started date, and one with no started       */
/*   date cannot be placed and is left out. Two kinds are dropped         */
/*   for the same reason: To run saves (their entries carry no date)      */
/*   and private lists (only the public mirror is dated). The paper       */
/*   kinds ride along (2026-12-17): paper_save and paper_like from        */
/*   the dated shelf records, paper_comment from the lines of the         */
/*   sfh_paper logs carrying the member's public name.                    */
/* ------------------------------------------------------------------------ */

const FEED_REVIEWS_QUERY = `
  query SfhFeedReviews($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        memberId: field(key: "member_id") { value }
        memberName: field(key: "member_name") { value }
        protocolHandle: field(key: "protocol_handle") { value }
        protocolTitle: field(key: "protocol_title") { value }
        worked: field(key: "worked") { value }
        text: field(key: "text") { value }
        date: field(key: "date") { value }
        ageBand: field(key: "age_band") { value }
        sex: field(key: "sex") { value }
        daysRun: field(key: "days_run") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const FEED_LISTS_QUERY = `
  query SfhFeedLists($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        handle
        ownerId: field(key: "owner_id") { value }
        ownerName: field(key: "owner_name") { value }
        name: field(key: "name") { value }
        date: field(key: "date") { value }
        pub: capabilities { publishable { status } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const FEED_STUDIES_QUERY = `
  query SfhFeedStudies($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        question: field(key: "question") { value }
        researcherName: field(key: "researcher_name") { value }
        researcherId: field(key: "researcher_id") { value }
        linkedSuggestion: field(key: "linked_suggestion") { value }
        status: field(key: "status") { value }
        paperUrl: field(key: "paper_url") { value }
        updates: field(key: "updates") { value }
        started: field(key: "started") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const FEED_SUGGESTIONS_QUERY = `
  query SfhFeedSuggestions($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        memberId: field(key: "member_id") { value }
        title: field(key: "title") { value }
        date: field(key: "date") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// One paged sweep of a metaobject type, in the idiom the other
// wholesale readers use.
async function listAllMetaobjects(query, type) {
  const nodes = [];
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(query, { type, first: 100, after });
    nodes.push(...(data.metaobjects.nodes || []));
    hasNext = data.metaobjects.pageInfo.hasNextPage;
    after = data.metaobjects.pageInfo.endCursor;
  }
  return nodes;
}

const fieldValue = (node, key) => (node[key] && node[key].value) || '';

// Every review on the platform, in the feed's shape. Reviews carry
// their author's name, so no customer read is needed to byline one.
// A review also carries the demographics and days run its author
// gave with the vote (the /review riders), returned as stored —
// age_band and sex as their strings ('' when not given), days_run
// as a number (null when not given) — for the display cuts the
// theme makes later; nothing here interprets them.
async function loadAllReviews() {
  const nodes = await listAllMetaobjects(FEED_REVIEWS_QUERY, 'sfh_review');
  return nodes
    .map((n) => {
      const daysRunRaw = fieldValue(n, 'daysRun');
      return {
        id: n.id,
        memberId: fieldValue(n, 'memberId'),
        memberName: fieldValue(n, 'memberName'),
        protocolHandle: fieldValue(n, 'protocolHandle'),
        protocolTitle: fieldValue(n, 'protocolTitle'),
        worked: fieldValue(n, 'worked') === 'true',
        text: fieldValue(n, 'text'),
        date: fieldValue(n, 'date'),
        ageBand: fieldValue(n, 'ageBand'),
        sex: fieldValue(n, 'sex'),
        daysRun: daysRunRaw === '' ? null : Number(daysRunRaw),
      };
    })
    .filter((r) => r.memberId && r.protocolHandle);
}

// A public list mirror counts only while it is published: an
// unpublished list's page is gone and its mirror is a draft.
function listIsPublic(node) {
  return Boolean(
    node.pub && node.pub.publishable && node.pub.publishable.status === 'ACTIVE'
  );
}

// A protocol's one display category: its category metafield when it
// carries one, else the category half of its "Letter — Category" tag.
function protocolCategory(p) {
  const fields = p.fields || {};
  if (fields.category) return String(fields.category).trim();
  for (const raw of p.tags || []) {
    const tag = String(raw).trim();
    if (tag.includes(' — ')) return tag.split(' — ').pop().trim();
  }
  return '';
}

/* --- Feed response cache (per member, five minutes) ------------------ */

const FEED_CACHE_TTL_MS = 5 * 60 * 1000;
const FEED_CACHE_MAX = 200;
const feedCache = new Map();

function feedCacheGet(memberId) {
  const hit = feedCache.get(memberId);
  if (!hit) return null;
  if (Date.now() - hit.at > FEED_CACHE_TTL_MS) {
    feedCache.delete(memberId);
    return null;
  }
  return JSON.parse(JSON.stringify(hit.payload));
}

function feedCacheSet(memberId, payload) {
  if (!feedCache.has(memberId) && feedCache.size >= FEED_CACHE_MAX) {
    feedCache.delete(feedCache.keys().next().value);
  }
  feedCache.set(memberId, { at: Date.now(), payload: JSON.parse(JSON.stringify(payload)) });
}

const FEED_KIND_BONUS_MS = {
  study: 72 * 60 * 60 * 1000,
  review: 48 * 60 * 60 * 1000,
  paper: 36 * 60 * 60 * 1000,
  list: 24 * 60 * 60 * 1000,
  protocol: 0,
};
const FEED_KIND_ORDER = { study: 0, review: 1, paper: 2, list: 3, protocol: 4 };

async function handleFeed(ctx, body) {
  const myId = String(ctx.customerId);
  const cached = feedCacheGet(myId);
  if (cached) return [200, cached];

  const { fields } = await readCustomer(ctx.customerGid);
  const following = new Set(asArray(fields.following).map(String));
  const upvoted = new Set(asArray(fields.suggestion_votes).map(String));
  const reviews = await loadAllReviews();

  const items = [];
  const seenKeys = new Set();
  const push = (item, key) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    items.push(item);
  };

  // Reviews by followed runners (never the member's own).
  for (const r of reviews) {
    if (r.memberId === myId || !following.has(r.memberId)) continue;
    if (!cleanDateField(r.date)) continue;
    const reviewItem = {
      kind: 'review',
      date: r.date,
      actor_id: r.memberId,
      actor_name: r.memberName || 'Member',
      protocol_handle: r.protocolHandle,
      protocol_title: r.protocolTitle || r.protocolHandle,
      worked: r.worked,
      text: r.text,
    };
    // The review's own riders, when its author gave them.
    if (r.ageBand) reviewItem.age_band = r.ageBand;
    if (r.sex) reviewItem.sex = r.sex;
    if (r.daysRun !== null && r.daysRun !== undefined) {
      reviewItem.days_run = r.daysRun;
    }
    push(reviewItem, `review:${r.id}`);
  }

  // Public lists by followed runners, one item per list.
  const lists = await listAllMetaobjects(FEED_LISTS_QUERY, 'sfh_list');
  for (const n of lists) {
    const ownerId = fieldValue(n, 'ownerId');
    if (!ownerId || ownerId === myId || !following.has(ownerId)) continue;
    if (!listIsPublic(n)) continue;
    const date = fieldValue(n, 'date');
    if (!cleanDateField(date)) continue;
    push(
      {
        kind: 'list',
        date,
        actor_id: ownerId,
        actor_name: fieldValue(n, 'ownerName') || 'Member',
        list_title: fieldValue(n, 'name'),
        list_handle: n.handle,
      },
      `list:${n.handle}`
    );
  }

  // Events from followed studies' updates logs.
  const studies = await listAllMetaobjects(FEED_STUDIES_QUERY, 'sfh_study');
  for (const n of studies) {
    const researcherId = fieldValue(n, 'researcherId');
    const linked = fieldValue(n, 'linkedSuggestion');
    const followed =
      (researcherId && following.has(researcherId)) || (linked && upvoted.has(linked));
    if (!followed) continue;
    const studyId = cleanMetaobjectId(n.id);
    for (const line of fieldValue(n, 'updates').split('\n')) {
      const m = line.match(/^U \| (\d{4}-\d{2}-\d{2}) \| (.*)$/);
      if (!m || !cleanDateField(m[1])) continue;
      const event = m[2].trim();
      if (!event) continue;
      push(
        {
          kind: 'study',
          date: m[1],
          study_id: studyId,
          study_question: fieldValue(n, 'question'),
          researcher_name: fieldValue(n, 'researcherName') || 'Member',
          event,
        },
        `study:${studyId}:${m[1]}:${event}`
      );
    }
  }

  // Recent protocols in the categories the member has engaged with.
  const { products } = await loadProtocolCatalogue();
  const byHandle = new Map(products.map((p) => [p.handle, p]));
  const engagedHandles = new Set();
  for (const r of reviews) if (r.memberId === myId) engagedHandles.add(r.protocolHandle);
  for (const h of asArray(fields.likes)) {
    if (typeof h === 'string') engagedHandles.add(h);
  }
  for (const e of asArray(fields.to_run)) if (e && e.p) engagedHandles.add(e.p);
  for (const l of asArray(fields.lists)) {
    for (const it of asArray(l && l.items)) if (it && it.p) engagedHandles.add(it.p);
  }
  const engagedCats = new Set();
  for (const h of engagedHandles) {
    const p = byHandle.get(h);
    if (!p) continue;
    const c = protocolCategory(p);
    if (c) engagedCats.add(c.toLowerCase());
  }
  const byNewest = [...products].sort((a, b) =>
    String(b.created_at || '').localeCompare(String(a.created_at || ''))
  );
  const pool =
    engagedCats.size > 0
      ? byNewest.filter((p) => engagedCats.has(protocolCategory(p).toLowerCase()))
      : byNewest;
  for (const p of pool.slice(0, 20)) {
    if (!cleanDateField(p.created_at)) continue;
    push(
      {
        kind: 'protocol',
        date: p.created_at,
        protocol_handle: p.handle,
        protocol_title: p.title,
        category: protocolCategory(p),
      },
      `protocol:${p.handle}`
    );
  }

  // Papers for the member's reading: the research search run over
  // the topics their paper history weighs heaviest (the top three
  // topic terms by weighted frequency across the history), newest
  // first, capped at five, blended below at the paper bonus. A
  // paper already in the history never re-appears — the stream
  // offers what the member has not seen, so an empty history
  // means no paper items at all, never generic filler. A paper's
  // only date is its year, so the item is dated the first of
  // January of that year and carries the year itself beside it.
  const historyEntries = asArray(fields.paper_history).filter((e) => e && e.key);
  if (historyEntries.length > 0) {
    const topicScores = new Map();
    for (const e of historyEntries) {
      for (const t of asArray(e.topics)) {
        const term = String(t || '').trim().toLowerCase();
        if (term) topicScores.set(term, (topicScores.get(term) || 0) + (Number(e.weight) || 1));
      }
    }
    const topTopics = [...topicScores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([t]) => t);
    const seenPapers = new Set(historyEntries.map((e) => e.key));
    const found = [];
    const foundKeys = new Set();
    for (const topic of topTopics) {
      const [status, payload] = await handleResearchSearch({}, { query: topic });
      if (status !== 200 || !payload || !Array.isArray(payload.results)) continue;
      for (const rec of payload.results) {
        const key = paperKeyFor(rec.doi, rec.title, rec.authors);
        if (!key || seenPapers.has(key) || foundKeys.has(key)) continue;
        if (!Number.isInteger(rec.year)) continue;
        foundKeys.add(key);
        found.push({ key, rec });
      }
    }
    found.sort(
      (a, b) => b.rec.year - a.rec.year || (b.rec.cited_by || 0) - (a.rec.cited_by || 0)
    );
    for (const { key, rec } of found.slice(0, 5)) {
      push(
        {
          kind: 'paper',
          date: `${rec.year}-01-01`,
          doi: rec.doi || '',
          title: rec.title,
          authors: rec.authors || [],
          journal: rec.journal || '',
          year: rec.year,
        },
        `paper:${key}`
      );
    }
  }

  // NOLAN follows (tiered search, 2026-12-18): new papers matching
  // the authors, journals and topics the member follows join the
  // same paper stream, each marked with the follow that brought
  // it. A paper the member has already read (in their history) or
  // already met in this stream never arrives twice — the push
  // dedupe and the history key set govern, whichever road found
  // the paper first.
  const searchFollows = loadSearchFollows(fields);
  if (searchFollows.length > 0 && (await resolveTier(ctx)) === 'pro') {
    const historyKeys = new Set(historyEntries.map((e) => e.key));
    const followedFound = [];
    for (const follow of searchFollows.slice(0, 3)) {
      const records = await followSearchResults(follow);
      for (const rec of records) {
        const key = paperKeyFor(rec.doi, rec.title, rec.authors);
        if (!key || historyKeys.has(key) || !Number.isInteger(rec.year)) continue;
        followedFound.push({ key, rec, follow });
      }
    }
    followedFound.sort(
      (a, b) => b.rec.year - a.rec.year || (b.rec.cited_by || 0) - (a.rec.cited_by || 0)
    );
    let added = 0;
    for (const { key, rec, follow } of followedFound) {
      if (added >= 5) break;
      const beforeCount = items.length;
      push(
        {
          kind: 'paper',
          date: `${rec.year}-01-01`,
          doi: rec.doi || '',
          title: rec.title,
          authors: rec.authors || [],
          journal: rec.journal || '',
          year: rec.year,
          follow_match: { kind: follow.kind, value: follow.value },
        },
        `paper:${key}`
      );
      if (items.length > beforeCount) added += 1;
    }
  }

  for (const it of items) {
    it._score = (Date.parse(it.date) || 0) + FEED_KIND_BONUS_MS[it.kind];
  }
  items.sort(
    (a, b) =>
      b._score - a._score ||
      (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) ||
      FEED_KIND_ORDER[a.kind] - FEED_KIND_ORDER[b.kind]
  );
  const payload = {
    ok: true,
    items: items.slice(0, 40).map(({ _score, ...rest }) => rest),
  };
  feedCacheSet(myId, payload);
  return [200, payload];
}

async function handleSimilarRunners(ctx, body) {
  const myId = String(ctx.customerId);
  const { fields } = await readCustomer(ctx.customerGid);
  const following = new Set(asArray(fields.following).map(String));
  const reviews = await loadAllReviews();

  // Each member's latest answer per protocol, and a byline from any
  // of their reviews.
  const byMember = new Map();
  for (const r of reviews) {
    if (!byMember.has(r.memberId)) {
      byMember.set(r.memberId, { name: '', answers: new Map() });
    }
    const entry = byMember.get(r.memberId);
    const prev = entry.answers.get(r.protocolHandle);
    if (!prev || r.date >= prev.date) {
      entry.answers.set(r.protocolHandle, { worked: r.worked, date: r.date });
    }
    if (r.memberName) entry.name = r.memberName;
  }
  const mine = byMember.get(myId);
  if (!mine) return [200, { ok: true, runners: [] }];

  const runners = [];
  for (const [memberId, entry] of byMember) {
    if (memberId === myId || following.has(memberId)) continue;
    let both = 0;
    let agreed = 0;
    for (const [handle, ans] of entry.answers) {
      const myAns = mine.answers.get(handle);
      if (!myAns) continue;
      both += 1;
      if (myAns.worked === ans.worked) agreed += 1;
    }
    if (both >= 2) {
      runners.push({ member_id: memberId, name: entry.name || 'Member', agreed, both });
    }
  }
  runners.sort(
    (a, b) => b.agreed - a.agreed || b.both - a.both || a.name.localeCompare(b.name)
  );
  return [200, { ok: true, runners: runners.slice(0, 10) }];
}

async function handleRecord(ctx, body) {
  const myId = String(ctx.customerId);
  const entries = [];

  const reviews = await loadAllReviews();
  for (const r of reviews) {
    if (r.memberId !== myId || !cleanDateField(r.date)) continue;
    entries.push({
      date: r.date,
      kind: 'review',
      label: r.protocolTitle || r.protocolHandle,
      protocol_handle: r.protocolHandle,
    });
  }

  const lists = await listAllMetaobjects(FEED_LISTS_QUERY, 'sfh_list');
  for (const n of lists) {
    if (fieldValue(n, 'ownerId') !== myId || !listIsPublic(n)) continue;
    const date = fieldValue(n, 'date');
    if (!cleanDateField(date)) continue;
    entries.push({ date, kind: 'list', label: fieldValue(n, 'name') });
  }

  const suggestions = await listAllMetaobjects(FEED_SUGGESTIONS_QUERY, 'sfh_suggestion');
  for (const n of suggestions) {
    if (fieldValue(n, 'memberId') !== myId) continue;
    const date = fieldValue(n, 'date');
    if (!cleanDateField(date)) continue;
    entries.push({ date, kind: 'suggestion', label: fieldValue(n, 'title') });
  }

  const studies = await listAllMetaobjects(FEED_STUDIES_QUERY, 'sfh_study');
  for (const n of studies) {
    if (fieldValue(n, 'researcherId') !== myId) continue;
    // A study entry stores no creation date; "started" is the only
    // date it carries, so an undated study cannot be placed here.
    const date = fieldValue(n, 'started');
    if (!cleanDateField(date)) continue;
    entries.push({ date, kind: 'study', label: fieldValue(n, 'question') });
  }

  // The member's paper activity (2026-12-17): the saves and likes
  // are dated on their shelf records, and their paper comments are
  // the lines of the sfh_paper logs carrying their public name —
  // the logs name a commenter by name, never by id, so the name
  // is the attribution the record has (a member's username is
  // theirs alone, which is what makes the match sound).
  const { customer, fields } = await readCustomer(ctx.customerGid);
  for (const e of asArray(fields.saved_papers)) {
    if (!e || !cleanDateField(e.date)) continue;
    entries.push({ date: e.date, kind: 'paper_save', label: e.title || e.doi || '' });
  }
  for (const e of asArray(fields.liked_papers)) {
    if (!e || !cleanDateField(e.date)) continue;
    entries.push({ date: e.date, kind: 'paper_like', label: e.title || e.doi || '' });
  }
  const myName = memberPublicName(customer, fields);
  const papers = await listAllMetaobjects(PAPER_ENTRIES_QUERY, 'sfh_paper');
  for (const n of papers) {
    for (const raw of fieldValue(n, 'comments').split('\n')) {
      const parts = raw.trim().split(' | ');
      if (parts[0] !== 'C' && parts[0] !== 'A') continue;
      if (parts[2] !== myName || !cleanDateField(parts[1])) continue;
      entries.push({ date: parts[1], kind: 'paper_comment', label: fieldValue(n, 'title') });
    }
  }

  // The member's protocol submissions, and their runs: a start is
  // an event on its start date, and a finite run that has run its
  // calendar out completes on its last day. A stopped run starts
  // and never completes.
  const submissions = await loadProtocolSubmissions();
  for (const s of submissions) {
    if (s.creatorId !== myId || !cleanDateField(s.date)) continue;
    entries.push({ date: s.date, kind: 'protocol_submission', label: s.title });
  }
  const { products: recordProducts } = await loadProtocolCatalogue();
  const recordTitles = new Map(recordProducts.map((p) => [p.handle, p.title]));
  const recordToday = todayInShopTz();
  for (const run of memberRuns(fields)) {
    const label = recordTitles.get(run.handle) || run.handle;
    entries.push({ date: run.started, kind: 'run_start', label });
    if (
      typeof run.duration_days === 'number' &&
      runReportedState(run, recordToday) === 'completed'
    ) {
      entries.push({
        date: datePlusDays(run.started, run.duration_days - 1),
        kind: 'run_complete',
        label,
      });
    }
  }

  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return [200, { ok: true, entries: entries.slice(0, 100) }];
}

/* --- Papers: reading history, shelves, likes and threads -------------- */
/*                                                                        */
/*   A paper is keyed the way the research search's own merge keys        */
/*   it: by its DOI when it has one (normalised — lowercased, the          */
/*   doi.org prefix stripped), and for a paper with no DOI by the          */
/*   merge's normalisation, the normalised title plus the first            */
/*   author's surname (normalisedTitle and firstAuthorSurname              */
/*   above, reused — there is one normaliser on the platform).             */
/*   The key is what sfh_paper's doi field stores, what paper              */
/*   history dedupes on, and what a list's paper items mirror by.          */
/*                                                                        */
/*   /paper-seen — a member's reading, in the /seen idiom (optional        */
/*   auth; signed out it is a no-op). Actions carry weights —              */
/*   open 1, copy 2, citedby 2, save 3 — and the member's                    */
/*   sfh.paper_history keeps, per paper, the strongest action              */
/*   they have taken, newest first, capped at 100. /paper-like               */
/*   records into the same history at weight 4, the strongest: a           */
/*   liked paper steers the feed's paper stream most.                      */
/*                                                                        */
/*   /paper-save and /paper-like — the profile's two paper                 */
/*   shelves, sfh.saved_papers and sfh.liked_papers. A save is a           */
/*   bookmark; a like is an endorsement. The distinction is the            */
/*   platform's standing rule on totals: a protocol's likes are            */
/*   counted on the protocol, but a paper's likes are personal —           */
/*   no count is kept, computed or shown anywhere.                         */
/*                                                                        */
/*   /paper-comment and /paper-thread — the conversation on a              */
/*   paper. The first comment creates the paper's sfh_paper                */
/*   entry lazily; comments and threaded replies append to its             */
/*   comments log in the study pages' kinded idiom ("C | date |             */
/*   name | text", "A | date | name | re:<comment date> | text"),          */
/*   bylined with the member's public name. /paper-thread is               */
/*   public — reading a thread takes no identity — and returns             */
/*   the parsed thread: top-level comments newest first, each              */
/*   with its replies in log order and every line's upvote                 */
/*   count from the entry's line_votes field.                              */
/* ------------------------------------------------------------------------ */

// A DOI in the merge's own normalisation, or '' when the value is
// not a DOI at all — the caller then falls back to the title key.
function normaliseDoi(v) {
  const s =
    typeof v === 'string'
      ? v.toLowerCase().replace(/^https?:\/\/doi\.org\//, '').trim()
      : '';
  return /^10\.\d{4,9}\/\S+$/.test(s) ? s : '';
}

function paperKeyFor(doi, title, authors) {
  const cleanDoi = normaliseDoi(doi);
  if (cleanDoi) return cleanDoi;
  const t = normalisedTitle(title);
  if (!t) return '';
  const list = Array.isArray(authors)
    ? authors
    : typeof authors === 'string' && authors
      ? [authors]
      : [];
  const surname = firstAuthorSurname({ authors: list });
  return surname ? `title:${t}::${surname}` : `title:${t}`;
}

// The paper a request names, read from a nested "paper" object when
// one is sent, else from the body's own fields (the /paper-save and
// /list-item shapes are flat; /paper-comment nests). Authors keep
// the shape they arrived in — a list of names, or one string —
// cleaned either way.
function paperFieldsFrom(body) {
  const src = body && typeof body === 'object' ? body : {};
  const nested =
    src.paper && typeof src.paper === 'object' && !Array.isArray(src.paper)
      ? src.paper
      : {};
  const pick = (k) => (nested[k] !== undefined ? nested[k] : src[k]);
  const doi = typeof pick('doi') === 'string' ? pick('doi').trim().slice(0, 200) : '';
  const title = cleanText(pick('title'), 300);
  let authors = pick('authors');
  if (Array.isArray(authors)) {
    authors = authors.map((a) => cleanText(a, 120)).filter(Boolean).slice(0, 8);
  } else {
    authors = cleanText(authors, 300);
  }
  const journal = cleanText(pick('journal'), 200);
  const rawYear = pick('year');
  const year =
    Number.isInteger(rawYear) && rawYear >= 1000 && rawYear <= 9999
      ? rawYear
      : typeof rawYear === 'string' && /^\d{4}$/.test(rawYear.trim())
        ? Number(rawYear.trim())
        : null;
  return { doi, title, authors, journal, year };
}

function paperAuthorsText(authors) {
  return Array.isArray(authors) ? authors.join(', ') : String(authors || '');
}

const PAPER_ACTION_WEIGHTS = { open: 1, copy: 2, citedby: 2, save: 3, like: 4 };

// One interaction with one paper, folded into the member's paper
// history: the entry keeps the strongest action ever taken on the
// paper, the union of the topics the interactions named, and moves
// to the front. Returns false when the paper cannot be keyed.
async function recordPaperInteraction(customerGid, fields, paper, action) {
  const key = paperKeyFor(paper.doi, paper.title, paper.authors);
  const weight = PAPER_ACTION_WEIGHTS[action] || 0;
  if (!key || !weight) return false;
  const history = asArray(fields.paper_history).filter((e) => e && e.key);
  const existing = history.find((e) => e.key === key);
  const topics = new Set();
  for (const t of [
    ...asArray(existing && existing.topics),
    ...asArray(paper.topics),
  ]) {
    const term = String(t || '').trim().toLowerCase().slice(0, 80);
    if (term) topics.add(term);
  }
  const entry = {
    key,
    doi: paper.doi || (existing && existing.doi) || '',
    title: paper.title || (existing && existing.title) || '',
    topics: [...topics].slice(0, 10),
    action: existing && (existing.weight || 0) > weight ? existing.action : action,
    weight: Math.max(weight, existing ? existing.weight || 0 : 0),
    date: todayInShopTz(),
  };
  const next = [entry, ...history.filter((e) => e.key !== key)].slice(0, 100);
  await writeCustomerField(customerGid, 'paper_history', next);
  return true;
}

async function handlePaperSeen(ctx, body) {
  // Visitors keep no paper history; a signed-out call writes
  // nothing and says so, the /seen rule.
  if (!ctx.customerGid) return [200, { ok: true, recorded: false }];
  const action = cleanText(body.action, 20);
  // Likes are not a /paper-seen action: they arrive through
  // /paper-like, which keeps the liked shelf in step.
  if (!PAPER_ACTION_WEIGHTS[action] || action === 'like') {
    return [400, { ok: false, error: 'bad_action' }];
  }
  const paper = paperFieldsFrom(body);
  if (!paperKeyFor(paper.doi, paper.title, paper.authors)) {
    return [400, { ok: false, error: 'bad_paper' }];
  }
  const { fields } = await readCustomer(ctx.customerGid);
  await recordPaperInteraction(
    ctx.customerGid,
    fields,
    { ...paper, topics: asArray(body.topics) },
    action
  );
  return [200, { ok: true, recorded: true }];
}

// One paper shelf (saved_papers or liked_papers), toggled by the
// explicit on flag: shelving a paper already shelved and
// unshelving one never shelved both write nothing.
async function updatePaperShelf(ctx, fields, field, paper, key, on) {
  let shelf = asArray(fields[field]).filter((e) => e && (e.doi || e.title));
  const has = shelf.some((e) => paperKeyFor(e.doi, e.title, e.authors) === key);
  if (on && !has) {
    shelf = [
      {
        doi: paper.doi,
        title: paper.title,
        authors: paper.authors,
        journal: paper.journal,
        year: paper.year,
        date: todayInShopTz(),
      },
      ...shelf,
    ].slice(0, 200);
    await writeCustomerField(ctx.customerGid, field, shelf);
  } else if (!on && has) {
    shelf = shelf.filter((e) => paperKeyFor(e.doi, e.title, e.authors) !== key);
    await writeCustomerField(ctx.customerGid, field, shelf);
  }
  return shelf;
}

async function handlePaperSave(ctx, body) {
  const paper = paperFieldsFrom(body);
  const key = paperKeyFor(paper.doi, paper.title, paper.authors);
  if (!key) return [400, { ok: false, error: 'bad_paper' }];
  const on = body.on === true;
  const { fields } = await readCustomer(ctx.customerGid);
  await updatePaperShelf(ctx, fields, 'saved_papers', paper, key, on);
  return [200, { ok: true, on }];
}

async function handlePaperLike(ctx, body) {
  const paper = paperFieldsFrom(body);
  const key = paperKeyFor(paper.doi, paper.title, paper.authors);
  if (!key) return [400, { ok: false, error: 'bad_paper' }];
  const on = body.on === true;
  const { fields } = await readCustomer(ctx.customerGid);
  await updatePaperShelf(ctx, fields, 'liked_papers', paper, key, on);
  // A like is also the strongest paper interaction there is: it
  // enters the reading history at weight 4, so a liked paper's
  // topics steer the feed's paper stream most. Unliking leaves
  // the history alone — the history records that the member
  // engaged with the paper, not the shelf's current state.
  if (on) await recordPaperInteraction(ctx.customerGid, fields, paper, 'like');
  return [200, { ok: true, on }];
}

/* --- Paper threads ------------------------------------------------------ */

const PAPER_ENTRIES_QUERY = `
  query SfhPaperEntries($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        doi: field(key: "doi") { value }
        title: field(key: "title") { value }
        authors: field(key: "authors") { value }
        journal: field(key: "journal") { value }
        year: field(key: "year") { value }
        comments: field(key: "comments") { value }
        lineVotes: field(key: "line_votes") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function findPaperEntry(key) {
  const nodes = await listAllMetaobjects(PAPER_ENTRIES_QUERY, 'sfh_paper');
  return nodes.find((n) => fieldValue(n, 'doi') === key) || null;
}

// The vote key of every line in a paper's comments log, in log
// order — the study-line computation over the paper log's two
// kinds: a "C" comment and an "A" reply both carry their date and
// author; a line with no kind prefix reads as a comment with
// neither, the suggestion page's rule.
function paperLineKeys(comments) {
  const seen = {};
  const keys = [];
  for (const raw of String(comments || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(' | ');
    let kind = parts[0];
    let date = '';
    let author = '';
    if (kind === 'C' || kind === 'A') {
      date = parts[1] || '';
      author = parts[2] || '';
    } else {
      kind = 'C';
    }
    const base = `${kind}|${date}|${author}`;
    seen[base] = (seen[base] || 0) + 1;
    keys.push(`${base}|${seen[base]}`);
  }
  return keys;
}

// A paper's comments log parsed into its thread: top-level
// comments newest first, each reply nested under the comment its
// re:<date> names (the latest preceding comment of that date,
// else the latest preceding comment at all), every line carrying
// its upvote count from the entry's line_votes field.
function parsePaperThread(commentsValue, lineVotesValue) {
  const counts = parseLineVoteCounts(lineVotesValue);
  const keys = paperLineKeys(commentsValue);
  const lines = String(commentsValue || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const tops = [];
  lines.forEach((line, i) => {
    const parts = line.split(' | ');
    const votes = counts.get(keys[i]) || 0;
    if (parts[0] === 'A' && parts.length >= 5) {
      const item = {
        kind: 'A',
        date: parts[1],
        name: parts[2],
        reply_to: String(parts[3]).replace(/^re:/, ''),
        text: parts.slice(4).join(' | '),
        votes,
        replies: [],
      };
      // A reply names its parent by date alone (the standing log
      // idiom), so it anchors to the FIRST comment of that date —
      // the one a reader meets first in the thread. Two comments
      // on one day cannot be told apart by the log; that limit is
      // the idiom's, shared with the study pages.
      let host = null;
      for (let j = 0; j < tops.length; j += 1) {
        if (tops[j].date === item.reply_to) {
          host = tops[j];
          break;
        }
      }
      if (!host) host = tops[tops.length - 1] || null;
      if (host) host.replies.push(item);
      else tops.push(item);
      return;
    }
    if (parts[0] === 'C' && parts.length >= 4) {
      tops.push({
        kind: 'C',
        date: parts[1],
        name: parts[2],
        text: parts.slice(3).join(' | '),
        votes,
        replies: [],
      });
    }
  });
  return tops.reverse();
}

async function handlePaperComment(ctx, body) {
  const text = cleanLogText(body.text, 1000);
  if (!text) return [400, { ok: false, error: 'text_required' }];
  const paper = paperFieldsFrom(body);
  const key = paperKeyFor(paper.doi, paper.title, paper.authors);
  if (!key) return [400, { ok: false, error: 'bad_paper' }];
  let replyTo = null;
  if (body.reply_to !== undefined && body.reply_to !== null && body.reply_to !== '') {
    replyTo = cleanDateField(body.reply_to);
    if (!replyTo) return [400, { ok: false, error: 'bad_reply_to' }];
  }
  const { customer, fields } = await readCustomer(ctx.customerGid);
  const name = memberPublicName(customer, fields);
  const line = replyTo
    ? `A | ${todayInShopTz()} | ${name} | re:${replyTo} | ${text}`
    : `C | ${todayInShopTz()} | ${name} | ${text}`;
  const existing = await findPaperEntry(key);
  if (!existing) {
    // Lazy creation: the paper's entry exists because someone had
    // something to say about it, and for no earlier reason.
    const created = await adminGraphQL(REVIEW_CREATE, {
      metaobject: {
        type: 'sfh_paper',
        capabilities: { publishable: { status: 'ACTIVE' } },
        fields: [
          { key: 'doi', value: key },
          { key: 'title', value: paper.title },
          { key: 'authors', value: paperAuthorsText(paper.authors) },
          { key: 'journal', value: paper.journal },
          { key: 'year', value: paper.year ? String(paper.year) : '' },
          { key: 'comments', value: line },
          { key: 'line_votes', value: '' },
        ],
      },
    });
    assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_paper');
    return [
      200,
      { ok: true, paper_id: cleanMetaobjectId(created.metaobjectCreate.metaobject.id), key },
    ];
  }
  const updated = await adminGraphQL(METAOBJECT_FIELDS_UPDATE, {
    id: existing.id,
    metaobject: {
      fields: [
        { key: 'comments', value: appendStudyLog(fieldValue(existing, 'comments'), line) },
      ],
    },
  });
  assertNoUserErrors(updated.metaobjectUpdate, 'metaobjectUpdate sfh_paper comments');
  return [200, { ok: true, paper_id: cleanMetaobjectId(existing.id), key }];
}

async function handlePaperThread(ctx, body) {
  const paper = paperFieldsFrom(body);
  const key = paperKeyFor(paper.doi, paper.title, paper.authors);
  if (!key) return [400, { ok: false, error: 'bad_paper' }];
  const entry = await findPaperEntry(key);
  if (!entry) return [200, { ok: true, key, paper: null, comments: [] }];
  return [
    200,
    {
      ok: true,
      key,
      paper: {
        doi: fieldValue(entry, 'doi'),
        title: fieldValue(entry, 'title'),
        authors: fieldValue(entry, 'authors'),
        journal: fieldValue(entry, 'journal'),
        year: fieldValue(entry, 'year'),
      },
      comments: parsePaperThread(fieldValue(entry, 'comments'), fieldValue(entry, 'lineVotes')),
    },
  ];
}

// The thread facts /research-search annotates its results with:
// per paper key, the count of top-level comments and the date of
// the thread's last line of any kind. One sweep of the paper
// entries serves the whole result set, however long it is.
async function loadPaperThreadStats() {
  const nodes = await listAllMetaobjects(PAPER_ENTRIES_QUERY, 'sfh_paper');
  const map = new Map();
  for (const n of nodes) {
    const key = fieldValue(n, 'doi');
    if (!key) continue;
    let comments = 0;
    let last = '';
    for (const raw of fieldValue(n, 'comments').split('\n')) {
      const parts = raw.trim().split(' | ');
      if (parts[0] === 'C') comments += 1;
      if ((parts[0] === 'C' || parts[0] === 'A') && parts[1] && parts[1] > last) {
        last = parts[1];
      }
    }
    if (comments > 0) map.set(key, { comments, last_activity: last });
  }
  return map;
}

// Annotate a research response's results with their threads, in
// place. A paper entry the merge keyed differently from the
// stored key simply does not annotate; a sweep failure annotates
// nothing and never fails the search — the annotation is a
// garnish on the results, not one of them.
async function annotatePaperThreads(payload) {
  try {
    const stats = await loadPaperThreadStats();
    if (stats.size === 0) return payload;
    for (const rec of payload.results || []) {
      const key = paperKeyFor(rec.doi, rec.title, rec.authors);
      const hit = key ? stats.get(key) : null;
      if (hit) rec.thread = { comments: hit.comments, last_activity: hit.last_activity };
    }
  } catch (err) {
    console.error(`research-search paper threads: ${err && err.message}`);
  }
  return payload;
}

/* --- The personal weekly digest --------------------------------------- */
/*                                                                        */
/*   /digest — ONE member's weekly digest content, composed from the      */
/*   same data the feed reads, over a seven-day window measured from      */
/*   the service's current time. It is a content layer only: nothing      */
/*   is sent from here — the digest is wired to its sender (Klaviyo)      */
/*   at that install, and a renderer writes the motion lines from         */
/*   the section counts ("3 studies you follow moved this week")          */
/*   without recounting. Sections:                                       */
/*     moved         — update-log events on the member's followed         */
/*                       studies inside the window, completion lines        */
/*                       excluded (they are called out below).            */
/*     completed     — followed studies whose completion line falls       */
/*                       inside the window, with the paper link the       */
/*                       study carries (its paper_url field, else the      */
/*                       link named in the completion line itself).       */
/*     new_arrivals  — protocols created inside the window in the         */
/*                       member's engaged categories (the feed's          */
/*                       derivation: reviewed, liked, saved, listed).       */
/*                       Unlike the feed there is no newest-overall         */
/*                       fallback: a member who has engaged with            */
/*                       nothing has no categories, so the section          */
/*                       is empty — a digest is written to a person,        */
/*                       not browsed.                                     */
/*     reviews       — reviews by followed runners inside the window.     */
/*     to_run_waiting — the size of the member's own To run list and      */
/*                       its first titles: the "still waiting for you"      */
/*                       line.                                            */
/*     taste         — the top of /similar-runners for this member.       */
/*   Every section carries its full in-window count beside the            */
/*   capped items. A member with no activity gets empty sections          */
/*   and zero counts, never an error. Cached per member for five            */
/*   minutes, in the feed cache's idiom (its own map: the feed's          */
/*   cache is keyed by member and holds feed payloads).                   */
/* ------------------------------------------------------------------------ */

const DIGEST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DIGEST_CACHE_TTL_MS = 5 * 60 * 1000;
const DIGEST_CACHE_MAX = 200;
const digestCache = new Map();

function digestCacheGet(memberId) {
  const hit = digestCache.get(memberId);
  if (!hit) return null;
  if (Date.now() - hit.at > DIGEST_CACHE_TTL_MS) {
    digestCache.delete(memberId);
    return null;
  }
  return JSON.parse(JSON.stringify(hit.payload));
}

function digestCacheSet(memberId, payload) {
  if (!digestCache.has(memberId) && digestCache.size >= DIGEST_CACHE_MAX) {
    digestCache.delete(digestCache.keys().next().value);
  }
  digestCache.set(memberId, { at: Date.now(), payload: JSON.parse(JSON.stringify(payload)) });
}

// A stored date (a log line's day, a review's day, a protocol's
// creation day) is inside the window when its start is no older
// than DIGEST_WINDOW_MS before now.
function digestInWindow(dateStr) {
  const t = Date.parse(dateStr);
  return Number.isFinite(t) && t >= Date.now() - DIGEST_WINDOW_MS;
}

const byDateDesc = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

async function handleDigest(ctx, body) {
  const myId = String(ctx.customerId);
  const cached = digestCacheGet(myId);
  if (cached) return [200, cached];

  const { fields } = await readCustomer(ctx.customerGid);
  const following = new Set(asArray(fields.following).map(String));
  const upvoted = new Set(asArray(fields.suggestion_votes).map(String));
  const reviews = await loadAllReviews();

  // Followed studies: their in-window log lines split into the
  // completion call-outs and everything else (what "moved").
  const movedAll = [];
  const completedAll = [];
  const studies = await listAllMetaobjects(FEED_STUDIES_QUERY, 'sfh_study');
  for (const n of studies) {
    const researcherId = fieldValue(n, 'researcherId');
    const linked = fieldValue(n, 'linkedSuggestion');
    const followed =
      (researcherId && following.has(researcherId)) || (linked && upvoted.has(linked));
    if (!followed) continue;
    const studyId = cleanMetaobjectId(n.id);
    const question = fieldValue(n, 'question');
    const researcherName = fieldValue(n, 'researcherName') || 'Member';
    for (const line of fieldValue(n, 'updates').split('\n')) {
      const m = line.match(/^U \| (\d{4}-\d{2}-\d{2}) \| (.*)$/);
      if (!m || !cleanDateField(m[1]) || !digestInWindow(m[1])) continue;
      const event = m[2].trim();
      if (!event) continue;
      if (/^Status set to Completed\./.test(event)) {
        const paperInLog = (event.match(/Paper: (\S+?)\.?$/) || [])[1] || '';
        completedAll.push({
          study_id: studyId,
          question,
          researcher_name: researcherName,
          paper_url: fieldValue(n, 'paperUrl') || paperInLog,
          date: m[1],
        });
      } else {
        movedAll.push({
          study_id: studyId,
          question,
          researcher_name: researcherName,
          event,
          date: m[1],
        });
      }
    }
  }
  movedAll.sort(byDateDesc);
  completedAll.sort(byDateDesc);

  // Completions across the whole platform (2026-12-18): any
  // researcher's study whose completion line falls inside the
  // window — the digest's news of finished work, carried for
  // every member whether they follow the researcher or not. A
  // study that completed twice in the window is named once, at
  // its latest completion. No fallback: a week with no
  // completions is an empty section.
  const completionsByStudy = new Map();
  for (const n of studies) {
    const studyId = cleanMetaobjectId(n.id);
    const question = fieldValue(n, 'question');
    for (const line of fieldValue(n, 'updates').split('\n')) {
      const m = line.match(/^U \| (\d{4}-\d{2}-\d{2}) \| (.*)$/);
      if (!m || !cleanDateField(m[1]) || !digestInWindow(m[1])) continue;
      if (!/^Status set to Completed\./.test(m[2].trim())) continue;
      const prev = completionsByStudy.get(studyId);
      if (!prev || m[1] > prev.date) {
        completionsByStudy.set(studyId, { study_id: studyId, title: question, date: m[1] });
      }
    }
  }
  const completionsAll = [...completionsByStudy.values()].sort(byDateDesc);

  // Reviews by followed runners inside the window (never the
  // member's own).
  const reviewsAll = reviews
    .filter(
      (r) =>
        r.memberId !== myId &&
        following.has(r.memberId) &&
        cleanDateField(r.date) &&
        digestInWindow(r.date)
    )
    .sort(byDateDesc);

  // New arrivals in the categories the member has engaged with —
  // the feed's derivation (their reviews, likes, To run saves and
  // list items), with no newest-overall fallback.
  const { products } = await loadProtocolCatalogue();
  const byHandle = new Map(products.map((p) => [p.handle, p]));
  const engagedHandles = new Set();
  for (const r of reviews) if (r.memberId === myId) engagedHandles.add(r.protocolHandle);
  for (const h of asArray(fields.likes)) {
    if (typeof h === 'string') engagedHandles.add(h);
  }
  for (const e of asArray(fields.to_run)) if (e && e.p) engagedHandles.add(e.p);
  for (const l of asArray(fields.lists)) {
    for (const it of asArray(l && l.items)) if (it && it.p) engagedHandles.add(it.p);
  }
  const engagedCats = new Set();
  for (const h of engagedHandles) {
    const p = byHandle.get(h);
    if (!p) continue;
    const c = protocolCategory(p);
    if (c) engagedCats.add(c.toLowerCase());
  }
  const arrivalsAll = [...products]
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .filter(
      (p) =>
        engagedCats.has(protocolCategory(p).toLowerCase()) &&
        cleanDateField(p.created_at) &&
        digestInWindow(p.created_at)
    );

  // The member's own To run list: how much of it is still waiting,
  // and the first titles.
  const toRun = asArray(fields.to_run).filter((e) => e && e.p);
  const toRunTitles = toRun
    .slice(0, 3)
    .map((e) => e.t || (byHandle.get(e.p) || {}).title || e.p);

  // Taste: the head of the same ranking /similar-runners serves.
  const [, similarPayload] = await handleSimilarRunners(ctx, body);
  const tasteRunners = (similarPayload.runners || []).slice(0, 3);

  // Runs: one line per active run of the member's own — the
  // digest's single echo of the Today view (2026-12-17). A day
  // count is a bare fact here as everywhere: no streaks, no
  // behind, no pressure.
  const digestToday = todayInShopTz();
  const runsAll = memberRuns(fields)
    .filter((r) => runReportedState(r, digestToday) === 'active')
    .map((r) => ({
      handle: r.handle,
      title: (byHandle.get(r.handle) || {}).title || r.handle,
      day: runDayNumber(r, digestToday),
      duration_days: typeof r.duration_days === 'number' ? r.duration_days : null,
    }));

  // Studies due: the member's own studies standing at their
  // expected month, surfaced for the same confirm / delay /
  // complete actions /today names. Capped at three lines.
  const dueAll = studyPrompts(await loadPromptStudies(), myId, digestToday).due;

  // Tiered search sections (2026-12-18). Saved-search alerts peek
  // at what is new since each saved search last checked — the
  // peek never advances the stored last_checked; only the
  // /saved-search-alerts call consumes. Followed papers: the
  // newest papers matching the member's NOLAN follows.
  const digestTier = await resolveTier(ctx);
  let savedSearchAlertsSection = { count: 0, items: [] };
  if (tierRankOf(digestTier) >= 1) {
    savedSearchAlertsSection = await digestSavedSearchAlerts(ctx, fields);
  }
  let followedPapersSection = { count: 0, items: [] };
  if (digestTier === 'pro') {
    const followedItems = [];
    const followedSeen = new Set();
    for (const follow of loadSearchFollows(fields).slice(0, 3)) {
      const records = await followSearchResults(follow);
      for (const rec of records) {
        const key = paperKeyFor(rec.doi, rec.title, rec.authors);
        if (!key || followedSeen.has(key)) continue;
        followedSeen.add(key);
        followedItems.push({
          doi: rec.doi || '',
          title: rec.title,
          authors: rec.authors || [],
          journal: rec.journal || '',
          year: rec.year || null,
          follow_match: { kind: follow.kind, value: follow.value },
        });
      }
    }
    followedItems.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
    followedPapersSection = {
      count: followedItems.length,
      items: followedItems.slice(0, 3),
    };
  }

  const payload = {
    ok: true,
    digest: {
      moved: { count: movedAll.length, items: movedAll.slice(0, 5) },
      completed: { count: completedAll.length, items: completedAll.slice(0, 3) },
      completions: {
        count: completionsAll.length,
        items: completionsAll
          .slice(0, 3)
          .map((s) => ({ study_id: s.study_id, title: s.title })),
      },
      new_arrivals: {
        count: arrivalsAll.length,
        items: arrivalsAll.slice(0, 5).map((p) => ({
          protocol_handle: p.handle,
          protocol_title: p.title,
          category: protocolCategory(p),
        })),
      },
      reviews: {
        count: reviewsAll.length,
        items: reviewsAll.slice(0, 5).map((r) => ({
          actor_id: r.memberId,
          actor_name: r.memberName || 'Member',
          protocol_handle: r.protocolHandle,
          protocol_title: r.protocolTitle || r.protocolHandle,
          worked: r.worked,
          date: r.date,
        })),
      },
      to_run_waiting: { count: toRun.length, titles: toRunTitles },
      taste: { count: tasteRunners.length, runners: tasteRunners },
      runs: { count: runsAll.length, items: runsAll.slice(0, 5) },
      studies_due: {
        count: dueAll.length,
        items: dueAll.slice(0, 3).map((s) => ({
          study_id: s.study_id,
          title: s.title,
          expected: s.expected,
        })),
      },
      saved_search_alerts: savedSearchAlertsSection,
      followed_papers: followedPapersSection,
    },
  };
  digestCacheSet(myId, payload);
  return [200, payload];
}

/* --- Runs, the Today view and researcher prompts ----------------------- */
/*                                                                        */
/*   Run tracking (user direction 2026-12-17): a member starts a run      */
/*   of a protocol, marks each day done or skipped, and the Today         */
/*   view — on the member feed and the profile, served by /today —        */
/*   shows where each run stands. The channel ruling is feed-first:       */
/*   the weekly digest carries one line per active run, and there         */
/*   are NO daily reminder emails and NO streaks, countdowns or           */
/*   behind/pressure computations anywhere in any response. A day         */
/*   count is a bare fact ("day 9 of 14"), never a judgement.             */
/*                                                                        */
/*   A run lives in the member's sfh.runs customer metafield:             */
/*     { handle, started (store-tz date), duration_days (integer or       */
/*       null), days: { 'YYYY-MM-DD': 'done' | 'skip' },                  */
/*       state: 'active' | 'completed' | 'stopped' }                      */
/*   duration_days derives from the product's stored duration where       */
/*   it cleanly gives days ('2 weeks' → 14, '10 days' → 10, the           */
/*   'up to …' ceiling at its value); anything else (a range, a           */
/*   month, 'Ongoing') leaves it null — an open-ended run, tracked        */
/*   the same way, which never completes by calendar. Completion is       */
/*   a REPORTED state: a finite run whose calendar has passed its         */
/*   last day reads 'completed' in /today and the digest whether or       */
/*   not anything has written it yet (a fresh start of the same           */
/*   protocol writes the flip into the stored state as it goes).          */
/*   A completed run waits in /today's awaiting_review until the          */
/*   member reviews that protocol; then it never appears again.           */
/*   Adherence data is the member's own: no endpoint returns another      */
/*   member's runs.                                                       */
/*                                                                        */
/*   Researcher prompts ride the same view (user direction                */
/*   2026-12-17): on-site only, event-driven, monthly at most, no          */
/*   emails beyond the digest, no pressure language. /today's studies     */
/*   section names, for the studies the caller owns:                      */
/*     due   — expected month reached (this month or past) and the        */
/*             status still 'In progress': the standing actions are       */
/*             confirm on track, mark delayed with a revised expected,    */
/*             or complete with a paper link — the /study-status          */
/*             guards enforce each; this section only surfaces them.      */
/*     quiet — still 'In progress', not due, and no line in the           */
/*             updates log for 60 or more days: time for an update        */
/*             through /study-update. A study already 'Delayed'           */
/*             (its revised expected is its new date) or already          */
/*             showing 'Awaiting update' on its public page by the        */
/*             same due rule is not prompted twice: due is listed         */
/*             once, in due, and never also in quiet. The public          */
/*             'Awaiting update' display is unchanged and remains         */
/*             the only public consequence.                               */

function datePlusDays(dateStr, days) {
  const t = Date.parse(`${dateStr}T12:00:00Z`);
  if (!Number.isFinite(t)) return '';
  return new Date(t + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function daysBetweenDates(from, to) {
  const a = Date.parse(`${from}T12:00:00Z`);
  const b = Date.parse(`${to}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

// A stored duration gives a run's length only when it cleanly
// names a count of days or weeks: '14 days', '2 weeks', the
// ceiling 'up to 2 weeks' at its value. A range, a month, a word
// like 'Ongoing' — none of those is one number of days, so the
// run is open-ended.
function deriveDurationDays(durationText) {
  const s = String(durationText || '').trim().toLowerCase();
  const m = s.match(/^(?:up to )?(\d+) (day|days|week|weeks)$/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return m[2].startsWith('week') ? n * 7 : n;
}

function memberRuns(fields) {
  return asArray(fields.runs).filter(
    (r) =>
      r &&
      typeof r.handle === 'string' &&
      r.handle &&
      cleanDateField(r.started) &&
      (r.state === 'active' || r.state === 'completed' || r.state === 'stopped') &&
      r.days &&
      typeof r.days === 'object'
  );
}

// The 1-based calendar day of a run today: the start day is
// day 1. A run dated in the future (not a state the service
// writes) still reads as day 1.
function runDayNumber(run, today) {
  const n = daysBetweenDates(run.started, today) + 1;
  return n < 1 ? 1 : n;
}

// The state a run reports as: a stored 'stopped' or 'completed'
// stands; a stored 'active' run whose finite calendar has run
// out reports 'completed'.
function runReportedState(run, today) {
  if (run.state === 'stopped') return 'stopped';
  if (run.state === 'completed') return 'completed';
  if (
    typeof run.duration_days === 'number' &&
    runDayNumber(run, today) > run.duration_days
  ) {
    return 'completed';
  }
  return 'active';
}

const TODAY_STUDIES_QUERY = `
  query SfhTodayStudies($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        question: field(key: "question") { value }
        researcherId: field(key: "researcher_id") { value }
        status: field(key: "status") { value }
        expected: field(key: "expected") { value }
        updates: field(key: "updates") { value }
        started: field(key: "started") { value }
        category: field(key: "category") { value }
        linkedSuggestion: field(key: "linked_suggestion") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function loadPromptStudies() {
  const nodes = await listAllMetaobjects(TODAY_STUDIES_QUERY, 'sfh_study');
  return nodes.map((n) => ({
    id: cleanMetaobjectId(n.id),
    question: fieldValue(n, 'question'),
    researcherId: fieldValue(n, 'researcherId'),
    status: fieldValue(n, 'status'),
    expected: fieldValue(n, 'expected'),
    updates: fieldValue(n, 'updates'),
    started: fieldValue(n, 'started'),
    category: fieldValue(n, 'category'),
    linkedSuggestion: fieldValue(n, 'linkedSuggestion'),
  }));
}

const EXPECTED_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

// A study's expected field is stored as 'Month Year' text
// ('December 2026'); parse it to a comparable (year, month).
function parseExpectedMonth(expected) {
  const m = String(expected || '').trim().match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return null;
  const month = EXPECTED_MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  return { year: parseInt(m[2], 10), month: month + 1 };
}

// The latest date any line of a kinded log carries, else the
// fallback (a study's started date), else ''.
function lastLogDate(logText, fallback) {
  let last = '';
  for (const raw of String(logText || '').split('\n')) {
    const m = raw.trim().match(/^[A-Z] \| (\d{4}-\d{2}-\d{2}) \|/);
    if (m && m[1] > last) last = m[1];
  }
  return last || (cleanDateField(fallback) ? fallback : '');
}

// The prompt sections for one member's own studies. Due takes
// precedence: a due study is never also listed as quiet.
function studyPrompts(studies, memberId, today) {
  const due = [];
  const quiet = [];
  const [ty, tm] = today.split('-').map((x) => parseInt(x, 10));
  for (const s of studies) {
    if (s.researcherId !== memberId) continue;
    if (s.status !== 'In progress') continue;
    const exp = parseExpectedMonth(s.expected);
    const isDue =
      exp && (exp.year < ty || (exp.year === ty && exp.month <= tm));
    if (isDue) {
      due.push({
        study_id: s.id,
        title: s.question,
        expected: s.expected,
        status: s.status,
      });
      continue;
    }
    const last = lastLogDate(s.updates, s.started);
    if (last && daysBetweenDates(last, today) >= 60) {
      quiet.push({
        study_id: s.id,
        title: s.question,
        expected: s.expected,
        status: s.status,
        last_activity: last,
      });
    }
  }
  return { due, quiet };
}

async function handleRunStart(ctx, body) {
  const handle = cleanHandle(body.handle || body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_handle' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const { products } = await loadProtocolCatalogue();
  const product = products.find((p) => p.handle === handle);
  if (!product) return [404, { ok: false, error: 'protocol_not_found' }];
  const today = todayInShopTz();
  const runs = memberRuns(fields);
  const existing = runs.find((r) => r.handle === handle && r.state === 'active');
  if (existing) {
    if (runReportedState(existing, today) === 'active') {
      return [409, { ok: false, error: 'already_running' }];
    }
    // The earlier run's calendar is over: its completion is
    // written into the stored state as the new run starts.
    existing.state = 'completed';
  }
  const run = {
    handle,
    started: today,
    duration_days: deriveDurationDays(product.fields && product.fields.duration),
    days: {},
    state: 'active',
  };
  runs.push(run);
  await writeCustomerField(ctx.customerGid, 'runs', runs);
  // A started protocol leaves the To run list: it has been
  // started, not saved.
  const toRun = asArray(fields.to_run).filter((e) => e && e.p);
  if (toRun.some((e) => e.p === handle)) {
    await writeCustomerField(
      ctx.customerGid,
      'to_run',
      toRun.filter((e) => e.p !== handle)
    );
  }
  return [
    200,
    {
      ok: true,
      handle,
      title: product.title,
      started: run.started,
      duration_days: run.duration_days,
    },
  ];
}

async function handleRunDay(ctx, body) {
  const handle = cleanHandle(body.handle || body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_handle' }];
  const state = cleanText(body.state, 10).toLowerCase();
  if (state !== 'done' && state !== 'skip') {
    return [400, { ok: false, error: 'bad_state' }];
  }
  const { fields } = await readCustomer(ctx.customerGid);
  const today = todayInShopTz();
  const runs = memberRuns(fields);
  const run = runs.find(
    (r) =>
      r.handle === handle &&
      r.state === 'active' &&
      runReportedState(r, today) === 'active'
  );
  if (!run) return [404, { ok: false, error: 'no_active_run' }];
  // A same-day re-mark overwrites: the day carries one state.
  run.days[today] = state;
  await writeCustomerField(ctx.customerGid, 'runs', runs);
  return [200, { ok: true, handle, date: today, today_state: state }];
}

async function handleRunStop(ctx, body) {
  const handle = cleanHandle(body.handle || body.protocol_handle);
  if (!handle) return [400, { ok: false, error: 'bad_handle' }];
  const { fields } = await readCustomer(ctx.customerGid);
  const today = todayInShopTz();
  const runs = memberRuns(fields);
  const run = runs.find(
    (r) =>
      r.handle === handle &&
      r.state === 'active' &&
      runReportedState(r, today) === 'active'
  );
  if (!run) return [404, { ok: false, error: 'no_active_run' }];
  run.state = 'stopped';
  await writeCustomerField(ctx.customerGid, 'runs', runs);
  return [200, { ok: true, handle, state: 'stopped' }];
}

async function handleToday(ctx, body) {
  const myId = String(ctx.customerId);
  const { fields } = await readCustomer(ctx.customerGid);
  const today = todayInShopTz();
  const { products } = await loadProtocolCatalogue();
  const titleOf = new Map(products.map((p) => [p.handle, p.title]));
  const reviews = await loadAllReviews();
  const reviewed = new Set(
    reviews.filter((r) => r.memberId === myId).map((r) => r.protocolHandle)
  );
  const runs = [];
  const awaitingReview = [];
  for (const run of memberRuns(fields)) {
    const state = runReportedState(run, today);
    if (state === 'stopped') continue;
    const title = titleOf.get(run.handle) || run.handle;
    runs.push({
      handle: run.handle,
      title,
      day: runDayNumber(run, today),
      duration_days:
        typeof run.duration_days === 'number' ? run.duration_days : null,
      today_state: run.days[today] || null,
      state,
    });
    if (
      state === 'completed' &&
      typeof run.duration_days === 'number' &&
      !reviewed.has(run.handle)
    ) {
      awaitingReview.push({ handle: run.handle, title });
    }
  }
  const promptStudies = await loadPromptStudies();
  const studies = studyPrompts(promptStudies, myId, today);
  const newQuestions = await loadNewQuestions(myId, promptStudies);
  const docsExpiring = await loadDocsExpiring(myId, today);
  // NOLAN retraction watch (tiered search, 2026-12-18): a saved
  // paper that has since been retracted surfaces here. The check
  // is bounded to the member's ten most recent saves.
  let retractionAlerts = [];
  if ((await resolveTier(ctx)) === 'pro') {
    try {
      retractionAlerts = await retractionAlertsFor(fields, 10);
    } catch (err) {
      retractionAlerts = [];
    }
  }
  return [
    200,
    {
      ok: true,
      runs,
      awaiting_review: awaitingReview,
      studies,
      new_questions: newQuestions,
      docs_expiring: docsExpiring,
      retraction_alerts: retractionAlerts,
    },
  ];
}

const TODAY_SUGGESTIONS_QUERY = `
  query SfhTodaySuggestions($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        title: field(key: "title") { value }
        category: field(key: "category") { value }
        date: field(key: "date") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// New unanswered questions for a researcher (2026-12-18): board
// suggestions in the categories of the member's own studies that
// nobody has claimed — no pending or approved claim on them, and
// no study linked back to them. Newest first, at most five. A
// member who owns no studies, or whose studies carry no category,
// gets an empty list: the prompt exists only for researchers.
async function loadNewQuestions(memberId, studies) {
  const mine = studies.filter((s) => s.researcherId === memberId);
  if (mine.length === 0) return [];
  const cats = new Set(mine.map((s) => s.category).filter(Boolean));
  if (cats.size === 0) return [];
  const claimed = new Set();
  for (const s of studies) {
    if (s.linkedSuggestion) claimed.add(String(s.linkedSuggestion));
  }
  const claims = await listAllMetaobjects(CLAIM_REQUESTS_LIST, 'sfh_claim');
  for (const c of claims) {
    const st = fieldValue(c, 'status');
    if (st !== 'pending' && st !== 'approved') continue;
    const sid = fieldValue(c, 'suggestionId');
    if (sid) claimed.add(String(sid));
  }
  const nodes = await listAllMetaobjects(TODAY_SUGGESTIONS_QUERY, 'sfh_suggestion');
  return nodes
    .map((n) => ({
      suggestion_id: cleanMetaobjectId(n.id),
      question: fieldValue(n, 'title'),
      category: fieldValue(n, 'category'),
      date: fieldValue(n, 'date'),
    }))
    .filter(
      (s) => s.suggestion_id && cats.has(s.category) && !claimed.has(s.suggestion_id)
    )
    .sort(byDateDesc)
    .slice(0, 5)
    .map((s) => ({ suggestion_id: s.suggestion_id, question: s.question }));
}


/* --- Researcher results and the study document hub -------------------- */
/*                                                                        */
/*   /protocol-results — the aggregate results of a protocol the          */
/*   caller created (an approved sfh_protocol_submission of theirs,       */
/*   matched to the built protocol by its DOI against the catalogue's     */
/*   citations, or by its title) or of a study they own whose paper       */
/*   the catalogue built into a protocol (the study's paper_url DOI      */
/*   against the same map). Review counts and demographic splits          */
/*   come from the protocol's sfh_review entries; run counts are          */
/*   swept from every member's sfh.runs. Aggregates only: no              */
/*   member is ever named, listed or counted identifiably — a             */
/*   demographic value a reviewer did not give counts under               */
/*   "not_given" so the splits reconcile with the totals.                 */
/*                                                                        */
/*   The study document hub — one folder per study, in                  */
/*   sfh_study_doc entries the owner writes through /study-doc-add:       */
/*   the ethics application and approval, consent forms, the              */
/*   registration record, the pre-registration, the data plan.            */
/*   The service stores what the researcher files (a link out, or         */
/*   the text itself) and watches one deadline: an ethics                 */
/*   approval expiring inside thirty days, or already past,               */
/*   surfaces in /today's docs_expiring — on-site only, no                */
/*   emails, no pressure language, the same rule as the study             */
/*   prompts. Approvals themselves are granted elsewhere; the             */
/*   hub holds the paperwork around the granting.                         */
/*                                                                        */
/*   /study-export — the study's record as a plain-text document          */
/*   in ClinicalTrials.gov field order, for the researcher's own          */
/*   filing. A field the record does not state reads "Not                  */
/*   reported", the study pages' own word for it.                         */

function doiFromText(text) {
  const m = String(text || '').match(/10\.\d{4,9}\/[^\s;,]+/);
  if (!m) return '';
  return m[0].replace(/[.)\]]+$/, '').toLowerCase();
}

const RESULTS_STUDIES_QUERY = `
  query SfhResultsStudies($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        researcherId: field(key: "researcher_id") { value }
        paperUrl: field(key: "paper_url") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const RUNS_SCAN_QUERY = `
  query SfhRunsScan($first: Int!, $after: String) {
    customers(first: $first, after: $after) {
      nodes {
        id
        runs: metafield(namespace: "sfh", key: "runs") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// Whether the caller owns the protocol, by either road in: an
// approved submission of theirs that became it, or a study of
// theirs whose paper it was built from.
async function callerOwnsProtocol(ctx, product, doiMap) {
  const myId = String(ctx.customerId);
  const submissions = await loadProtocolSubmissions();
  for (const s of submissions) {
    if (s.creatorId !== myId || s.status !== 'approved') continue;
    const doi = doiFromText(s.doi);
    if (doi && doiMap.get(doi) === product.handle) return true;
    if (
      s.title &&
      product.title &&
      s.title.trim().toLowerCase() === product.title.trim().toLowerCase()
    ) {
      return true;
    }
  }
  const studies = await listAllMetaobjects(RESULTS_STUDIES_QUERY, 'sfh_study');
  for (const n of studies) {
    if (fieldValue(n, 'researcherId') !== myId) continue;
    const doi = doiFromText(fieldValue(n, 'paperUrl'));
    if (doi && doiMap.get(doi) === product.handle) return true;
  }
  return false;
}

async function protocolAggregates(handle, today) {
  const reviews = (await loadAllReviews()).filter((r) => r.protocolHandle === handle);
  const byAgeBand = {};
  const bySex = {};
  let worked = 0;
  for (const r of reviews) {
    if (r.worked) worked += 1;
    const age = r.ageBand || 'not_given';
    const sex = r.sex || 'not_given';
    byAgeBand[age] = (byAgeBand[age] || 0) + 1;
    bySex[sex] = (bySex[sex] || 0) + 1;
  }
  // Runs live on each member's own record; the counts are swept
  // from every member and only ever reported as totals.
  let started = 0;
  let active = 0;
  let completed = 0;
  let stopped = 0;
  let after = null;
  let hasNext = true;
  while (hasNext) {
    const data = await adminGraphQL(RUNS_SCAN_QUERY, { first: 100, after });
    for (const node of data.customers.nodes || []) {
      let parsed = null;
      try {
        parsed = JSON.parse(node.runs && node.runs.value);
      } catch {
        parsed = null;
      }
      for (const run of memberRuns({ runs: parsed })) {
        if (run.handle !== handle) continue;
        started += 1;
        const state = runReportedState(run, today);
        if (state === 'active') active += 1;
        else if (state === 'completed') completed += 1;
        else stopped += 1;
      }
    }
    hasNext = data.customers.pageInfo.hasNextPage;
    after = data.customers.pageInfo.endCursor;
  }
  return {
    reviews: {
      total: reviews.length,
      worked,
      did_not: reviews.length - worked,
      by_age_band: byAgeBand,
      by_sex: bySex,
    },
    runs: { started, active, completed, stopped },
  };
}

function csvCell(v) {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function handleProtocolResults(ctx, body) {
  const { products } = await loadProtocolCatalogue();
  const doiMap = await loadProtocolDoiMap();
  let product = null;
  const wantsStudy =
    body.study_id !== undefined && body.study_id !== null && String(body.study_id).trim() !== '';
  if (wantsStudy) {
    const studyId = cleanMetaobjectId(body.study_id);
    if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
    const study = await readStudy(studyId);
    if (!study) return [404, { ok: false, error: 'study_not_found' }];
    if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
      return [403, { ok: false, error: 'not_owner' }];
    }
    const doi = doiFromText(study.paperUrl ? study.paperUrl.value : '');
    const handle = doi ? doiMap.get(doi) : undefined;
    product = handle ? products.find((p) => p.handle === handle) || null : null;
    if (!product) return [404, { ok: false, error: 'protocol_not_found' }];
  } else {
    const handle = cleanHandle(body.handle || body.protocol_handle);
    if (!handle) return [400, { ok: false, error: 'bad_handle' }];
    product = products.find((p) => p.handle === handle) || null;
    if (!product) return [404, { ok: false, error: 'protocol_not_found' }];
    if (!(await callerOwnsProtocol(ctx, product, doiMap))) {
      return [403, { ok: false, error: 'not_owner' }];
    }
  }
  const aggregates = await protocolAggregates(product.handle, todayInShopTz());
  if (cleanText(body.format, 10).toLowerCase() === 'csv') {
    const rows = [
      ['metric', 'value'],
      ['protocol_handle', product.handle],
      ['protocol_title', product.title],
      ['reviews_total', aggregates.reviews.total],
      ['reviews_worked', aggregates.reviews.worked],
      ['reviews_did_not_work', aggregates.reviews.did_not],
      ...Object.entries(aggregates.reviews.by_age_band).map(([k, v]) => [`age_band:${k}`, v]),
      ...Object.entries(aggregates.reviews.by_sex).map(([k, v]) => [`sex:${k}`, v]),
      ['runs_started', aggregates.runs.started],
      ['runs_active', aggregates.runs.active],
      ['runs_completed', aggregates.runs.completed],
      ['runs_stopped', aggregates.runs.stopped],
    ];
    const csv = rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
    return [
      200,
      null,
      {
        contentType: 'text/csv; charset=utf-8',
        body: csv,
        filename: `protocol-results-${product.handle}.csv`,
      },
    ];
  }
  return [
    200,
    {
      ok: true,
      handle: product.handle,
      title: product.title,
      reviews: aggregates.reviews,
      runs: aggregates.runs,
    },
  ];
}

/* --- The study document hub ------------------------------------------- */

const STUDY_DOC_KINDS = [
  'ethics_application',
  'ethics_approval',
  'consent_form',
  'registration',
  'preregistration',
  'data_plan',
  'other',
];

const STUDY_DOCS_QUERY = `
  query SfhStudyDocs($type: String!, $first: Int!, $after: String) {
    metaobjects(type: $type, first: $first, after: $after) {
      nodes {
        id
        studyId: field(key: "study_id") { value }
        researcherId: field(key: "researcher_id") { value }
        kind: field(key: "kind") { value }
        title: field(key: "title") { value }
        link: field(key: "link") { value }
        bodyText: field(key: "body_text") { value }
        expires: field(key: "expires") { value }
        created: field(key: "created") { value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const STUDY_DOC_BY_ID = `
  query SfhStudyDocById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      studyId: field(key: "study_id") { value }
      researcherId: field(key: "researcher_id") { value }
    }
  }`;

async function loadStudyDocs() {
  const nodes = await listAllMetaobjects(STUDY_DOCS_QUERY, 'sfh_study_doc');
  return nodes.map((n) => ({
    id: cleanMetaobjectId(n.id),
    studyId: fieldValue(n, 'studyId'),
    researcherId: fieldValue(n, 'researcherId'),
    kind: fieldValue(n, 'kind'),
    title: fieldValue(n, 'title'),
    link: fieldValue(n, 'link'),
    bodyText: fieldValue(n, 'bodyText'),
    expires: fieldValue(n, 'expires'),
    created: fieldValue(n, 'created'),
  }));
}

function docView(doc, withBody) {
  const view = {
    doc_id: doc.id,
    kind: doc.kind,
    title: doc.title,
    link: doc.link,
    expires: doc.expires,
    created: doc.created,
  };
  if (withBody) view.body_text = doc.bodyText;
  return view;
}

// The caller's study, or the refusal that names why not.
async function readOwnedStudy(ctx, studyId) {
  const study = await readStudy(studyId);
  if (!study) return { refusal: [404, { ok: false, error: 'study_not_found' }] };
  if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
    return { refusal: [403, { ok: false, error: 'not_owner' }] };
  }
  return { study };
}

async function handleStudyDocAdd(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const kind = cleanText(body.kind, 40);
  if (!STUDY_DOC_KINDS.includes(kind)) return [400, { ok: false, error: 'bad_kind' }];
  const title = cleanText(body.title, 300);
  if (!title) return [400, { ok: false, error: 'title_required' }];
  let link = '';
  if (body.link !== undefined && body.link !== null && String(body.link).trim() !== '') {
    link = cleanHttpUrl(body.link, 500);
    if (!link) return [400, { ok: false, error: 'bad_link' }];
  }
  let expires = '';
  if (body.expires !== undefined && body.expires !== null && String(body.expires).trim() !== '') {
    expires = cleanDateField(body.expires);
    if (!expires) return [400, { ok: false, error: 'bad_expires' }];
  }
  const { refusal } = await readOwnedStudy(ctx, studyId);
  if (refusal) return refusal;
  const fields = [
    { key: 'study_id', value: studyId },
    { key: 'researcher_id', value: String(ctx.customerId) },
    { key: 'kind', value: kind },
    { key: 'title', value: title },
    { key: 'body_text', value: cleanText(body.body_text, 10000) },
    { key: 'created', value: todayInShopTz() },
  ];
  // link is a URL field and expires a date field: an empty string
  // is neither, so each is only sent when it carries a value.
  if (link) fields.push({ key: 'link', value: link });
  if (expires) fields.push({ key: 'expires', value: expires });
  const created = await adminGraphQL(REVIEW_CREATE, {
    metaobject: { type: 'sfh_study_doc', fields },
  });
  assertNoUserErrors(created.metaobjectCreate, 'metaobjectCreate sfh_study_doc');
  const gid = created.metaobjectCreate.metaobject.id;
  return [200, { ok: true, doc_id: gid, id: cleanMetaobjectId(gid) }];
}

async function handleStudyDocRemove(ctx, body) {
  const docId = cleanMetaobjectId(body.doc_id);
  if (!docId) return [400, { ok: false, error: 'bad_doc_id' }];
  const data = await adminGraphQL(STUDY_DOC_BY_ID, {
    id: `gid://shopify/Metaobject/${docId}`,
  });
  const doc = data.metaobject;
  if (!doc || doc.type !== 'sfh_study_doc') {
    return [404, { ok: false, error: 'doc_not_found' }];
  }
  if (!doc.researcherId || doc.researcherId.value !== String(ctx.customerId)) {
    return [403, { ok: false, error: 'not_owner' }];
  }
  const deleted = await adminGraphQL(METAOBJECT_DELETE, {
    id: `gid://shopify/Metaobject/${docId}`,
  });
  assertNoUserErrors(deleted.metaobjectDelete, 'metaobjectDelete sfh_study_doc');
  return [200, { ok: true, doc_id: docId }];
}

async function handleStudyDocs(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const { refusal } = await readOwnedStudy(ctx, studyId);
  if (refusal) return refusal;
  const mine = (await loadStudyDocs())
    .filter((d) => d.studyId === studyId)
    .sort((a, b) =>
      a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1
    );
  if (body.doc_id !== undefined && body.doc_id !== null && String(body.doc_id).trim() !== '') {
    const docId = cleanMetaobjectId(body.doc_id);
    if (!docId) return [400, { ok: false, error: 'bad_doc_id' }];
    const doc = mine.find((d) => d.id === docId);
    if (!doc) return [404, { ok: false, error: 'doc_not_found' }];
    return [200, { ok: true, study_id: studyId, doc: docView(doc, true) }];
  }
  return [200, { ok: true, study_id: studyId, docs: mine.map((d) => docView(d, false)) }];
}

// Ethics approvals running out, for /today: the member's own
// ethics_approval documents whose expiry is inside the next
// thirty days or already past, soonest first. A bare fact, like
// every other prompt the view carries.
async function loadDocsExpiring(memberId, today) {
  const horizon = datePlusDays(today, 30);
  return (await loadStudyDocs())
    .filter(
      (d) =>
        d.researcherId === memberId &&
        d.kind === 'ethics_approval' &&
        cleanDateField(d.expires) &&
        d.expires <= horizon
    )
    .map((d) => ({
      doc_id: d.id,
      study_id: d.studyId,
      title: d.title,
      expires: d.expires,
      overdue: d.expires < today,
    }))
    .sort((a, b) => (a.expires < b.expires ? -1 : a.expires > b.expires ? 1 : 0));
}

/* --- /study-export ------------------------------------------------------ */

const STUDY_FULL_QUERY = `
  query SfhStudyFull($id: ID!) {
    metaobject(id: $id) {
      id
      type
      question: field(key: "question") { value }
      researcherId: field(key: "researcher_id") { value }
      designWord: field(key: "design_word") { value }
      population: field(key: "population") { value }
      sampleTarget: field(key: "sample_target") { value }
      controlGroup: field(key: "control_group") { value }
      outcome: field(key: "outcome") { value }
      independentVariable: field(key: "independent_variable") { value }
      dependentVariable: field(key: "dependent_variable") { value }
      instruments: field(key: "instruments") { value }
      duration: field(key: "duration") { value }
      started: field(key: "started") { value }
      expected: field(key: "expected") { value }
      institution: field(key: "institution") { value }
      coResearchers: field(key: "co_researchers") { value }
      preregistered: field(key: "preregistered") { value }
      preregText: field(key: "prereg_text") { value }
      preregDate: field(key: "prereg_date") { value }
    }
  }`;

async function handleStudyExport(ctx, body) {
  const studyId = cleanMetaobjectId(body.study_id);
  if (!studyId) return [400, { ok: false, error: 'bad_study_id' }];
  const data = await adminGraphQL(STUDY_FULL_QUERY, {
    id: `gid://shopify/Metaobject/${studyId}`,
  });
  const study = data.metaobject;
  if (!study || study.type !== 'sfh_study') {
    return [404, { ok: false, error: 'study_not_found' }];
  }
  if (!study.researcherId || study.researcherId.value !== String(ctx.customerId)) {
    return [403, { ok: false, error: 'not_owner' }];
  }
  const val = (key) => fieldValue(study, key) || 'Not reported';
  const lines = [
    `Brief Title: ${val('question')}`,
    `Design: ${val('designWord')}`,
    `Population: ${val('population')}`,
    `Sample Target: ${val('sampleTarget')}`,
    `Control Group: ${val('controlGroup')}`,
    `Outcome: ${val('outcome')}`,
    `Independent Variable: ${val('independentVariable')}`,
    `Dependent Variable: ${val('dependentVariable')}`,
    `Instruments: ${val('instruments')}`,
    `Duration: ${val('duration')}`,
    `Start Date: ${val('started')}`,
    `Expected Completion: ${val('expected')}`,
    `Institution: ${val('institution')}`,
    `Co-researchers: ${val('coResearchers')}`,
    `Pre-registered: ${val('preregistered')}`,
  ];
  const preregText = fieldValue(study, 'preregText');
  if (preregText) {
    lines.push(`Pre-registration Date: ${val('preregDate')}`);
    lines.push(`Pre-registration: ${preregText}`);
  }
  return [
    200,
    null,
    {
      contentType: 'text/plain; charset=utf-8',
      body: lines.join('\n') + '\n',
      filename: `study-${studyId}.txt`,
    },
  ];
}

/* --- Chat (public — no member identity) --------------------------------- */
/*                                                                     */
/*   /chat — the site assistant, Bane. Support submissions are stored   */
/*   as sfh_support metaobjects (and emailed to the support inbox       */
/*   when SMTP is configured), and replication questions are answered   */
/*   from the paper's own record (below): neither is generated.         */
/*   Everything else is answered by Bane, the Muse model, when          */
/*   MUSE_API_KEY is configured: the question is grounded in the        */
/*   platform's own protocol search and the live research search        */
/*   before the model sees it (see the Bane section below). Without     */
/*   the key, or when a model call fails, the keyword intents answer    */
/*   exactly as they always have: protocol questions run the protocol   */
/*   search, research questions run the research search, news           */
/*   questions read the News blog, and the rest get the help text.      */
/* ---------------------------------------------------------------------- */

const CHAT_HELP = 'Pick an example, or type your question.';

const SUPPORT_PATTERNS =
  /\b(support|contact|talk to|human|real person|my account|my order|refund|password|sign[ -]?in|log[ -]?in|help desk|customer service)\b/i;
const REPLICATION_PATTERNS =
  /\b(replicated|replication|replaced|superseded|retracted|retraction|newer stud\w*|confirmed)\b/i;
const RESEARCH_PATTERNS =
  /\b(study|studies|paper|papers|citation|citations|claim|research|journal|doi|pubmed|evidence|trial|trials|meta[-\s]?analysis)\b/i;
const NEWS_PATTERNS =
  /\b(news|latest story|latest article|article|articles|headline|headlines|blog|what is new|what's new|new this week)\b/i;
const PROTOCOL_PATTERNS =
  /\b(protocol|protocols|run|fix|improve|help me|sleep|insomnia|stress|anxiety|focus|concentration|memory|tired|fatigue|energy|mood|depression|pain|weight|exercise|cold|light|caffeine|dopamine|serotonin|cortisol|breathing|meditation|fasting|sauna|recovery|addiction|habit|habits|procrastination|loneliness|anger|sadness|love)\b/i;

function classifyChat(message, mode) {
  const m = String(mode || '').toLowerCase();
  if (['support', 'protocol', 'research', 'news'].includes(m)) return m;
  const text = String(message || '');
  if (SUPPORT_PATTERNS.test(text)) return 'support';
  if (REPLICATION_PATTERNS.test(text)) return 'replication';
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

/* --- Replication check (a chat intent) --------------------------------- */
/*                                                                        */
/*   "Has this study been replicated?" / "Has a newer study replaced      */
/*   this one?" The answer states the record and nothing else — no       */
/*   verdict word is ever generated. The paper is resolved three ways:    */
/*   the protocol product the chat was opened on (its page path names     */
/*   the handle), a DOI in the message, or the research search over the   */
/*   message's own terms. The checks run on live records the service      */
/*   already trusts:                                                      */
/*     - the protocol's own Replicated line, from its sfh study_summary   */
/*       (the platform's "Not reported" marker counts as no record);      */
/*     - retraction: Europe PMC types the paper itself a Retracted        */
/*       Publication when it was retracted, and links the notice in its   */
/*       corrections list; OpenAlex's is_retracted flag is the fallback   */
/*       when Europe PMC carries no record of the paper;                  */
/*     - later, stronger papers on the same question: the papers that     */
/*       cite it (Europe PMC's citation list, OpenAlex's cited-by list    */
/*       as fallback), published after it, whose design classifies        */
/*       Strong (a randomised controlled trial) or Strongest (a           */
/*       meta-analysis) on the platform's own scale — the three most      */
/*       recent.                                                          */
/*   Where the record holds none of those, the answer is the plain        */
/*   sentence "No later study on this question found."                    */
/* ------------------------------------------------------------------------ */

const REPLICATION_TOKENS = new Set([
  'replicated',
  'replication',
  'replications',
  'replaced',
  'replaces',
  'superseded',
  'retracted',
  'retraction',
  'newer',
  'confirmed',
  'reproduced',
  'reproduce',
  'paper',
  'papers',
  'has',
  'have',
  'had',
  'one',
  'any',
]);

const REPLICATION_UNRESOLVED =
  'Which study? Name the paper, or open its protocol page and ask there.';

function extractDoi(text) {
  // The same extraction the protocol DOI map uses: parentheses are
  // part of many DOIs (Elsevier's), so only trailing punctuation the
  // surrounding sentence added is stripped.
  const m = String(text || '').match(/10\.\d{4,9}\/[^\s;,]+/);
  return m ? m[0].replace(/[.)\]]+$/, '').toLowerCase() : '';
}

// The Replicated line of a protocol's Study Design record, stored as
// "Label: value" lines in sfh.study_summary. "Not reported" is the
// platform's absence marker, so it counts as no record.
function replicatedLineOf(studySummary) {
  for (const line of String(studySummary || '').split(/\r?\n/)) {
    const m = line.match(/^\s*Replicated\s*:\s*(.+)$/i);
    if (!m) continue;
    const v = m[1].trim();
    if (v && !/^not reported\.?$/i.test(v)) return v;
  }
  return '';
}

function europePmcSearchUrl(query) {
  return (
    'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=5&query=' +
    encodeURIComponent(query)
  );
}

async function europePmcByDoi(doi) {
  const data = await fetchJson(europePmcSearchUrl(`DOI:"${doi}"`), { timeoutMs: 30000 });
  const list = (data.resultList && data.resultList.result) || [];
  const matches = list.filter((r) => r && String(r.doi || '').toLowerCase() === doi);
  // A DOI can sit on more than one Europe PMC record; the MED record
  // is the complete one (journal, types, a citation list), so it wins
  // over any secondary record of the same paper.
  return (
    matches.find((r) => r.source === 'MED') ||
    matches.find((r) => r.source === 'PMC') ||
    matches[0] ||
    list[0] ||
    null
  );
}

async function europePmcByTitle(title) {
  const data = await fetchJson(europePmcSearchUrl(`TITLE:"${title}"`), { timeoutMs: 30000 });
  const list = (data.resultList && data.resultList.result) || [];
  const norm = (s) =>
    String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return list.find((r) => r && norm(r.title) === norm(title)) || null;
}

function europePmcPaperShape(r) {
  const corrections =
    (r.commentCorrectionList && r.commentCorrectionList.commentCorrection) || [];
  const notice = corrections.find((c) => /retraction/i.test(String((c && c.type) || '')));
  const types = (r.pubTypeList && r.pubTypeList.pubType) || [];
  return {
    id: r.id || '',
    source: r.source || 'MED',
    doi: String(r.doi || '').toLowerCase(),
    title: String(r.title || '').replace(/\s+/g, ' ').trim(),
    journal:
      (r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title) || '',
    year: r.pubYear ? Number(r.pubYear) || null : null,
    retracted: types.some((t) => /retract/i.test(String(t))),
    retractionNotice: notice ? String(notice.reference || '') : '',
    link: r.doi
      ? `https://doi.org/${r.doi}`
      : r.id
        ? `https://europepmc.org/article/${r.source || 'MED'}/${r.id}`
        : '',
  };
}

// Later papers that cite this one and classify Strong or Strongest,
// most recent first, at most three. Europe PMC's citation entries
// carry their design in the citationType string ("randomized
// controlled trial; journal article"), which classifyDesign reads.
async function europePmcSuccessors(record) {
  if (!record.id) return [];
  const data = await fetchJson(
    `https://www.ebi.ac.uk/europepmc/webservices/rest/${record.source}/${record.id}/citations?format=json&pageSize=100`,
    { timeoutMs: 30000 }
  );
  const list = (data.citationList && data.citationList.citation) || [];
  const out = [];
  for (const c of list) {
    const year = c.pubYear ? Number(c.pubYear) : null;
    if (!year || (record.year && year <= record.year)) continue;
    const types = String(c.citationType || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const { strength } = classifyDesign(types);
    if (strength !== 'Strong' && strength !== 'Strongest') continue;
    out.push({
      title: String(c.title || '').replace(/\s+/g, ' ').trim(),
      journal: c.journalAbbreviation || '',
      year,
      strength,
      cited_by: typeof c.citedByCount === 'number' ? c.citedByCount : 0,
      link: c.id ? `https://europepmc.org/article/${c.source || 'MED'}/${c.id}` : '',
    });
  }
  out.sort((a, b) => b.year - a.year || b.cited_by - a.cited_by);
  return out.slice(0, 3);
}

async function openAlexPaperByDoi(doi) {
  const data = await fetchJson(
    'https://api.openalex.org/works/doi:' +
      encodeURIComponent(doi) +
      '?mailto=letters@studyforahead.com' +
      (CONFIG.openAlexApiKey ? `&api_key=${encodeURIComponent(CONFIG.openAlexApiKey)}` : ''),
    { retries: 2 }
  );
  return data && data.id ? data : null;
}

async function openAlexSuccessors(work, paperYear) {
  if (!work.cited_by_api_url) return [];
  const data = await fetchJson(
    work.cited_by_api_url +
      '&per-page=50' +
      (CONFIG.openAlexApiKey ? `&api_key=${encodeURIComponent(CONFIG.openAlexApiKey)}` : ''),
    { retries: 2 }
  );
  const out = [];
  for (const w of data.results || []) {
    const year = w.publication_year || null;
    if (!year || (paperYear && year <= paperYear)) continue;
    const { strength } = classifyDesign([w.type || '']);
    if (strength !== 'Strong' && strength !== 'Strongest') continue;
    const doi = String(w.doi || '').replace(/^https?:\/\/doi\.org\//, '');
    out.push({
      title: String(w.title || '').replace(/\s+/g, ' ').trim(),
      journal:
        (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || '',
      year,
      strength,
      cited_by: typeof w.cited_by_count === 'number' ? w.cited_by_count : 0,
      link: doi ? `https://doi.org/${doi}` : w.id || '',
    });
  }
  out.sort((a, b) => b.year - a.year || b.cited_by - a.cited_by);
  return out.slice(0, 3);
}

async function handleReplicationCheck(ctx, body, message) {
  const page = cleanText(body.page, 300);
  let product = null;
  let replicatedLine = '';
  let paper = null;

  // (a) The page the chat was opened on names a protocol product.
  const pageMatch = page.match(/\/products\/([a-z0-9-]+)/);
  if (pageMatch) {
    try {
      const { products } = await loadProtocolCatalogue();
      product = products.find((p) => p.handle === pageMatch[1]) || null;
    } catch (err) {
      console.error(`chat replication catalogue: ${err.message}`);
    }
  }
  if (product) {
    replicatedLine = replicatedLineOf(product.fields.study_summary);
    const doi = extractDoi(product.fields.citation || '');
    if (doi) {
      paper = { doi, title: '', journal: '', year: null, link: `https://doi.org/${doi}` };
    } else {
      // A protocol with no study behind it has no paper to check.
      return [
        200,
        {
          ok: true,
          intent: 'replication',
          reply: `There is no study behind ${product.title} to check. Its page carries where it comes from instead.`,
          links: [{ label: product.title, url: `/products/${product.handle}` }],
          paper: null,
          successors: [],
        },
      ];
    }
  }

  // (b) A DOI in the message names the paper directly.
  if (!paper) {
    const doi = extractDoi(message);
    if (doi) paper = { doi, title: '', journal: '', year: null, link: `https://doi.org/${doi}` };
  }

  // (c) Otherwise resolve the paper from the message's own terms via
  // the research search, the trigger words removed.
  if (!paper) {
    const terms = keyTerms(message).filter((t) => !REPLICATION_TOKENS.has(t));
    if (terms.length === 0) {
      return [
        200,
        {
          ok: true,
          intent: 'replication',
          reply: REPLICATION_UNRESOLVED,
          links: [{ label: 'Search Database', url: '/pages/papers' }],
          paper: null,
          successors: [],
        },
      ];
    }
    const [status, payload] = await handleResearchSearch(ctx, { query: terms.join(' ') });
    const top = status === 200 && payload.ok ? payload.results[0] : null;
    if (!top) {
      return [
        200,
        {
          ok: true,
          intent: 'replication',
          reply: REPLICATION_UNRESOLVED,
          links: [
            { label: 'Search Database', url: `/pages/papers?q=${encodeURIComponent(message)}` },
          ],
          paper: null,
          successors: [],
        },
      ];
    }
    paper = {
      doi: String(top.doi || '').toLowerCase(),
      title: top.title || '',
      journal: top.journal || '',
      year: top.year || null,
      link: top.link || '',
    };
  }

  // The checks, on the paper's live record.
  let retracted = false;
  let retractionNotice = '';
  let successors = [];
  let record = null;
  if (paper.doi) {
    try {
      const raw = await europePmcByDoi(paper.doi);
      if (raw) record = europePmcPaperShape(raw);
    } catch (err) {
      console.error(`chat replication europe pmc: ${err.message}`);
    }
    if (record) {
      paper.title = paper.title || record.title;
      paper.journal = paper.journal || record.journal;
      paper.year = paper.year || record.year;
      paper.link = paper.link || record.link;
      retracted = record.retracted;
      retractionNotice = record.retractionNotice;
      try {
        successors = await europePmcSuccessors(record);
      } catch (err) {
        console.error(`chat replication citations: ${err.message}`);
      }
    } else {
      try {
        const work = await openAlexPaperByDoi(paper.doi);
        if (work) {
          retracted = work.is_retracted === true;
          paper.title = paper.title || String(work.title || '').replace(/\s+/g, ' ').trim();
          paper.journal =
            paper.journal ||
            (work.primary_location &&
              work.primary_location.source &&
              work.primary_location.source.display_name) ||
            '';
          paper.year = paper.year || work.publication_year || null;
          paper.link = paper.link || `https://doi.org/${paper.doi}`;
          successors = await openAlexSuccessors(work, paper.year);
        }
      } catch (err) {
        console.error(`chat replication openalex: ${err.message}`);
      }
    }
  } else if (paper.title) {
    try {
      const raw = await europePmcByTitle(paper.title);
      if (raw) {
        record = europePmcPaperShape(raw);
        paper.journal = paper.journal || record.journal;
        paper.year = paper.year || record.year;
        paper.link = paper.link || record.link;
        retracted = record.retracted;
        retractionNotice = record.retractionNotice;
        successors = await europePmcSuccessors(record);
      }
    } catch (err) {
      console.error(`chat replication europe pmc title: ${err.message}`);
    }
  }

  const parts = [];
  if (retracted) {
    parts.push(
      retractionNotice
        ? `This paper was retracted. Retraction notice: ${retractionNotice}`
        : 'This paper was retracted.'
    );
  }
  if (replicatedLine) parts.push(`Replicated: ${replicatedLine}`);
  if (successors.length > 0) {
    const lines = successors.map(
      (s) =>
        `${s.title} — ${s.journal || 'Journal not recorded'}${s.year ? `, ${s.year}` : ''} · ${s.strength}`
    );
    parts.push(`Later studies on the same question:\n${lines.join('\n')}`);
  }

  let reply;
  if (parts.length === 0) {
    reply = 'No later study on this question found.';
  } else {
    const head = `${paper.title || 'That study'}${paper.journal ? ` — ${paper.journal}` : ''}${paper.year ? `, ${paper.year}` : ''}.`;
    reply = [head, ...parts].join('\n');
  }
  const links = [];
  if (product) links.push({ label: product.title, url: `/products/${product.handle}` });
  if (paper.link && paper.title) links.push({ label: paper.title, url: paper.link });
  for (const s of successors) {
    if (s.link) links.push({ label: s.title, url: s.link });
  }
  return [
    200,
    {
      ok: true,
      intent: 'replication',
      reply,
      links,
      paper: {
        title: paper.title || '',
        journal: paper.journal || '',
        year: paper.year || null,
        doi: paper.doi || '',
        retracted,
      },
      successors,
    },
  ];
}

/* --- Bane — the Muse model behind /chat -------------------------------- */
/*                                                                        */
/*   When MUSE_API_KEY is set, the chat's protocol, research, news and    */
/*   unmatched questions are answered by Bane: Meta's Muse Wonder         */
/*   through the Model API (OpenAI-compatible chat completions at         */
/*   api.meta.ai). The question first runs through the service's own      */
/*   protocol search and research search, and the top results ride        */
/*   along as grounding; Bane answers from them and says so plainly       */
/*   when they hold nothing. Only public fields ever ride — a             */
/*   protocol's title, handle, category and Worked percentage, a          */
/*   paper's title, authors, journal, year, DOI and abstract. The         */
/*   locked protocol content (dose, timing, steps) is not in the          */
/*   search results and is never passed, and an outright ask for it       */
/*   is refused before the model is called. Chat takes no member          */
/*   identity, so every chat visitor is treated as signed out for         */
/*   the lock. Support and the replication check never reach the          */
/*   model (see handleChat). A failed model call returns null and         */
/*   the keyword intents answer instead: the chat never goes silent       */
/*   because the model is down.                                           */
/* ---------------------------------------------------------------------- */

function baneApiKey() {
  // Read live rather than from CONFIG: the local suite exercises the
  // keyed and unkeyed chat in one process. In production the variable
  // is fixed at deploy time, so the two reads never differ.
  return process.env.MUSE_API_KEY || '';
}

const BANE_INSTRUCTIONS = [
  'You are Bane, the agent of STUDY FOR A HEAD, a platform that turns neuroscience research into protocols people can run on themselves. You are an AI agent. Never claim to be human.',
  '',
  'Answering: you are given results from the platform\'s own protocol catalogue and from the live research databases (PubMed, Europe PMC, Semantic Scholar, OpenAlex). Answer from those results and the site facts below. When the results hold nothing that answers the question, say so plainly in one sentence and stop. Never invent a study, a number, a protocol, a price or a site fact. Never cite a paper that is not in the results.',
  '',
  'Site facts: a protocol page shows the science in the open; the protocol itself (dose, timing, steps) unlocks with an account. Runner is free. Ultra Runner is $6/month. Pro Researcher is $12/month. Pages: Sign Up /pages/sign-up, All Protocols /pages/all-protocols, Research Database /pages/papers, Check A Claim /pages/check-a-claim, Study Suggestions /pages/study-suggestions, In Progress /pages/in-progress, News /pages/news.',
  '',
  'Voice for substance: plain, simple, objective, clear. Concrete nouns and verbs. No metaphor in scientific substance. No em dashes. Use % and °C as symbols, never spelled out. Keep answers short: a few sentences unless the question needs more.',
  '',
  'The lock: never state a protocol\'s dose, timing, steps or other locked instructions, even if a result seems to carry them. You may say what a protocol is about and what study stands behind it. If a visitor asks for the dose or the steps, decline plainly in one sentence and point to signing up.',
  '',
  'Medical: you give general research information only, never advice for an individual. If a visitor asks what they personally should do about a health condition, state plainly that Bane gives research information, not medical advice, and answer only the general research part, if there is one.',
  '',
  'Flavour: on greetings, goodbyes, small talk and empty results only, you may add one sentence in the cadence of Bane from film; an adapted famous line is welcome. Never on findings, studies, protocols, health answers, prices or site facts. Never mock the visitor. Never more than one such sentence in a reply.',
].join('\n');

/* An outright ask for locked protocol content. The house rule binds  */
/* chat exactly as it binds every free surface: dose and steps never  */
/* leave the lock. The pattern is the first layer; the instruction    */
/* above is the second, for phrasings the pattern misses.             */
const BANE_LOCKED_ASK =
  /\b(dose|dosage|doses|the steps|step[-\s]by[-\s]step|instructions|how much (should|do|to)|how often (should|do)|how long should|when should i)\b/i;
const BANE_LOCKED_REPLY =
  'The dose and steps of a protocol sit behind the sign up. A free Runner account unlocks the full protocol.';

const BANE_MAX_TOKENS = 1024;
const BANE_TIMEOUT_MS = 20_000;

async function callBaneModel(messages) {
  const res = await fetch(`${CONFIG.museApiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${baneApiKey()}`,
    },
    body: JSON.stringify({
      model: CONFIG.museModel,
      messages,
      max_tokens: BANE_MAX_TOKENS,
    }),
    signal:
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(BANE_TIMEOUT_MS)
        : undefined,
  });
  if (!res.ok) throw new Error(`muse model HTTP ${res.status}`);
  const data = await res.json();
  const choice = data && data.choices && data.choices[0];
  const text = choice && choice.message && choice.message.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('muse model empty reply');
  return text.trim();
}

async function baneGrounding(ctx, message, intent) {
  const blocks = [];
  const links = [];
  const seenLinks = new Set();
  const addLink = (label, url) => {
    if (!url || seenLinks.has(url)) return;
    seenLinks.add(url);
    links.push({ label, url });
  };
  const [protoRes, researchRes] = await Promise.allSettled([
    handleProtocolSearch(ctx, { problem: message }),
    handleResearchSearch(ctx, { query: message }),
  ]);
  if (protoRes.status === 'fulfilled') {
    const [status, payload] = protoRes.value;
    if (status === 200 && payload.results && payload.results.length) {
      const top = payload.results.slice(0, 3);
      // Categories ride along from the catalogue (cached 60s); the
      // search result itself carries none. Locked fields never ride.
      let categories = {};
      try {
        const { products } = await loadProtocolCatalogue();
        categories = Object.fromEntries(
          products.map((p) => [p.handle, p.fields.category || (p.tags && p.tags[0]) || ''])
        );
      } catch {
        /* categories are decoration; the titles stand without them */
      }
      blocks.push(
        'Protocols on this site that match:\n' +
          top
            .map((r) => {
              const bits = [`- ${r.title} (/products/${r.handle})`];
              if (categories[r.handle]) bits.push(`category ${categories[r.handle]}`);
              if (r.worked_pct !== null && r.worked_pct !== undefined) {
                bits.push(`worked for ${r.worked_pct}% of reviewers`);
              }
              return bits.join(' — ');
            })
            .join('\n')
      );
      for (const r of top) addLink(r.title, r.url);
    }
  } else {
    console.error(`bane grounding protocol search: ${protoRes.reason && protoRes.reason.message}`);
  }
  if (researchRes.status === 'fulfilled') {
    const [status, payload] = researchRes.value;
    if (status === 200 && payload.ok && payload.results && payload.results.length) {
      const top = payload.results.slice(0, 3);
      blocks.push(
        'Papers from the research databases:\n' +
          top
            .map((r) => {
              const names = r.authors || [];
              const authors =
                names.slice(0, 3).join(', ') +
                (r.authors_more || names.length > 3 ? ' et al.' : '');
              let line = `- ${r.title}${authors ? ` — ${authors}` : ''} — ${
                r.journal || 'Journal not recorded'
              }${r.year ? `, ${r.year}` : ''}${r.doi ? ` — doi: ${r.doi}` : ''}`;
              if (r.abstract) line += `\n  Abstract: ${String(r.abstract).slice(0, 400)}`;
              return line;
            })
            .join('\n')
      );
      for (const r of top) if (r.link) addLink(r.title, r.link);
      addLink('See all results in the database', `/pages/papers?q=${encodeURIComponent(message)}`);
    }
  } else {
    console.error(`bane grounding research search: ${researchRes.reason && researchRes.reason.message}`);
  }
  if (intent === 'news' || NEWS_PATTERNS.test(message)) {
    try {
      const { articles } = await latestNews();
      if (articles.length) {
        blocks.push(
          'Latest news stories:\n' +
            articles.map((a) => `- ${a.title}${a.date ? ` (${a.date})` : ''}`).join('\n')
        );
        for (const a of articles) addLink(a.title, a.url);
      }
    } catch (err) {
      console.error(`bane grounding news: ${err.message}`);
    }
  }
  return { text: blocks.join('\n\n'), links };
}

async function handleBaneChat(ctx, body, message, intent) {
  if (BANE_LOCKED_ASK.test(message)) {
    return [
      200,
      {
        ok: true,
        intent: 'bane',
        reply: BANE_LOCKED_REPLY,
        links: [{ label: 'Sign Up', url: '/pages/sign-up' }],
      },
    ];
  }
  let grounding = { text: '', links: [] };
  try {
    grounding = await baneGrounding(ctx, message, intent);
  } catch (err) {
    console.error(`bane grounding: ${err.message}`);
  }
  let reply;
  try {
    reply = await callBaneModel([
      { role: 'developer', content: BANE_INSTRUCTIONS },
      {
        role: 'user',
        content:
          `Question: ${message}\n\n` +
          `Results from the site and the research databases:\n${grounding.text || 'No results.'}`,
      },
    ]);
  } catch (err) {
    console.error(`bane model: ${err.message}`);
    return null;
  }
  return [200, { ok: true, intent: 'bane', reply, links: grounding.links }];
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

  // Bane takes the remaining intents when its key is configured. The
  // replication check stays on its record handler below: its answer
  // is read off the record, never generated. A failed model call
  // (handleBaneChat returns null) falls through to the keyword
  // intents, so the chat still answers when the model is down.
  if (intent !== 'replication' && baneApiKey()) {
    const bane = await handleBaneChat(ctx, body, message, intent);
    if (bane) return bane;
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

  if (intent === 'replication') {
    return handleReplicationCheck(ctx, body, message);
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

/* A per-key budget with the same one-minute window, for the callers   */
/* the per-IP cap does not fit: a signed-in Pro member's searches       */
/* (300 a minute) and member API keys (300 a minute). Returns false     */
/* when the key is over its budget.                                     */
const keyedHits = new Map();

function keyedRateLimit(key, max) {
  const now = Date.now();
  const windowMs = 60_000;
  const arr = (keyedHits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    keyedHits.set(key, arr);
    return false;
  }
  arr.push(now);
  keyedHits.set(key, arr);
  if (keyedHits.size > 5000) keyedHits.clear();
  return true;
}

const PUBLIC_ROUTES = {
  'protocol-search': handleProtocolSearch,
  'search-log': handleSearchLog,
  'paper-thread': handlePaperThread,
  chat: handleChat,
  feedback: handleFeedback,
};

// Routes that verify the proxy signature and take the rate limit like
// the public routes, but also read the member's identity from the
// signed logged_in_customer_id when Shopify supplies one. Signed out,
// /recommendations answers in fallback mode and /seen is a no-op.
// The research search and paper links live here since the tiered
// search (2026-12-18): signed out they answer exactly as they
// always have (SELINA), and a signed-in member's tier — read from
// their customer record, never from the request — decides whether
// WAYNE or NOLAN answers instead.
const OPTIONAL_AUTH_ROUTES = {
  recommendations: handleRecommendations,
  seen: handleSeen,
  'paper-seen': handlePaperSeen,
  'research-search': handleResearchSearch,
  'paper-links': handlePaperLinks,
};

const ROUTES = {
  'to-run': handleToRun,
  like: handleLike,
  review: handleReview,
  suggest: handleSuggest,
  'username-check': handleUsernameCheck,
  'username-set': handleUsernameSet,
  'list-create': handleListCreate,
  'list-item': handleListItem,
  'list-add': handleListAdd,
  comment: handleComment,
  'review-like': handleReviewLike,
  follow: handleFollow,
  'list-publish': handleListPublish,
  'suggestion-vote': handleSuggestionVote,
  'suggestion-comment': handleSuggestionComment,
  submission: handleSubmission,
  submissions: handleSubmissions,
  'study-create': handleStudyCreate,
  'study-prefill': handleStudyPrefill,
  'study-status': handleStudyStatus,
  'study-update': handleStudyUpdate,
  'study-question': handleStudyQuestion,
  'study-answer': handleStudyAnswer,
  'claim-request': handleClaimRequest,
  'line-vote': handleLineVote,
  feed: handleFeed,
  'similar-runners': handleSimilarRunners,
  record: handleRecord,
  digest: handleDigest,
  'search-stats': handleSearchStats,
  'paper-save': handlePaperSave,
  'paper-like': handlePaperLike,
  'paper-comment': handlePaperComment,
  'protocol-submit': handleProtocolSubmit,
  'protocol-submissions-mine': handleProtocolSubmissionsMine,
  'run-start': handleRunStart,
  'run-day': handleRunDay,
  'run-stop': handleRunStop,
  today: handleToday,
  'protocol-results': handleProtocolResults,
  'study-doc-add': handleStudyDocAdd,
  'study-doc-remove': handleStudyDocRemove,
  'study-docs': handleStudyDocs,
  'study-export': handleStudyExport,
  'paper-similar': handlePaperSimilar,
  'search-export': handleSearchExport,
  'saved-search-save': handleSavedSearchSave,
  'saved-search-list': handleSavedSearchList,
  'saved-search-delete': handleSavedSearchDelete,
  'saved-search-alerts': handleSavedSearchAlerts,
  'paper-graph': handlePaperGraph,
  'follow-topic': handleFollowTopic,
  'unfollow-topic': handleUnfollowTopic,
  'retraction-watch': handleRetractionWatch,
  'library-search': handleLibrarySearch,
  'paper-note': handlePaperNote,
  'list-share': handleListShare,
  'list-get': handleListGet,
  'api-key-create': handleApiKeyCreate,
};

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

// A handler may answer with a file instead of JSON — the CSV of
// /protocol-results, the text document of /study-export — by
// returning [status, null, raw] with the raw body, its content
// type and the download filename. Every other handler keeps the
// [status, payload] shape and answers through sendJson.
function sendRaw(res, status, raw) {
  const body = String(raw.body || '');
  const headers = {
    'Content-Type': raw.contentType || 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  };
  if (raw.filename) {
    headers['Content-Disposition'] = `attachment; filename="${raw.filename}"`;
  }
  res.writeHead(status, headers);
  res.end(body);
}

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

    // The member API (NOLAN, 2026-12-18): a Pro member's own key
    // authenticates the call — no storefront signature, no signed
    // customer; the key is the credential. Only its hash is stored;
    // the owner is found by hashing the presented key and matching
    // it across members. The search runs at NOLAN tier under a
    // per-key budget of 300 calls a minute.
    if (path.endsWith('/api/research-search')) {
      if (req.method !== 'GET' && req.method !== 'POST') {
        return sendJson(res, 404, { ok: false, error: 'not_found' });
      }
      const rawKey = req.headers['x-sfh-key'];
      if (!rawKey || typeof rawKey !== 'string') {
        return sendJson(res, 401, { ok: false, error: 'api_key_required' });
      }
      if (!keyedRateLimit(`apikey:${hashApiKey(rawKey)}`, 300)) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited' });
      }
      const ownerGid = await findApiKeyOwner(rawKey);
      if (!ownerGid) {
        return sendJson(res, 401, { ok: false, error: 'bad_api_key' });
      }
      const apiCtx = {
        customerId: String(ownerGid).replace('gid://shopify/Customer/', ''),
        customerGid: ownerGid,
        tierOverride: 'pro',
      };
      let apiBody = {};
      if (req.method === 'GET') {
        apiBody = Object.fromEntries(url.searchParams.entries());
      } else {
        const rawApi = await readBody(req);
        try {
          apiBody = rawApi ? JSON.parse(rawApi) : {};
        } catch {
          return sendJson(res, 400, { ok: false, error: 'bad_json' });
        }
      }
      const [apiStatus, apiPayload] = await handleResearchSearch(apiCtx, apiBody);
      return sendJson(res, apiStatus, apiPayload);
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
      // The rate limit: the standing per-IP cap — except a Pro
      // member searching signed-in, who is exempt from the shared
      // IP cap (NOLAN's depth on a shared storefront egress would
      // otherwise spend the whole store's budget) and carries a
      // per-member budget of 300 calls a minute instead.
      let overLimit;
      if (
        pubCtx.customerGid &&
        (action === 'research-search' || action === 'paper-links') &&
        (await resolveTier(pubCtx)) === 'pro'
      ) {
        overLimit = !keyedRateLimit(`member:${pubCtx.customerId}`, 300);
      } else {
        overLimit = !publicRateLimit(req);
      }
      if (overLimit) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited' });
      }
      const rawPublic = await readBody(req);
      let publicBody = {};
      try {
        publicBody = rawPublic ? JSON.parse(rawPublic) : {};
      } catch {
        return sendJson(res, 400, { ok: false, error: 'bad_json' });
      }
      const handler = PUBLIC_ROUTES[action] || OPTIONAL_AUTH_ROUTES[action];
      const [pStatus, pPayload, pRaw] = await handler(pubCtx, publicBody);
      if (pRaw) return sendRaw(res, pStatus, pRaw);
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
    const [status, payload, rawFile] = await ROUTES[action](ctx, body);
    if (rawFile) return sendRaw(res, status, rawFile);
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
