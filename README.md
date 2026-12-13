# SFH Member Service

The write half of the STUDY FOR A HEAD protocol platform. Shopify themes can
read member data but cannot write it, so the member actions — Track a run,
To run, Like, Write a review, member lists — are posted to this small
service, which writes them into Shopify's own data layer through the Admin
GraphQL API. Reviews are open to every signed-in member right away: there is
no tracking gate, and reviews carry no days count (changed 2026-12-13: the
review form no longer asks for days, and the service neither requires,
validates nor stores one). Tracking came back the same day as a log only —
`/track` records a member's runs, and it gates nothing.

No dependencies. Node 18 or newer. One file: `server.js`.

## How a write flows

```
Member clicks "To run" on a protocol page
  -> browser POSTs to https://ivzvbc-7g.myshopify.com/apps/sfh-member/to-run
     (a Shopify App Proxy address on the shop's own domain)
  -> Shopify checks the member is signed in, adds logged_in_customer_id,
     signs the request with the app secret, and forwards it to this service
  -> this service verifies the signature, takes the member's identity ONLY
     from logged_in_customer_id (never from the request body), and writes
     to Shopify via the Admin API
  -> the theme re-reads the stored data on the next page load and renders
     the member's real state (on the to-run list, like count, reviews)
```

Because identity comes from Shopify's signed parameters, a member can only
ever write their own lists, likes and reviews.

## Endpoint contract (what the theme calls)

All endpoints are `POST` with a JSON body, reached through the app proxy
path `/apps/sfh-member/<endpoint>`. All return JSON. Success: `{ "ok": true, ... }`.
Failure: `{ "ok": false, "error": "<code>" }` with a matching HTTP status.

| Endpoint | Body | Writes | Returns |
|---|---|---|---|
| `/track` | `{ "protocol_handle", "protocol_title" }` | Toggles today's date (shop timezone) in the member's `sfh.run_log` metafield under that protocol: `{ "<handle>": { "t": title, "dates": ["YYYY-MM-DD", ...] } }`; an entry whose dates empty out is removed | `{ tracked_today, runs }` (`runs` = total logged days for that protocol) |
| `/to-run` | `{ "protocol_handle", "protocol_title", "on": true/false }` | Adds/removes the protocol in the member's `sfh.to_run` metafield | `{ on }` |
| `/like` | `{ "protocol_handle", "on": true/false }` | Updates the member's `sfh.likes` metafield and the product's `sfh.like_count` metafield (±1, never below 0) | `{ on, like_count }` |
| `/review` | `{ "protocol_handle", "protocol_title", "worked": true/false, "text" }` | Creates an `sfh_review` metaobject (status ACTIVE) and recomputes the product's `sfh.worked_pct` from all reviews for that protocol | `{ review_id, worked_pct }` |
| `/list-create` | `{ "name" }` | Adds an empty list to the member's `sfh.lists` metafield | `{ name }` |
| `/list-item` | `{ "name", "protocol_handle", "protocol_title", "on" }` | Adds/removes a protocol in one of the member's lists | `{ on }` |
| `/list-add` | `{ "name", "protocol_handle", "protocol_title" }` | Adds the protocol to the member's named list in `sfh.lists`, creating the list with the protocol in it when the member has no list by that name yet (the protocol page picker's one call, for both existing lists and its "New list" field) | `{ name, on, created, already }` |
| `/comment` | `{ "review_id", "protocol_handle", "text" }` | Creates an `sfh_comment` metaobject (status ACTIVE) on the named review, after checking the review exists and belongs to that protocol | `{ comment_id }` |
| `/review-like` | `{ "review_id", "on": true/false }` | Adds/removes the review in the member's `sfh.review_likes` metafield and moves the review's `like_count` field by one (never below 0) | `{ on, like_count }` |
| `/health` (GET) | — | — | `{ "ok": true }` |

Rules the service enforces, so the theme never has to be trusted:

- **Reviews are open.** Any signed-in member may post a review right away;
  there is no tracking gate. Reviews carry no days count: `days_run` is
  not part of the `/review` contract (a body that still sends it is
  ignored) and there is no `days_run_invalid` error.
- **Tracking gates nothing.** `/track` logs at most one run per day per
  protocol (today in the shop timezone); posting again the same day
  removes that day's run. It is a member log only — it never unlocks,
  blocks or feeds reviews.
- **Like counts move once per member.** Re-liking or un-liking twice changes
  nothing the second time.
- **Comments are checked against the review.** `/comment` refuses a
  review id that does not resolve to an `sfh_review` for the named
  protocol (`404 review_not_found`); text is required and capped at
  1,000 characters. Reviews are named by their numeric metaobject id
  (the theme sends `metaobject.system.id`); a full GID is accepted and
  normalised.
- **Review likes move once per member.** Same rule as protocol likes:
  re-liking or un-liking twice changes nothing the second time, and
  the count never drops below 0.
