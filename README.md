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

**Protected customer data (2026-12-18).** The service deliberately does
not read Shopify protected customer fields — the customer's first name,
last name, email or phone. The app does not yet hold Shopify's protected
customer data approval, and asking for those fields makes the Admin API
refuse the whole customer read with ACCESS_DENIED (the outage of
2026-12-18, when every signed-in route returned 500). The customer read
asks only for the id and the `sfh` metafields. A member's public name
therefore comes from their `sfh.username` metafield, with the plain word
"Member" as the fallback until a username is set. When the approval
lands, the name fields can be restored to the customer read, and the
first-name fallback with them.

## Endpoint contract (what the theme calls)

All endpoints are `POST` with a JSON body, reached through the app proxy
path `/apps/sfh-member/<endpoint>`. All return JSON, except the two
downloads (`/protocol-results` with `format: "csv"` and `/study-export`),
which answer a raw file with a `Content-Disposition` attachment header.
Success: `{ "ok": true, ... }`.
Failure: `{ "ok": false, "error": "<code>" }` with a matching HTTP status.

| Endpoint | Body | Writes | Returns |
|---|---|---|---|
| `/to-run` | `{ "protocol_handle", "protocol_title", "on": true/false }` | Adds/removes the protocol in the member's `sfh.to_run` metafield | `{ on }` |
| `/like` | `{ "protocol_handle", "on": true/false }` | Updates the member's `sfh.likes` metafield and the product's `sfh.like_count` metafield (±1, never below 0) | `{ on, like_count }` |
| `/review` | `{ "protocol_handle", "protocol_title", "worked": true/false, "text", "age_band"?, "sex"?, "days_run"? }` | Creates an `sfh_review` metaobject (status ACTIVE) and recomputes the product's `sfh.worked_pct` from all reviews for that protocol. The three optional riders (user ruling 2026-12-17: asked with every vote, prefilled, never blocking) are validated against their sets — `age_band` one of `18-24` / `25-34` / `35-44` / `45-54` / `55-64` / `65+`, `sex` one of `Female` / `Male` / `Another identity` / `Prefer not to say`, `days_run` an integer 0–365 — and a value outside its set is ignored, never a refusal. Given values are stamped on the review entry itself, and the member's last-used `age_band`/`sex` are kept in their `sfh.review_defaults` metafield so the theme can prefill the next review. Review-reading paths (`/feed`) return the stored riders with the review | `{ review_id, worked_pct }` |
| `/list-create` | `{ "name" }` | Adds an empty list to the member's `sfh.lists` metafield | `{ name }` |
| `/list-item` | `{ "name", "protocol_handle", "protocol_title", "on" }` or `{ "name", "paper": { "doi", "title", "authors", "journal", "year" }, "on" }` (a removal may name the paper by `"doi"` or its fallback key alone) | Adds/removes an item in one of the member's lists. An item is a protocol (`{ "p", "t" }`, as before) or a paper (`{ "kind": "paper", "doi", "title", "authors", "journal", "year" }`, keyed by the paper key — normalised DOI, else normalised title + first-author surname); the two kinds sit side by side in one list, and paper items keep their kind through the `/list-publish` mirror (encoded `paper:<key>~<title>`) | `{ on }` |
| `/list-add` | `{ "name", "protocol_handle", "protocol_title" }` | Adds the protocol to the member's named list in `sfh.lists`, creating the list with the protocol in it when the member has no list by that name yet (the protocol page picker's one call, for both existing lists and its "New list" field) | `{ name, on, created, already }` |
| `/comment` | `{ "review_id", "protocol_handle", "text" }` | Creates an `sfh_comment` metaobject (status ACTIVE) on the named review, after checking the review exists and belongs to that protocol | `{ comment_id }` |
| `/review-like` | `{ "review_id", "on": true/false }` | Adds/removes the review in the member's `sfh.review_likes` metafield and moves the review's `like_count` field by one (never below 0) | `{ on, like_count }` |
| `/follow` | `{ "member_id", "on": true/false }` | Adds/removes the member in the caller's `sfh.following` metafield and creates/deletes the matching `sfh_follow` metaobject (the public index profiles count followers and following from) | `{ on }` |
| `/list-publish` | `{ "name", "public": true/false }` | Mirrors the member's named list into an `sfh_list` metaobject (handle `m<member id>-<slug>`) and sets it ACTIVE, or sets it DRAFT when `public` is false | `{ name, public, handle, url }` (`url` is `/pages/lists/<handle>` when public, else `null`) |
| `/suggest` | `{ "question", "population"?, "outcome"?, "why"?, "category"?, "title"?, "link"? }` | Creates an `sfh_suggestion` metaobject (status ACTIVE, `vote_count` 0), bylined with the caller's username. Member-only, and the caller must have a username set — without one the call answers `422 username_required` and stores nothing (user order 2026-12-17: suggesting is no longer anonymous). The question is required and capped at 200 characters (the retired `title` is still accepted as the question); the link (a URL or a DOI, stored as given) is optional and capped at 500 | `{ suggestion_id, id }` |
| `/username-check` | `{ "username" }` | Nothing — answers whether a username can be taken: 3–24 characters of letters, numbers, underscore and dot, not a reserved word (`admin`, `studyforahead`, `bane`, `support`, `anonymous`), and not held by another member (compared case-insensitively; the caller's own current name counts as available). A malformed name answers `400 bad_username` | `{ available: true }` or `{ available: false, reason: "reserved" \| "taken" }` |
| `/username-set` | `{ "username" }` | Writes the member's `sfh.username` customer metafield and re-bylines the member's stored entries (the name fields on their `sfh_review`, `sfh_comment`, `sfh_suggestion`, `sfh_list`, `sfh_follow` and `sfh_study` metaobjects) to the username; lines inside text logs keep the name written when they were posted. A reserved name answers `400 username_reserved`, a malformed one `400 bad_username`, one held by another member `409 username_taken` | `{ username }` |
| `/suggestion-vote` | `{ "suggestion_id", "on": true/false }` | Adds/removes the suggestion in the member's `sfh.suggestion_votes` metafield and moves the entry's `vote_count` field by one (never below 0) | `{ on, vote_count }` |
| `/suggestion-comment` | `{ "suggestion_id", "text" }` | Appends a `C \| date \| commenter name \| text` line to an `sfh_suggestion` entry's `comments` log — a signed-in member commenting on the suggestion's own page. The name is the caller's public name (their username, or first name only until one is set), never the request body; line breaks in the text collapse to spaces, keeping the log one line per comment. An unknown suggestion answers `suggestion_not_found` | `{ suggestion_id }` |
| `/submission` | `{ "title", "authors", "abstract", "manuscript_url", "linked_suggestion"?, "institution"? }` | Creates an `sfh_submission` metaobject (admin-only) with `status` `received`, stamped with the caller's member id and name. Title and authors are required and capped at 300 characters, the abstract at 5,000, the manuscript link at 500 and must be an http(s) URL. Submissions carry no category — one sent by an older form is accepted and ignored, and nothing is stored for it. The form's Institution value (optional, capped at 200; an `affiliations` value is accepted as an alias for the same thing) is stored in the entry's `institution` field; the linked suggestion is the numeric metaobject id of an `sfh_suggestion` (a full GID is accepted and normalised) | `{ submission_id, id, status }` |
| `/submissions` | `{}` | Nothing — reads `sfh_submission` entries and returns only the caller's own (matched on the signed `member_id`), newest first, capped at 100 | `{ submissions: [{ id, title, authors, status, linked_suggestion, date }] }` — statuses move `received` → `in_review` → `accepted` / `declined` in Admin |
| `/study-create` | `{ "question", "purpose"?, "intended_implications"?, "category"?, "design_word"?, "population"?, "sample_target"?, "control_group"?, "outcome"?, "independent_variable"?, "dependent_variable"?, "instruments"?, "data_collected"?, "duration"?, "blinding"?, "preregistered"?, "institution"?, "co_researchers"?, "started"?, "expected"?, "linked_suggestion"?, "recruiting"?, "recruit_criteria"?, "recruit_link"?, "prereg_text"? }` | Creates an `sfh_study` metaobject (status ACTIVE) with `status` `In progress`, stamped with the caller's member id and their public name (their username, or first name only until one is set). The question is required; a category outside the six is refused (`bad_category`), a design word outside Weak / Moderate / Strong / Strongest is refused (`bad_design`), `expected` must read "Month Year" (`bad_expected`) and `started` must be a real YYYY-MM-DD date (`bad_started`). The researcher tier is free — no payment or subscription check exists. The recruiting and pre-registration fields ride here and on `/study-status`: `recruiting` must be a JSON boolean when present (else `bad_recruiting`) and is stored as the string `true`/`false`, `recruit_criteria` is capped at 2,000 characters, `recruit_link` must be an http(s) URL when present and non-empty (else `bad_recruit_link`; an empty value sends nothing, since a URL field cannot be cleared with one) and `prereg_text` is capped at 5,000. When a pre-registration text first appears on a study the service stamps `prereg_date` with the store-timezone date; a later edit of the text never moves it | `{ study_id, id, status }` |
| `/study-prefill` | `{ "nct" }` | Reads the study's record from the ClinicalTrials.gov API (`/api/v2/studies/<id>`) and maps it onto the study form's fields — nothing is stored. The value may be a bare NCT number or a registry link holding one; anything without an NCT + 8 digits shape is refused (`bad_nct`). An unknown number answers `not_found`; an unreachable registry answers `registry_unavailable`. The design word is read off the record's design: randomised → `Strong`, observational or controlled → `Moderate`, a meta-analysis or systematic review → `Strongest`, anything else → `Weak`. Registry dates are normalised for the form: the start becomes a YYYY-MM-DD date and the expected completion (primary completion, else completion) becomes "Month Year" | `{ nct, fields: { question, design_word, population, sample_target, outcome, institution, started, expected, co_researchers } }` |
| `/study-status` | `{ "study_id", "status", "expected"?, "paper_url"?, "reason"?, "recruiting"?, "recruit_criteria"?, "recruit_link"?, "prereg_text"? }` | Moves the caller's own `sfh_study` entry up the status ladder (In progress · Delayed · Completed · Withdrawn) and appends a dated `U \| date \| text` line to its `updates` log. Owner-only: another member's study answers `not_owner`. Delayed requires a revised `expected` (`expected_required`); Completed requires a paper link or DOI — the request's, or one already on the entry (`paper_required`); Withdrawn requires a one-line `reason` (`reason_required`). The recruiting and pre-registration fields (see `/study-create`) may ride the same call; they are validated before the status guards and merge into the one update, and a pre-registration text appearing for the first time stamps `prereg_date` | `{ study_id, status }` |
| `/study-update` | `{ "study_id", "text" }` | Appends a dated `U \| date \| text` line to the caller's own `sfh_study` entry's `updates` log. Owner-only (`not_owner`) | `{ study_id }` |
| `/study-question` | `{ "study_id", "text" }` | Appends a `Q \| date \| asker name \| text` line to an `sfh_study` entry's `updates` log — a signed-in member asking the researcher a question on the study's own page. The name is the caller's public name (their username, or first name only until one is set), never the request body. A Withdrawn study is closed to new questions (`study_closed`) | `{ study_id }` |
| `/study-answer` | `{ "study_id", "question_date", "text" }` | Appends an `A \| date \| owner public name \| re:question_date \| text` line to the caller's own `sfh_study` entry's `updates` log; the `re:` field names the date stamp of the question being answered, so the study page threads the answer under its question. Owner-only (`not_owner`); `question_date` must be a real YYYY-MM-DD date (`bad_question_date`) | `{ study_id }` |
| `/claim-request` | `{ "suggestion_id", "institution", "expected" }` | Creates an `sfh_claim` metaobject (admin-only, storefront NONE) with `status` `pending`, stamped with the caller's member id and name, the suggestion's id and its question. Institution and a "Month Year" expected completion are required. One pending claim per member per suggestion — a second answers `claim_already_pending`. Pending claims ride the daily mail sweep to the owner; approval happens in chat (Ember creates the `sfh_study` entry with `linked_suggestion` set and marks the claim approved) — this service never approves a claim | `{ claim_id, id, status }` |
| `/protocol-results` | `{ "handle" }` or `{ "study_id" }`, plus optional `"format": "csv"` | Nothing — aggregates only, no member identities. The protocol must be the caller's own: an approved `sfh_protocol_submission` of theirs whose DOI names it (or whose title matches the product), or one of their own studies whose paper link carries the protocol's DOI. An unknown handle answers `protocol_not_found`, a study with no protocol behind it likewise, another member's protocol or study `not_owner`, a malformed handle `bad_handle` | `{ handle, title, reviews: { total, worked, did_not, by_age_band, by_sex }, runs: { started, active, completed, stopped } }` — review counts and demographic splits from the protocol's `sfh_review` entries (a review with no demographic counts under `not_given`, so the splits reconcile with the totals), run counts swept from every member's `sfh.runs` under the same reported-state rule as `/today`. With `format: "csv"` the same aggregates download as `protocol-results-<handle>.csv` (`text/csv`) |
| `/study-doc-add` | `{ "study_id", "kind", "title", "link"?, "body_text"?, "expires"? }` | Creates an `sfh_study_doc` metaobject for the caller's own study, stamped with the caller's member id and the store-timezone date as `created`. `kind` must be one of `ethics_application` / `ethics_approval` / `consent_form` / `registration` / `preregistration` / `data_plan` / `other` (else `bad_kind`); a title is required (`title_required`); a link must be an http(s) URL (else `bad_link`); an expiry must be a real YYYY-MM-DD date (else `bad_expires`). Another member's study answers `not_owner`, an unknown one `study_not_found` | `{ doc_id, id }` — the entry's full GID and its numeric id |
| `/study-doc-remove` | `{ "doc_id" }` | Deletes the named `sfh_study_doc` entry. An unknown document answers `doc_not_found`; a document on another member's study answers `not_owner` | `{ doc_id }` |
| `/study-docs` | `{ "study_id" }` or `{ "study_id", "doc_id" }` | Nothing. Owner-only (`not_owner`). The list never carries a document's `body_text`; the single-document form does | `{ docs: [{ doc_id, study_id, kind, title, link, expires, created }] }` in filed order, or `{ doc: { ...same fields, body_text } }` for one document (`doc_not_found` when it is not on the study) |
| `/study-export` | `{ "study_id" }` | Nothing. Owner-only (`not_owner`); an unknown study answers `study_not_found` | A plain-text download (`text/plain`, filename `study-<id>.txt`): the study's full record in ClinicalTrials.gov field order — Brief Title (the question), Design, Population, Sample Target, Control Group, Outcome, Independent Variable, Dependent Variable, Instruments, Duration, Start Date, Expected Completion, Institution, Co-researchers, Pre-registered — with unstated fields reading "Not reported", and the pre-registration date and text appended when a text is on file |
| `/line-vote` | `{ "target_type": "review_comment" \| "study_line" \| "suggestion_comment" \| "paper", "target_id", "line_key"?, "on": true/false }` | One upvote per member on one line of conversation, tracked in the member's `sfh.line_votes` metafield (`rc:<comment id>`, `sl:<study id>:<line key>`, `sg:<suggestion id>:<line key>`, `pp:<paper entry id>:<line key>`). A `review_comment` target is an `sfh_comment` entry; its `vote_count` field moves by one. A `study_line` target names one line of an `sfh_study` entry's `updates` log by its log coordinates (`kind\|date\|author\|occ` — an update line's author is the study's researcher; `occ` is the line's 1-based position among lines sharing those coordinates), verified against the log itself (`line_not_found`); counts live on the study's `line_votes` field as `kind \| date \| author \| occ \| count` lines. A `suggestion_comment` target is the same shape over an `sfh_suggestion` entry's `comments` log (kind `C`; a line with no kind prefix reads as a comment with no date or author), counted on the suggestion's own `line_votes` field. A `paper` target is the same shape over an `sfh_paper` entry's `comments` log (kinds `C` and `A`), counted on the paper entry's `line_votes` field; an unknown paper answers `paper_not_found`. Counts never go below 0 | `{ on, vote_count }` |
| `/chat` | `{ "message", "mode"? }` or `{ "support_email", "support_message", "page"? }` | Support submissions create an `sfh_support` metaobject; everything else only reads | `{ intent, reply, links, results? }`; support answers add `{ stored, emailed }` (see Chat below) |
| `/feedback` | `{ "message", "email"?, "kind"?, "page"? }` | Creates an `sfh_feedback` metaobject (admin-only). Open to any visitor — no identity is taken; the request still arrives through the signed proxy and is rate limited like the other public routes. Message is required and capped at 2,000 characters; the email is optional and capped at 200; the kind is the sender's pill pick in the Feedback section (`Features` / `Studies` / `Protocols`), optional and capped at 40 | `{ stored: true, emailed: false, feedback_id }` — the service emails nothing itself; feedback reaches the owner through the same daily mail sweep as support requests |
| `/recommendations` | `{ "current_handle" }` | Nothing — reads the member's own reviews and metafields when signed in | `{ mode, handles }` — up to 8 protocol handles in rail order; `mode` is `"personal"` or `"fallback"` (see Recommendations below) |
| `/seen` | `{ "handle" }` | Appends/refreshes the protocol in the member's `sfh.viewed` metafield (most recent 200 kept). Signed out it writes nothing | `{ recorded: true }` for a member, `{ recorded: false }` signed out |
| `/feed` | `{}` | Nothing — reads the member's follows, reviews, lists, studies, catalogue and paper history | `{ items }` — the blended stream (kinds `study`, `review`, `paper`, `list`, `protocol`), weighted-recency ordered (study +72h, review +48h, paper +36h, list +24h, protocol +0), at most 40. `paper` items are unseen papers on the member's top paper-history topics (see the data-layer section below); review items carry the review's `age_band` / `sex` / `days_run` when given. Cached per member for five minutes |
| `/similar-runners` | `{}` | Nothing | `{ runners }` — members whose binary reviews agree with the caller's (both answered at least two of the same protocols), the caller and followed members excluded, at most 10 |
| `/record` | `{}` | Nothing | `{ entries }` — the member's own dated activity, newest first, at most 100: kinds `review`, `list`, `suggestion`, `study`, `paper_save`, `paper_like`, `paper_comment`, `protocol_submission`, `run_start`, `run_complete` |
| `/digest` | `{}` | Nothing | `{ digest }` — the member's weekly digest content over a seven-day window: sections `moved`, `completed`, `completions` (studies across the whole platform, any researcher, whose status became Completed inside the window — read off the `Status set to Completed.` lines in their `updates` logs, deduped per study at its latest completion, at most 3 items: `{ study_id, title }`, with no fallback), `new_arrivals`, `reviews`, `to_run_waiting`, `taste`, `runs` (one line per active run: `{ handle, title, day, duration_days }`) and `studies_due` (the caller's own due studies, at most 3 items: `{ study_id, title, expected }`). Content only — nothing is sent from the service. Cached per member for five minutes |
| `/search-log` | `{ "surface": "papers" \| "claim" \| "protocols", "query", "result_count" }` | Upserts the day's aggregate for the normalised term in an `sfh_search_term` metaobject (`searches` +1, `zero_results` +1 when `result_count` is 0). **Anonymous by construction: no member id, no customer data and no IP is stored — the handler ignores any identity the proxy supplies** | `{ ok: true }` |
| `/search-stats` | `{ "days"? }` (default 30) | Nothing — reads the `sfh_search_term` aggregates inside the trailing window. Member-only (any signed-in member) | `{ days, top_searches: [{ term, surface, searches }], top_zero: [{ term, surface, searches }] }`, each sorted by count descending, at most 50 |
| `/paper-seen` | `{ "doi"?, "title", "topics"?, "action": "open" \| "copy" \| "citedby" \| "save" }` | Folds the interaction into the member's `sfh.paper_history` metafield (newest first, cap 100, deduped by paper key keeping the strongest action: save 3, copy/citedby 2, open 1; a like is weight 4 and goes through `/paper-like` only — `like` here answers `bad_action`). Optional-auth: signed out it writes nothing | `{ recorded: true }` for a member, `{ recorded: false }` signed out |
| `/paper-save` | `{ "doi", "title", "authors", "journal", "year", "on": true/false }` | Adds/removes the paper on the member's `sfh.saved_papers` shelf (newest first, cap 200; each record carries the date it was shelved) | `{ on }` |
| `/paper-like` | `{ "doi", "title", "authors", "journal", "year", "on": true/false }` | Adds/removes the paper on the member's `sfh.liked_papers` shelf (cap 200) and, on a like, records the paper in `sfh.paper_history` at weight 4 — the strongest taste signal. A like is an endorsement, a save is a bookmark; the two shelves are distinct. **No public like counts exist for papers** — a paper's likes are personal, never displayed | `{ on }` |
| `/paper-comment` | `{ "doi"? , "paper": { "title", "authors", "journal", "year" }, "text", "reply_to"? }` | Appends a line to the paper's `sfh_paper` entry's `comments` log, creating the entry lazily on the first comment. `C \| date \| public name \| text`, or `A \| date \| public name \| re:<comment date> \| text` when `reply_to` names a comment's date. The paper is keyed by its normalised DOI, or — with no DOI — by the merge normalisation (normalised title + first-author surname) | `{ paper_id, key }` |
| `/paper-thread` | `{ "doi" }` or `{ "title", "authors" }` | Nothing — public route, reads the one `sfh_paper` entry | `{ key, paper, comments }` — top-level comments newest first, replies nested under their comment, per-line upvote counts; a paper nobody has commented on answers `paper: null, comments: []` |
| `/protocol-submit` | `{ "title", "category", "kind": "research" \| "anecdotal", "science", "protocol", "dose", "timing", "frequency", "duration", "discontinue", "citation"?, "doi"?, "abstract"? }` | Creates an `sfh_protocol_submission` metaobject with `status` `pending` — after the machine gate, in order: tier (`sfh.tier` must be `ultra` or `pro`, else `403 tier_required`) → rate (max 2 pending per creator, else `429 too_many_pending`) → completeness (first missing field named, `missing_field`; a category outside the six is `bad_category`) → dose form (`bad_dose`) → kind (research requires citation + DOI; anecdotal ignores both) → duplicates (normalised title or DOI against the catalogue and other pending submissions, `409 duplicate`) → DOI check (research only: the DOI resolves through OpenAlex, then Semantic Scholar, and its title must substantially match the citation's paper title, else `bad_doi`) → links (no external links anywhere in the text except the DOI itself, else `links_not_allowed`). Approval happens outside the service | `{ submission_id, status: "pending" }` |
| `/protocol-submissions-mine` | `{}` | Nothing | `{ submissions: [{ submission_id, title, category, kind, status, reason, date }] }` — the caller's own, newest first |
| `/run-start` | `{ "handle" }` | Starts a run of the protocol in the member's `sfh.runs` metafield (the handle is validated against the catalogue, `404 protocol_not_found`; a second active run of the same protocol answers `409 already_running`), deriving `duration_days` from the product's stored duration where it cleanly gives days, and removes the protocol from the member's To run list | `{ handle, title, started, duration_days }` |
| `/run-day` | `{ "handle", "state": "done" \| "skip" }` | Marks today (store timezone) on the active run; a same-day re-mark overwrites. No active run answers `404 no_active_run` | `{ handle, date, today_state }` |
| `/run-stop` | `{ "handle" }` | Sets the active run's state to `stopped` (kept in the member's history) | `{ handle, state: "stopped" }` |
| `/today` | `{}` | Nothing | `{ runs, awaiting_review, studies, new_questions, docs_expiring }` — the member's runs with their reported state (a finite run past its last day reports `completed`), the completed runs still waiting for the member's review, the researcher prompts for the caller's own studies (`studies.due` / `studies.quiet`), unclaimed suggestions in the categories of the caller's own studies (newest 5: `{ suggestion_id, question }`; only for members who own at least one study, and empty otherwise) and the caller's ethics-approval documents expiring within thirty days or already past (`{ doc_id, study_id, title, expires, overdue }`, soonest first). See the data-layer section below |
| `/research-search` | `{ "query" }`, optionally with a view's constraints: `year_from`, `year_to`, `date_from`, `date_to` (`YYYY-MM-DD`), `sort` (`best` / `newest` / `most_cited`), `fulltext`, `preprints`, `cited100`, `cross` | Nothing — reads the four public research APIs only | `{ query, mode, terms, results, sources }` (see Search below) |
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
most 100 merged results. The request may also carry a view's
constraints — `year_from`, `year_to` (integers), `date_from`,
`date_to` (`YYYY-MM-DD`), `sort` (`"best"`,
`"newest"` or `"most_cited"`) and the flags `fulltext`, `preprints`,
`cited100`, `cross` — and the service then applies them at query time:
each source takes the constraints it can express natively (PubMed a
publication-date range in the term and its date sort; Europe PMC a
`FIRST_PDATE` range, `HAS_FT` / `SRC:PPR` query fields and its
citation / date sorts; Semantic Scholar a year range and its citation
/ date sorts, with `citationCount` added to the field list; OpenAlex
`from_publication_date` / `to_publication_date` / `has_fulltext` /
`type:preprint` filters and its `cited_by_count` / date sorts), a
year- or date-bounded or Most Cited view fetches a wider pool per
source (200),
and the merged list is then filtered to the window and flags and, for
Newest and Most Cited, ordered by year or citation count (a retracted
record still sinks last). This is what the papers page's dropdown
views (Most Cited Classics, Before 2000, the access filters) send, so
a view pulls its own papers instead of cutting the default haul
client-side. The response shape never changes, and a request with no
constraints runs exactly the standing search; the response cache keys
on the query plus the full constraint set. A date window is the year
window at day precision — the papers page's This Week and This Month
views send one: each source expresses it natively at that precision
(PubMed a `YYYY/MM/DD` range in the term, Europe PMC the same
`FIRST_PDATE` range with the given dates, Semantic Scholar a
`publicationDateOrYear` range, OpenAlex the same publication-date
filters with the given dates), and the merged list is then filtered
at the precision the window itself states: a window spanning whole
calendar years admits a record that knows only its year or its year
and month, while a narrower window admits only records carrying a
full date inside it — a record whose date is missing, or coarser
than the window, is excluded, never guessed in. Each result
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
group. Nothing is inferred from title or abstract text. Four more fields ride only when a source states them, and are
absent otherwise: `date` (the fullest publication date any source
states for the work — `YYYY-MM-DD` when a day is stated, `YYYY-MM`
when only a year and month are; a work whose sources state only a
year carries no `date`, and on a merged record the most precise
statement wins), `cited_by` (OpenAlex's `cited_by_count` for the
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
result carries `title`, `handle`, `url`, `type` (the protocol's
`sfh.type` — Research, Anecdotal or Traditional; Research when the
metafield is unset), `worked_pct` (null when the
metafield is unset), `review_count` and the `matched` terms. A problem
nothing matches returns an empty `results` list — the theme says so
plainly. Nothing is padded and nothing is invented.

Rules the service enforces, so the theme never has to be trusted:

- **Reviews are open.** Any signed-in member may post a review right away;
  there is no tracking gate. Since 2026-12-17 a review may also carry
  the reviewer's `age_band`, `sex` and `days_run` (asked with every
  vote, prefilled from `sfh.review_defaults`, never blocking): the
  values are validated against their sets and stamped on the review
  entry, and a value outside its set is ignored rather than refused —
  there is still no `days_run_invalid` error. (This supersedes the
  2026-12-13 rule under which `days_run` was not part of the contract.)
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
  by `|`: a protocol as `<protocol handle>~<protocol title>`, a paper
  (since 2026-12-17, when lists went mixed) as
  `paper:<paper key>~<paper title>` — the kind survives the mirror.
  Unpublishing sets
  the entry DRAFT — the web page and storefront reads stop, the mirror
  is kept — and re-publishing refreshes it and sets it ACTIVE again.
- **Suggestion votes move once per member.** Same rule as review likes:
  re-voting or un-voting twice changes nothing the second time, and
  the count never drops below 0. Suggestions are named by their
  numeric metaobject id; a full GID is accepted and normalised. A
  suggestion id that does not resolve to an `sfh_suggestion` entry is
  a `404 suggestion_not_found`.
- Handles, names and text are validated and length-capped server-side.

## Tiered search engines — SELINA, WAYNE, NOLAN (2026-12-18)

Every member gets the same correct answer; what the subscription tier
buys is depth and tooling. The tier is read **only** from the signed
customer's `sfh.tier` metafield (blank/absent = Runner, `ultra`,
`pro`) — never from the request body — and is cached per member for
five minutes. `/research-search` and `/paper-links` therefore sit with
the optional-auth routes: signed out they answer exactly as they
always have, and a signed-in member's tier decides which engine
answers. Every search response carries the active engine's name in
`engine`, so the theme can show which engine answered.

