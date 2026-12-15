# SFH Member Service

The write half of the STUDY FOR A HEAD protocol platform, and the engine
room for its two searches. Shopify themes can
read member data but cannot write it, so the member actions — To run,
Like, Write a review, member lists, follows, publishing a list — are posted to this small
service, which writes them into Shopify's own data layer through the Admin
GraphQL API. The same service answers the platform's two public searches —
`/research-search` over PubMed, Europe PMC, Semantic Scholar and OpenAlex,
and `/protocol-search` over the store's own protocols (see "Search
endpoints" below). Reviews are open to every signed-in member right away: there is
no tracking gate, and reviews carry no days count (changed 2026-12-13: the
review form no longer asks for days, and the service neither requires,
validates nor stores one). The Completed list on the Lists page is derived
from the member's reviews — there is no separate run logging (the `/track`
endpoint was built and retired on 2026-12-13).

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
| `/to-run` | `{ "protocol_handle", "protocol_title", "on": true/false }` | Adds/removes the protocol in the member's `sfh.to_run` metafield | `{ on }` |
| `/like` | `{ "protocol_handle", "on": true/false }` | Updates the member's `sfh.likes` metafield and the product's `sfh.like_count` metafield (±1, never below 0) | `{ on, like_count }` |
| `/review` | `{ "protocol_handle", "protocol_title", "worked": true/false, "text" }` | Creates an `sfh_review` metaobject (status ACTIVE) and recomputes the product's `sfh.worked_pct` from all reviews for that protocol | `{ review_id, worked_pct }` |
| `/list-create` | `{ "name" }` | Adds an empty list to the member's `sfh.lists` metafield | `{ name }` |
| `/list-item` | `{ "name", "protocol_handle", "protocol_title", "on" }` | Adds/removes a protocol in one of the member's lists | `{ on }` |
| `/list-add` | `{ "name", "protocol_handle", "protocol_title" }` | Adds the protocol to the member's named list in `sfh.lists`, creating the list with the protocol in it when the member has no list by that name yet (the protocol page picker's one call, for both existing lists and its "New list" field) | `{ name, on, created, already }` |
| `/comment` | `{ "review_id", "protocol_handle", "text" }` | Creates an `sfh_comment` metaobject (status ACTIVE) on the named review, after checking the review exists and belongs to that protocol | `{ comment_id }` |
| `/review-like` | `{ "review_id", "on": true/false }` | Adds/removes the review in the member's `sfh.review_likes` metafield and moves the review's `like_count` field by one (never below 0) | `{ on, like_count }` |
| `/follow` | `{ "member_id", "on": true/false }` | Adds/removes the member in the caller's `sfh.following` metafield and creates/deletes the matching `sfh_follow` metaobject (the public index profiles count followers and following from) | `{ on }` |
| `/list-publish` | `{ "name", "public": true/false }` | Mirrors the member's named list into an `sfh_list` metaobject (handle `m<member id>-<slug>`) and sets it ACTIVE, or sets it DRAFT when `public` is false | `{ name, public, handle, url }` (`url` is `/pages/lists/<handle>` when public, else `null`) |
| `/suggest` | `{ "title", "link" }` | Creates an `sfh_suggestion` metaobject (status ACTIVE, `vote_count` 0). Title is required and capped at 200 characters; the link (a URL or a DOI, stored as given) is optional and capped at 500 | `{ suggestion_id, id }` |
| `/suggestion-vote` | `{ "suggestion_id", "on": true/false }` | Adds/removes the suggestion in the member's `sfh.suggestion_votes` metafield and moves the entry's `vote_count` field by one (never below 0) | `{ on, vote_count }` |
| `/chat` | `{ "message", "mode"? }` or `{ "support_email", "support_message", "page"? }` | Support submissions create an `sfh_support` metaobject; everything else only reads | `{ intent, reply, links, results? }`; support answers add `{ stored, emailed }` (see Chat below) |
| `/feedback` | `{ "message", "email"?, "kind"?, "page"? }` | Creates an `sfh_feedback` metaobject (admin-only). Open to any visitor — no identity is taken; the request still arrives through the signed proxy and is rate limited like the other public routes. Message is required and capped at 2,000 characters; the email is optional and capped at 200; the kind is the sender's pill pick in the Feedback section (`Features` / `Studies` / `Protocols`), optional and capped at 40 | `{ stored: true, emailed: false, feedback_id }` — the service emails nothing itself; feedback reaches the owner through the same daily mail sweep as support requests |
| `/recommendations` | `{ "current_handle" }` | Nothing — reads the member's own reviews and metafields when signed in | `{ mode, handles }` — up to 8 protocol handles in rail order; `mode` is `"personal"` or `"fallback"` (see Recommendations below) |
| `/seen` | `{ "handle" }` | Appends/refreshes the protocol in the member's `sfh.viewed` metafield (most recent 200 kept). Signed out it writes nothing | `{ recorded: true }` for a member, `{ recorded: false }` signed out |
| `/research-search` | `{ "query" }` | Nothing — reads the four public research APIs only | `{ query, mode, terms, results, sources }` (see Search below) |
| `/protocol-search` | `{ "problem" }` (or `{ "query" }`) | Nothing — reads products and review counts | `{ query, results, total_protocols }` (see Search below) |
| `/health` (GET) | — | — | `{ "ok": true }` |