- **Adding to a list is idempotent.** `/list-add` matches the list name
  case-insensitively (the same rule as `/list-create`'s duplicate check),
  and adding a protocol that is already in the list is a no-op that writes
  nothing and answers `already: true`.
- Handles, names and text are validated and length-capped server-side.

## Where the data lives (already created in Shopify, 2026-12-13)

- Metaobject definition **Protocol Comment** (`sfh_comment`):
  `review_id`, `protocol_handle`, `member_id`, `member_name`,
  `text`, `date`. Storefront access PUBLIC_READ, publishable — this is
  what the theme's Reviews block renders under each review.
- Metaobject definition **Protocol Review** (`sfh_review`):
  `protocol_handle`, `protocol_title`, `member_id`, `member_name`,
  `worked` (boolean), `text`, `date`, `like_count` (integer, moved by
  `/review-like`). (The definition still carries a legacy `days_run`
  field; nothing writes it any more.)
  Storefront access PUBLIC_READ, publishable — this is what the theme's
  Reviews block renders.
- Customer metafield definitions (namespace `sfh`, type `json`,
  storefront PUBLIC_READ): `run_log`, `to_run`, `likes`, `lists`,
  `review_likes`.
  (`run_log` is live again as of 2026-12-13: `/track` writes it in the
  shape `{ "<handle>": { "t": title, "dates": ["YYYY-MM-DD", ...] } }`,
  and the Lists page renders it as the member's "Your runs" block.
  Reviews remain open and ungated — nothing reads `run_log` to decide
  who may review.)
  A signed-in member's own values are what the theme reads as
  `customer.metafields.sfh.*`.
- Product metafield definition `sfh.like_count` (integer). The existing
  `sfh.worked_pct` product metafield drives the Working Range bar and is
  now recomputed from real reviews by `/review`.

## Configuration

See `.env.example`. The service needs the shop domain and one credential
route (client id + secret, or an access token), plus the app secret for
proxy signature verification (for Dev Dashboard apps the client secret is
the app secret; the service falls back to it automatically).

## What remains to put it live (the user's steps)

The code and the Shopify data layer are done. Four things remain, and they
are account/hosting actions only the store owner can take:

1. **Create the app (Dev Dashboard).** Go to dev.shopify.com → Apps →
   Create app → name it "SFH Member Service". (An app created inside
   Shopify Admin cannot hold an app proxy, which is why this route uses
   the Dev Dashboard.)
2. **Configure the app.**
   - Admin API scopes: `read_customers`, `write_customers`,
     `read_products`, `write_products`, `read_metaobjects`,
     `write_metaobjects`.
   - App proxy: prefix `apps`, subpath `sfh-member`, proxy URL = the
     deployed service's base URL (step 3), e.g. `https://<host>/`.
   - App URL: the same base URL is fine.
   - Release the version, then install the app on the store
     (ivzvbc-7g.myshopify.com) from the Dev Dashboard.
3. **Host the service.** Any Node 18+ host with HTTPS works (Render,
   Fly.io, Railway, a VPS — one small instance is enough). Set the
   environment variables from `.env.example`:
   `SHOP_DOMAIN=ivzvbc-7g.myshopify.com`, `SHOPIFY_CLIENT_ID` and
   `SHOPIFY_CLIENT_SECRET` from the app in step 1. Start command:
   `npm start`. Confirm `https://<host>/health` returns `{"ok":true}`.
4. **Point the proxy at the host** (step 2's proxy URL) if it was not set
   already, and confirm on a protocol page while signed in: post a review,
   reload, and the review shows; open /pages/lists to see the To run list
   and likes.

Until steps 1–3 are done, the theme's member buttons are visible to
signed-in members and wired to `/apps/sfh-member/...`, but Shopify has no
proxy registered at that path, so a tap returns Shopify's 404 and the
button shows "Not saved — member actions are not live yet." Nothing is
faked and nothing is silently stored anywhere else.

## Local testing

```
ALLOW_UNVERIFIED_DEV=1 SHOP_DOMAIN=example.invalid \
SHOPIFY_CLIENT_ID=x SHOPIFY_CLIENT_SECRET=y PORT=8080 npm start
curl http://localhost:8080/health
```

`ALLOW_UNVERIFIED_DEV=1` accepts an `X-Sfh-Dev-Customer: <customer id>`
header in place of a proxy signature so the handlers can be exercised
locally. **Never set it in production** — it lets the caller name any
customer id.

## Notes and limits

- Review moderation: reviews publish immediately (status ACTIVE). There
  is no pre-moderation queue; a review can be removed in Shopify Admin
  under Content → Metaobjects → Protocol Review.
- The Worked percentage (`sfh.worked_pct`) is recomputed from all stored
  reviews each time a review is written. Until the first real review
  lands, the value already on a product (a placeholder from the design
  phase) is what the bar shows.
- One service instance keeps no state of its own; all state is in
  Shopify, so restarts lose nothing.