| | SELINA | WAYNE | NOLAN |
|---|---|---|---|
| Who | signed-out visitors, Runner members | Ultra Runner | Pro Researcher |
| Pool per source (topic) | 50 | PubMed 500, Europe PMC 500, Semantic Scholar 100 (its cap), OpenAlex 200 (its page cap) | same as WAYNE |
| Pool per source (claim, per formulation) | 25 | 250 (100 Semantic Scholar, 200 OpenAlex) | same as WAYNE |
| Merged result cap | 100 | 250 | 250 |
| Full-text pass | — | Europe PMC `BODY:` formulation added to topic plans (claim plans already carry one) | same |
| Power filters | ignored | `author`, `journal`, `institution` | same |
| `/paper-links` lists | 10 each way | 25 each way | 25 each way |
| Semantic re-rank | — | — | one Muse pass over the top 30 (see below) |
| Endpoints | the standing search | + `/paper-similar`, `/search-export`, `/saved-search-save` / `-list` / `-delete` / `-alerts` | + `/paper-graph`, `/follow-topic`, `/unfollow-topic`, `/retraction-watch`, `/library-search`, `/paper-note`, `/list-share`, `/list-get`, `/api-key-create`, `/api/research-search` |
| Rate limit | 40/min per IP | 40/min per IP | exempt from the IP cap; 300/min per member (and per API key) |