## Recommendations and view tracking

**`/recommendations` — the More Protocols rail.** The protocol page's
rail calls this with the handle of the protocol being viewed. The
route verifies the proxy signature and takes the rate limit like the
public routes, and reads the member's identity from the signed
`logged_in_customer_id` when Shopify supplies one — so it answers
both visitors and members, in two modes:

- **`personal`** (a signed-in member with at least one review, like
  or save): the current protocol and everything the member has
  reviewed, liked, saved (To run or any list) or viewed is excluded.
  What remains ranks in three tiers: protocols sharing category or
  topics with ones the member marked **Worked** (a shared category
  outweighs shared topic words), then protocols sharing category or
  topics with ones they liked or saved, then the rest of the
  catalogue by effective Worked percentage (the stored share once a
  protocol has reviews, 100 before the first review), then like
  count, then title. Viewed protocols are excluded outright rather
  than held back as filler — the catalogue is large enough that the
  rail never needs them.
- **`fallback`** (no member signed in, or a member with no history):
  the whole catalogue by effective Worked percentage, then like
  count, then title, current protocol excluded. The theme applies a
  visitor's browser-local seen list on top of a fallback answer
  before re-rendering the rail.

**`/seen` — view tracking.** A signed-in member's browser posts the
current protocol's handle on page load. The handle is appended to
the member's `sfh.viewed` metafield, or refreshed in place when it
is already there (never duplicated), and the list is capped at the
most recent 200 entries of `{ "handle", "date" }`. Signed out, the
call is a no-op answering `{ recorded: false }` — visitors keep
their seen list in their own browser's local storage instead, and
no visitor data reaches the store.

Boot tests for both endpoints (personal ordering, exclusions,
fallback, idempotence, the 200 cap, the visitor no-op) run against a
mocked Admin API: `npm test`.

## Search endpoints (public, no member identity)

The two front doors of the platform run through this service too, behind
the same app proxy (`/apps/sfh-member/research-search` and
`/apps/sfh-member/protocol-search`). Search serves visitors as well as
members, so these routes take **no identity** — but the request still
arrives through Shopify's proxy, so its signature is verified exactly as
for member writes, and the routes are rate limited (40 requests per
minute per caller, then `429 rate_limited`).