**What changes inside `/research-search` for WAYNE and up.** The
per-source pool rises as tabled above (the per-source timeouts are
untouched, so a deeper pull that outruns its cap settles as that
source's error, as before). The merged cap rises to 250. The response
cache keys on engine + query + constraints (+ power filters), so a
deep answer is never served to a SELINA caller or the reverse. The
power filters apply in the merge step, over the whole pool, before
the cap: `author` and `journal` are case-insensitive substrings over
the record's own fields; `institution` matches over the affiliation
names the sources carried (Europe PMC author affiliations, OpenAlex
institutions) — a record whose sources named no institution is **not**
excluded by an institution filter, because absence is not a mismatch.
The affiliation names ride the merge as an internal `_institutions`
field and are stripped before any payload leaves the service.

**The NOLAN re-rank.** When the sort is Best Match (or the request
sets `rerank: true`) and `MUSE_API_KEY` is configured, one Muse pass
(the same client and configuration as Bane: `POST
https://api.meta.ai/v1/chat/completions`, model `muse-wonder-1.0` by
default, 8-second timeout, strict JSON-only reply) re-orders the top
30 merged results by relevance to the query's meaning. Any failure —
no key, a timeout, a reply that is not the JSON array asked for —
falls back silently to the standing order. The response carries
`reranked: true` only when the pass actually reordered the list. The
re-rank runs on the returned copy; the cache always holds the
standing order.

**Endpoints** (all member routes — signed identity required, tier
gated as tabled; below-tier answers `403 tier_required`):

- `POST /paper-similar {doi | title}` (WAYNE+) → `{ similar, sources, engine }`:
  the paper's nearest neighbours — Semantic Scholar's recommendations
  for it plus the related works OpenAlex names for the same DOI. Each
  leg states itself in `sources` and degrades on its own; the seed
  paper never appears in its own list. At most 20, most-cited first.
- `POST /search-export {query, …constraints, format: "csv" | "bibtex" | "ris"}`
  (WAYNE+) → a file download: the member's own tier search, returned
  as CSV (header row `title,authors,journal,year,doi,link,cited_by,abstract`),
  BibTeX `@article` entries keyed by first-author surname + year
  (a lone trailing initial is not taken as the surname), or RIS
  (`TY  - JOUR` … `ER  -` per record, importable by Zotero/EndNote).
  A bad format answers `400 bad_format`.
- `POST /saved-search-save {query, constraints?, label?}` (WAYNE+) →
  `{ saved_search }`. Stored on `sfh.saved_searches` (cap 50 Ultra,
  200 Pro; over the cap `409 saved_search_cap`). Saving runs the
  search once and seeds the entry's seen set with what it returns
  today, so an alert means a paper the search had not returned
  before. `/saved-search-list` → `{ saved_searches }` (public shape:
  no seen set). `/saved-search-delete {id}` removes one (`404
  saved_search_not_found`).
- `POST /saved-search-alerts {}` (WAYNE+) → `{ alerts: [{ saved_search_id, label, query, count, items }] }`:
  re-runs each saved search (at most ten per call) at the member's
  tier and returns the items that are new since the entry last
  checked, then advances `last_checked` and the seen set. Records
  carry a year, not a date, so "new" also requires the paper's year
  to reach the last-checked year. `/digest` carries a
  `saved_search_alerts` section (`{ count, items }`, up to 3 items)
  computed the same way over the first five saved searches — a peek
  that never advances anything.
- `POST /paper-graph {doi | title, hops: 2}` (NOLAN) → `{ nodes, edges, truncated, engine }`:
  Semantic Scholar's citation graph walked two hops out in both
  directions; an edge `A → B` reads "A cites B". The first hop takes
  the 40 most-cited papers each way, the second expands the six
  most-cited of those; the walk stops at 120 nodes (`truncated`
  says when the cap is what stopped it). Each node is `{ doi, title, authors, year, cited_by, depth }`.
- `POST /follow-topic {kind: "author" | "journal" | "topic", value}` and
  `/unfollow-topic` (NOLAN) → `{ follows }`, stored on
  `sfh.follows_search`. New papers matching a follow surface in
  `/feed`'s paper stream (each item marked `follow_match: { kind, value }`)
  and in `/digest`'s `followed_papers` section (`{ count, items }`,
  up to 3). A topic follow takes the search's own results for the
  topic; an author/journal follow runs the same search and keeps
  the records whose authors/journal name the followed value.
- `POST /retraction-watch {}` (NOLAN) → `{ flagged: [{ doi, title }] }`:
  the member's saved papers (up to 25) re-checked against the
  sources — flagged when Europe PMC types the paper a Retracted
  Publication or OpenAlex flags the work retracted, the same
  evidence the search merge sinks a paper on. `/today` carries the
  same check over the ten most recent saves as `retraction_alerts`.
- `POST /paper-note {doi, note}` (NOLAN) → stores one private note
  per paper on `sfh.paper_notes` (keyed by normalised DOI; an empty
  note clears it). `POST /library-search {query}` (NOLAN) → `{ results }`:
  the member's saved and liked papers matched by title, authors,
  journal **and note text**; each result names its `shelves`
  (`saved` / `liked`) and carries its `note` when one exists. Notes
  are the member's alone — no other response carries them.
- `POST /list-share {list_id, lab}` (NOLAN) → stamps a lab name onto
  the caller's own list (lists are keyed by name; an empty `lab`
  unshares). `POST /list-get {list_id, lab?}` → the caller's own
  list of that name when they have one; otherwise the list of that
  name shared under that lab, whoever owns it (`owner_id`, `own: false`).
  **The lab string is the whole sharing model**: there is no lab
  registry or membership table — any member who presents the same
  list name and lab string reads the list, so a lab picks its name
  the way it would pick a shared password.