**`/research-search` — the Research Database.** Queries the free public
APIs of PubMed (NCBI E-utilities), Europe PMC, Semantic Scholar and
OpenAlex in parallel with the query's key terms — each source fetches
up to 50 records per query — merges the records and
dedupes them by DOI (falling back to normalised title), and returns at
most 100 merged results. Each result
carries `title`, `authors`, `journal`, `year`, `doi`, `link`, a
sensibly truncated `abstract`, the `sources` that surfaced it, and a
study-design classification on the platform's strength scale, derived
from the record's own publication-type metadata (the same mapping as
the protocol page's Study Conditions scale): Meta-analysis →
**Strongest**, Randomised controlled trial → **Strong**, Controlled
trial / observational → **Moderate**, Case report / review / other /
unrecorded → **Weak**. Every result states its basis in
`strength_basis` ("Classified from the record's publication type: …") —
the label is a classification of the record, not a verdict on the
paper. Each result also carries `subjects`, `age_groups` and `sex`,
derived only from the record's own MeSH descriptors (PubMed check tags
and headings; Europe PMC's core records carry the same vocabulary):
subjects are any of `humans`, `mice`, `cells` (in vitro / cell work)
and `other_animals` — mice are split out of the animal evidence, and
`other_animals` is animal evidence that is not (only) mice; age
groups are the seven MeSH groups kept separate: `infant`, `child`,
`adolescent`, `young_adult`, `adult`, `middle_aged`, `aged`; sex any
of `male`, `female`. Semantic Scholar and OpenAlex carry no MeSH, so
their records get empty lists: the papers page renders no chips for
an empty group and the record matches no choice in that filter
group. Nothing is inferred from title or abstract text. Three more fields ride only when a source states them, and are
absent otherwise: `cited_by` (OpenAlex's `cited_by_count` for the
work; on a merged record, the highest figure any source reported),
`free_full_text: true` (Europe PMC marks the record open access or
carries a full-text URL) and `preprint: true` (Europe PMC carries the
record from a preprint server or types it as a preprint). A result
whose DOI is the paper behind one of the store's protocols also
carries `protocol_handle` — the DOI is read out of the product's
`sfh.citation` metafield, from the same cached catalogue the protocol
search reads — which powers the papers page's "Run this study" link.
Results are ordered by relevance across the sources first, then
strength, then year. The response's `sources` map reports each API as
`ok` or `error`; a source that fails never fails the search unless all
four do (`502 sources_unavailable`). When the query reads as a claim
(five or more words, or a claim verb), the response carries
`mode: "claim"` and the theme presents the results as the candidate
papers behind the claim, abstracts shown, so the claim can be checked
against what the papers say. The service never states a verdict on a
claim.

**`/protocol-search` — Run Protocols.** Reads the protocols that exist
as products on the store through the Admin API (title, handle,
description, tags and `sfh` metafields, including `sfh.worked_pct`),
counts each protocol's `sfh_review` entries, and ranks matches against
the problem text: keyword matches score title ×3, tags/topics ×2,
description and claim/summary text ×1; ties break by `worked_pct`, then
review count, then title. The catalogue is cached for 60 seconds. Each
result carries `title`, `handle`, `url`, `worked_pct` (null when the
metafield is unset), `review_count` and the `matched` terms. A problem
nothing matches returns an empty `results` list — the theme says so
plainly. Nothing is padded and nothing is invented.

Rules the service enforces, so the theme never has to be trusted:

- **Reviews are open.** Any signed-in member may post a review right away;
  there is no tracking gate. Reviews carry no days count: `days_run` is
  not part of the `/review` contract (a body that still sends it is
  ignored) and there is no `days_run_invalid` error.
- **Completed comes from reviews.** The Lists page's Completed block is
  derived from the member's own reviews (latest review per protocol,
  with its Worked / Did not work mark). There is no separate run
  logging and no `/track` endpoint.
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
- **Follows are written in two places, together.** `/follow` keeps the
  caller's `sfh.following` metafield (their own record) and one
  `sfh_follow` metaobject per relation in step. The metaobject index is
  what makes follower/following counts possible: a customer metafield
  can only be read for its own owner, so the profile page counts the
  PUBLIC_READ `sfh_follow` entries instead. Re-following or un-following
  twice changes nothing the second time; following yourself is refused
  (`cannot_follow_self`) and a member id that is not a customer is a
  `404 member_not_found`.
- **Public lists are mirrors.** `/list-publish` copies the member's list
  into an `sfh_list` metaobject at publish time; later edits to the list
  reach the public page when the member publishes again (the Lists page
  toggle re-publishes). Items are mirrored as one string, entries joined
  by `|`, each `<protocol handle>~<protocol title>`. Unpublishing sets
  the entry DRAFT — the web page and storefront reads stop, the mirror
  is kept — and re-publishing refreshes it and sets it ACTIVE again.
- **Suggestion votes move once per member.** Same rule as review likes:
  re-voting or un-voting twice changes nothing the second time, and
  the count never drops below 0. Suggestions are named by their
  numeric metaobject id; a full GID is accepted and normalised. A
  suggestion id that does not resolve to an `sfh_suggestion` entry is
  a `404 suggestion_not_found`.
- Handles, names and text are validated and length-capped server-side.

## Chat endpoint (public, no member identity)

**`/chat` — the site assistant.** It answers only from the platform's
own data — there is no external AI and nothing is generated. The
message is classified by plain keyword rules (an optional `mode` of
`protocol` / `research` / `news` / `support` overrides them):

- **Protocol** questions run the protocol search and answer with the
  top matches (name, Worked %, link). No match is stated plainly, with
  a link to Study Suggestions.