- `POST /api-key-create {}` (NOLAN) → `{ api_key }`: the raw key is
  returned **once**, in this response, and never stored — the record
  keeps only its SHA-256 hash (`sfh.api_key_hash`). Creating a new
  key replaces the old one.
- `GET|POST /api/research-search` — the member API: authenticated by
  the key alone (header `x-sfh-key`), no storefront signature. The
  dispatcher hashes the presented key, finds its owner across
  members, and runs the search at NOLAN tier. Missing key → `401
  api_key_required`; unknown key → `401 bad_api_key`; over 300
  calls/minute on one key → `429 rate_limited`.

**Storage.** Four new customer metafields, all type `json` in the
`sfh` namespace (definitions created 2026-12-18): `saved_searches`
(gid://shopify/MetafieldDefinition/617727000792), `follows_search`
(…/617727033560), `paper_notes` (…/617727066328), `api_key_hash`
(…/617727099096). The customer-fields read now asks for the first 50
`sfh` metafields (was 20) so the full set always fits.

## The 2026-12-17 data layer (search demand, papers, runs, submissions, prompts)

**Search demand — `/search-log` and `/search-stats`.** Every search on
the three search surfaces (Research Database, Check A Claim, protocol
search) is folded into a daily aggregate: one `sfh_search_term`
metaobject per (normalised term, surface, store-timezone day), holding
`searches` and `zero_results` counts. The log is **anonymous by
construction** — the handler stores no member id, no customer data and
no IP, and ignores any identity the proxy supplies; a demand report can
never be traced back to a searcher. `/search-stats` (any signed-in
member) reads the aggregates back over a trailing window (default 30
days): the top terms and the top zero-result terms — the zero-result
list is the building list for future protocols.

**Papers as member data — history, shelves, likes, threads.** A
member's paper life lives in three customer metafields:
`sfh.paper_history` (interactions folded by paper key, strongest action
kept — like 4, save 3, copy/citedby 2, open 1 — newest first, cap 100),
and the two shelves `sfh.saved_papers` (bookmarks) and
`sfh.liked_papers` (endorsements), each cap 200 with the shelving date
recorded. The history's top topics feed `/feed`'s `paper` stream:
unseen papers from the service's own research search over the member's
top three topics, newest first, at most five, blended at a +36h weight
— a member with no history gets no paper items, never generic filler.
Paper discussion lives on `sfh_paper` metaobjects, created lazily at
the first comment, keyed by normalised DOI or, for a paper with no
DOI, by the search merge's own normalisation (normalised title +
first-author surname) — the same key the history and shelves use.
Comments are the standing kinded log (`C` lines, `A` replies threaded
by the parent comment's date — a reply names its parent by date alone,
so two comments on one day cannot be told apart by the log, the same
limit the study pages carry); `/line-vote` upvotes individual lines.
`/research-search` annotates each result with its thread's
`{ thread: { comments, last_activity } }` when a thread exists, from a
single sweep of the paper entries — never a query per result. There
are **no public like counts for papers**: a paper like is personal
data, shown nowhere.

**Run tracking and the Today view — `/run-start`, `/run-day`,
`/run-stop`, `/today`.** A run is one entry in the member's `sfh.runs`
metafield: `{ handle, started, duration_days, days, state }`.
`duration_days` derives from the product's stored duration only where
it cleanly gives days (`14 days` → 14, `2 weeks` → 14, an `up to …`
ceiling at its value); a range, a month or a word like `Ongoing`
leaves it null — an open-ended run that is tracked the same way and
never completes by calendar. Completion is a reported state, computed
at read: a finite run whose calendar has passed its last day reads
`completed` in `/today` and appears in `awaiting_review` until the
member reviews that protocol, then never again. The channel ruling is
feed-first: the Today view lives on the site (feed top and profile),
the weekly digest carries one bare line per active run, and there are
**no daily reminder emails, no streaks, no countdowns and no
behind/pressure computations anywhere** — a day count is stated as a
bare fact only. Run data is private: no endpoint returns another
member's runs.

**Researcher update prompts — inside `/today` and `/digest`.**
On-site only, event-driven, monthly at most, no emails beyond the
digest, no pressure language. For studies the caller owns:
`studies.due` — expected month reached (current month or past) and
status still `In progress` (the standing actions are confirm on
track, delayed with a revised expected, completed with a paper link —
the `/study-status` guards enforce each; the prompt only surfaces
them); `studies.quiet` — still `In progress`, not due, and no line in
the updates log for 60 or more days (last activity falls back to the
study's `started` date when the log is empty). A study already
`Delayed` with a future revised expected, or already showing
"Awaiting update" on its public page by the same due rule, is not
prompted twice — a due study is listed once, in `due`, never also in
`quiet`. The public "Awaiting update" display rule is unchanged and
remains the only public consequence. Prompts are not events: `/record`
gains nothing for them. `/digest` carries the due list as its
`studies_due` section (at most three items).

**Researcher results and the study document hub —
`/protocol-results`, `/study-doc-add`, `/study-doc-remove`,
`/study-docs`, `/study-export` (2026-12-18).** The results a
researcher's work earns on the platform, and the folder that holds
the study's own paperwork. `/protocol-results` answers for a protocol
the caller made: ownership is read off the platform's own records —
an approved `sfh_protocol_submission` of theirs whose DOI names the
protocol (a title match against the product stands as the fallback,
for a submission approved before its DOI was on file), or one of
their studies whose paper link carries the protocol's DOI. The answer
is aggregates only: review counts with their demographic splits from
the protocol's `sfh_review` entries (a review carrying no demographic
counts under a `not_given` key, so every split reconciles with its
total) and run counts swept across all members' `sfh.runs` under the
same reported-state rule `/today` uses. No member identity is ever
returned. The same aggregates download as CSV with `format: "csv"`.
The document hub stores one `sfh_study_doc` entry per document on a
study: a kind from the fixed set (ethics application, ethics
approval, consent form, registration, preregistration, data plan,
other), a title, an optional link, an optional body text, an optional
expiry date and the service-stamped creation date. Lists never carry
a body text; a single-document fetch does. `/today` surfaces the
caller's ethics approvals expiring within thirty days or already past
as `docs_expiring` — on-site only, no emails — and its
`new_questions` names unclaimed suggestions in the categories of the
caller's own studies (unclaimed: no pending or approved claim on the
suggestion and no study claiming it). `/study-export` renders one
study's record as a plain-text document in ClinicalTrials.gov field
order, for registries and funders. Two download answers are raw
files, not JSON: the dispatcher honours a handler returning
`[status, null, { contentType, body, filename }]` and sends it with a
`Content-Disposition` attachment header; every other handler keeps
the `[status, payload]` shape.