- **Research** questions run the research search and answer with the
  top papers (title, journal/year, strength word, link), plus a link
  to the papers page carrying the query.
- **News** questions read the News blog's latest articles. While the
  blog is empty the answer says so: no stories yet, news starts at
  launch.
- **Support** asks for the visitor's email and what they need. On
  receipt — either as `{ "support_email", "support_message", "page"? }`
  or inside one message that carries both — the request is **stored
  as an `sfh_support` metaobject** (readable in Admin → Content →
  Metaobjects → Support Request) and, **only when the SMTP env vars
  are set**, emailed to `letters@studyforahead.com`. The response
  carries `{ "stored": true, "emailed": true/false }` and the reply
  text never claims an email was sent when it was not.
- Anything else gets the short help answer listing the three topics
  and Support.

Mail env vars (all four required for the email leg): `SMTP_HOST`,
`SMTP_PORT` (default 587, STARTTLS when offered; 465 = implicit TLS),
`SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`. `SUPPORT_EMAIL` overrides the
destination (default `letters@studyforahead.com`). Sending is a small
built-in SMTP client — the service still has no dependencies.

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
- Metaobject definition **Protocol Follow** (`sfh_follow`):
  `follower_id`, `follower_name`, `followee_id`, `followee_name`,
  `date`. Storefront access PUBLIC_READ, publishable. One entry per
  follow relation, written and deleted by `/follow`; this is the index
  the member profile page counts followers and following from.
- Metaobject definition **Public Protocol List** (`sfh_list`):
  `owner_id`, `owner_name`, `name`, `items` (the mirrored items
  string), `date`. Storefront access PUBLIC_READ, publishable, and the
  onlineStore capability with urlHandle `lists`, so an ACTIVE entry is
  a web page at `/pages/lists/<entry handle>` rendered by the theme's
  `metaobject/sfh_list` template. Written by `/list-publish`.
- Metaobject definition **Support Request** (`sfh_support`):
  `email`, `message`, `date`, `page`. Admin-only (storefront access
  NONE, not publishable) — written by `/chat`'s support flow, read in
  Admin → Content → Metaobjects.
- Metaobject definition **Feedback** (`sfh_feedback`):
  `email` (optional), `message` (required), `date`, `page`,
  `kind` (optional — the sender's pill pick: Features, Studies or
  Protocols; empty when none was chosen).
  Admin-only (storefront access NONE, not publishable) — written by
  `/feedback` from the homepage Feedback section, open to any visitor,
  read in Admin → Content → Metaobjects and swept into the owner's
  daily mail with the support requests.
- Metaobject definition **Study Suggestion** (`sfh_suggestion`):
  `title`, `link`, `member_id`, `member_name`, `vote_count`
  (integer, starts 0, moved by `/suggestion-vote`), `date`.
  Storefront access PUBLIC_READ, publishable — this is what the
  Study Suggestions board renders, sorted by `vote_count`.
- Customer metafield definitions (namespace `sfh`, type `json`,
  storefront PUBLIC_READ): `run_log`, `to_run`, `likes`, `lists`,
  `review_likes`, `following`, `suggestion_votes`, `viewed`.
  (`viewed` was added 2026-12-14 for view tracking: the capped list
  of `{ "handle", "date" }` a member has opened, written by `/seen`
  and read by `/recommendations`.)
  (`run_log` is legacy: the definition still exists, but nothing reads
  or writes it since `/track` was retired on 2026-12-13. The Lists
  page's Completed block is derived from the member's own reviews.)
  A signed-in member's own values are what the theme reads as
  `customer.metafields.sfh.*`.
- Product metafield definition `sfh.like_count` (integer). The existing
  `sfh.worked_pct` product metafield drives the Working Range bar and is
  now recomputed from real reviews by `/review`.

## Configuration

See `.env.example`. The service needs the shop domain and one credential
route (client id + secret, or an access token), plus the app secret for
proxy signature verification (for Dev Dashboard apps the client secret is
the app secret; the service falls back to it automatically). Two optional
free keys keep the research search's rate-limited sources reliable:
`OPENALEX_API_KEY` (anonymous OpenAlex calls share a per-IP daily budget,
which a cloud host's shared egress exhausts — its 429 names the key as
the fix) and `SEMANTIC_SCHOLAR_API_KEY` (its unauthenticated pool answers
429 under load). Without a key the source still runs anonymously, and a
failure is reported with its reason in the response's `sources` map.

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