**Member-created protocols — `/protocol-submit`.** A paid-tier member
(tier read from the `sfh.tier` customer metafield, which the
subscription wiring will set — until then nobody qualifies, which is
correct pre-launch) offers a protocol of their own, `research` (built
on a paper) or `anecdotal` (from their own running). The endpoint only
stores and reports: entries land as `sfh_protocol_submission`
metaobjects with `status` `pending`, surface to the owner in the
daily email like claims, and approval happens outside the service —
the owner approves in chat and the product is built by hand, with a
creator byline, and an "Anecdotal" mark in place of a Study Conditions
rung for the anecdotal kind. The dose gate enforces the platform dose
rule (a number and a measurement; en-dash ranges and slash-per forms;
the `up to N measurement` ceiling). The DOI check resolves through
OpenAlex, then Semantic Scholar, and requires the returned title to
substantially match the paper title inside the submitted citation
(at least 70% of the title's words of three or more letters present
in the citation). No external links are allowed anywhere in the
submitted text except the DOI itself (bare, or as a doi.org link).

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
- **Replication** questions — the message asks whether a study has
  been replicated, replaced, superseded, retracted or confirmed —
  check the paper's own record and state it, never a verdict. The
  paper is resolved from the protocol page the chat was opened on
  (the `page` path's product handle, via its `sfh.citation` DOI and
  the Replicated line of its `sfh.study_summary`), from a DOI in the
  message, or from the research search over the message's terms.
  The checks are live: Europe PMC's own record of the paper (a
  Retracted Publication type and its linked retraction notice; the
  OpenAlex `is_retracted` flag is the fallback), and the later
  papers that cite it — Europe PMC's citation list, OpenAlex's
  cited-by list as fallback — published after it and classifying
  Strong (randomised controlled trial) or Strongest (meta-analysis)
  on the platform's scale, the three most recent. Where the record
  holds none of that, the reply is the plain sentence "No later
  study on this question found." A protocol with no study behind it
  (an anecdotal protocol) is answered with that fact instead.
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
  `text`, `date`, `vote_count` (integer, moved by `/line-vote` —
  added 2026-12-15). Storefront access PUBLIC_READ, publishable — this is
  what the theme's Reviews block renders under each review.
- Metaobject definition **Protocol Review** (`sfh_review`):
  `protocol_handle`, `protocol_title`, `member_id`, `member_name`,
  `worked` (boolean), `text`, `date`, `like_count` (integer, moved by
  `/review-like`), and — added for the 2026-12-17 build — `age_band`
  (single line text) and `sex` (single line text), written by `/review`
  when the reviewer gives them. The definition's `days_run` field
  (legacy, from the retired tracker) is written by `/review` again
  since 2026-12-17, as the count the reviewer gives with their vote.
  **Shopify step still owed: add the `age_band` and `sex` fields to
  this definition (both single_line_text_field); `days_run` already
  exists on it — verify its type holds a plain count.**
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
  (integer, starts 0, moved by `/suggestion-vote`), `date`,
  `population`, `outcome`, `why`, `category`, `comments` (the
  kinded comment log), `line_votes` (the per-line upvote counts
  for the comments log, moved by `/line-vote` — added 2026-12-15).
  Storefront access PUBLIC_READ, publishable — this is what the
  Study Suggestions board renders, sorted by `vote_count`.
- Metaobject definition **Article Submission** (`sfh_submission`,
  created 2026-12-15, definition id 42803855576):
  `title`, `authors`, `abstract`, `manuscript_url`, `category`
  (defined on the definition but unused — submissions store no
  category), `linked_suggestion`
  (optional — the numeric id of the `sfh_suggestion` the article
  answers), `member_id`, `member_name`, `institution` (optional —
  holds the form's Institution value),
  `status` (`received` on submission; the owner moves it to
  `in_review`, `accepted` or `declined` in Admin), `date`.
  Admin-only (storefront access NONE, not publishable) — written by
  `/submission` from the Submissions block on the member's own
  profile, read back by their owner only through `/submissions`,
  and read by the owner in Admin → Content → Metaobjects.
- Metaobject definition **Study In Progress** (`sfh_study`,
  definition id 42807492824): thirty-one fields — `question`,
  `researcher_name`, `researcher_id`, `institution`, `design_word`,
  `population`, `sample_target`, `outcome`, `started` (date),
  `expected` ("Month Year" text), `status`, `linked_suggestion`,
  `paper_url`, `updates` (the kinded log: `U | date | text` updates,
  `Q` / `A` lines for questions and answers), `category`,
  `control_group`, `blinding`, `preregistered`, `duration`,
  `co_researchers`, `results`, `effect_size`, `attrition`,
  `data_available`, `independent_variable`, `dependent_variable`,
  `instruments`, `data_collected`, `purpose`,
  `intended_implications`, `line_votes` (the per-line upvote counts
  for the `updates` log, `kind | date | author | occ | count` lines,
  moved by `/line-vote` — added 2026-12-15), `recruiting` (boolean),
  `recruit_criteria`, `recruit_link` (URL), `prereg_text` and
  `prereg_date` (date) — the recruiting and pre-registration fields,
  added to the definition 2026-12-17 and written by `/study-create`
  and `/study-status` from 2026-12-18. Storefront access
  PUBLIC_READ — this is
  what the In Progress page and each study's own page render.
  Written by `/study-create`, moved by `/study-status` and
  `/study-update` from the Researcher block on the researcher's own
  profile. The `updates` log also takes questions from any member
  (`/study-question`) and the owner's threaded answers
  (`/study-answer`), both posted as replies on the study's own page.
- Metaobject definition **Study Document** (`sfh_study_doc`,
  created 2026-12-17, definition id 44276842712):
  `study_id`, `researcher_id`, `kind`, `title`, `link` (URL),
  `body_text`, `expires` (date), `created` (date). Storefront access
  NONE, not publishable — the study's document folder, written by
  `/study-doc-add`, deleted by `/study-doc-remove`, read by
  `/study-docs` and by `/today`'s expiring-approvals prompt.
- Metaobject definition **Claim Request** (`sfh_claim`, created
  2026-12-15, definition id 42811719896):
  `suggestion_id`, `suggestion_question`, `researcher_id`,
  `researcher_name`, `institution`, `expected`, `status`
  (`pending` on request; the owner marks it `approved` or
  `declined` in chat/Admin), `date`.
  Admin-only (storefront access NONE, not publishable) — written by
  `/claim-request` from a suggestion's own page, swept into the
  owner's daily mail, never approved by the service.
- Metaobject definition **Search Term** (`sfh_search_term`) —
  **TO CREATE in Shopify before the data layer deploys** (the service
  writes it from `/search-log`; it does not create definitions):
  `term` (single line text), `surface` (single line text: `papers` /
  `claim` / `protocols`), `day` (date, the store-timezone day),
  `searches` (integer), `zero_results` (integer). One entry per
  (term, surface, day). Admin-only (storefront access NONE, not
  publishable) — the aggregates are anonymous by construction and are
  read back only through `/search-stats`.
- Metaobject definition **Paper** (`sfh_paper`) — **TO CREATE in
  Shopify before the data layer deploys** (entries are then created
  lazily by `/paper-comment` at publishable ACTIVE):
  `doi` (single line text — the paper's key: its normalised DOI, or
  `title:<normalised title>::<first-author surname>` for a paper with
  no DOI), `title`, `authors`, `journal`, `year` (all single line
  text), `comments` (multi-line text — the kinded comment log),
  `line_votes` (multi-line text — the per-line upvote counts, moved
  by `/line-vote`). Storefront access PUBLIC_READ, publishable — the
  thread is public reading; writing is member-only through the
  service.
- Metaobject definition **Protocol Submission**
  (`sfh_protocol_submission`) — **TO CREATE in Shopify before the
  data layer deploys**, all fields single line text except where
  noted: `creator_id`, `creator_name`, `title`, `category` (one of
  the six), `kind` (`research` / `anecdotal`), `science`
  (multi-line), `protocol`, `dose`, `timing`, `frequency`,
  `duration`, `discontinue`, `citation` (multi-line), `doi`,
  `abstract` (multi-line), `status` (`pending` on submission; the
  owner moves it to `approved` / `rejected` outside the service),
  `reason` (one line, set on rejection), `date`. Admin-only
  (storefront access NONE, not publishable) — written by
  `/protocol-submit`, read by the owner in Admin and swept into the
  daily mail like claims; the service never approves one.
- Customer metafield definitions (namespace `sfh`, type `json`,
  storefront PUBLIC_READ): `run_log`, `to_run`, `likes`, `lists`,
  `review_likes`, `following`, `suggestion_votes`, `viewed`,
  `line_votes` (added 2026-12-15: the reply and comment lines the
  member has upvoted, written by `/line-vote`), `username` (the
  member's chosen public name, written by `/username-set`),
  `paper_history`, `saved_papers`, `liked_papers` (added 2026-12-17:
  the member's paper interactions and shelves, written by
  `/paper-seen`, `/paper-save` and `/paper-like`),
  `review_defaults` (added 2026-12-17: the last age band and sex the
  member gave with a review, written by `/review` for prefill),
  `runs` (added 2026-12-17: the member's protocol runs, written by
  `/run-start`, `/run-day` and `/run-stop`), and the tiered-search
  fields (added 2026-12-18): `saved_searches` (the member's saved
  database searches, written by `/saved-search-save` and
  `/saved-search-delete`), `follows_search` (the member's author /
  journal / topic follows, written by `/follow-topic` and
  `/unfollow-topic`), `paper_notes` (the member's private notes on
  papers, written by `/paper-note`) and `api_key_hash` (the SHA-256
  hash of the member's API key, written by `/api-key-create`; the
  raw key is never stored). One more value is read
  but never written by this service: `tier` (the member's
  subscription tier — `ultra` / `pro` — written by the subscription
  wiring and read by `/protocol-submit`; it may live as a plain
  string metafield rather than json, and the reader accepts both).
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

One more optional key powers the site chat: `MUSE_API_KEY`, from the
owner's own account at dev.meta.ai (Meta's Model API). With it set,
`/chat` answers as Bane — Muse Wonder (`MUSE_MODEL`, default
`muse-wonder-1.0`; `MUSE_API_BASE_URL`, default `https://api.meta.ai/v1`)
grounded in the service's own protocol search and the live research
search. The key is read from the environment only, never logged or
stored. Without it, `/chat` keeps its keyword behaviour exactly, and a
failed model call falls back to those same keyword answers.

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

**For the 2026-12-17 data layer specifically**, three metaobject
definitions and two review fields must exist in Shopify before the
combined deploy (the service writes the types but cannot create
definitions): `sfh_search_term`, `sfh_paper` and
`sfh_protocol_submission` (field specs in "Where the data lives"
above), plus `age_band` and `sex` (single line text) added to the
`sfh_review` definition, whose existing `days_run` field should be
verified. The new customer metafields (`paper_history`,
`saved_papers`, `liked_papers`, `review_defaults`, `runs`) ride the
same `sfh` json pattern as the existing ones; `sfh.username` (from
the username build) is created with them if it is not already.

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
