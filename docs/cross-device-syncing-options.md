# Cross-device sync

Goal: one family's budget on several devices, with each family's data kept
apart by the server, and no password prompt each time the app opens.

Status: in progress. Steps 1 to 8 are done.

## Decisions

- **CouchDB, with a database per user.** `couch_peruser` gives each CouchDB
  user a database named `userdb-<hex(username)>` that only that user and
  server admins can open, and `configureSync` in `src/data/database.js`
  already targets it. There's no lock-in: CouchDB is an open protocol, so
  changing host is a replication.
  - Couchbase was rejected: Couchbase Lite JS would replace PouchDB, and the
    risks from vendor lock-in outweigh the benefits of using Couchbase.
  - DynamoDB was rejected: the sync would have to be written by hand.
    Amplify DataStore, AWS's ready-made version, reaches end of life May 1,
    2027.
- **One login per family.** Spouses share the credentials, so one user is
  one budget. The cost: one device can't be revoked without changing the
  password everywhere.
- **Generated transactions get fixed IDs** of the form
  `t-<source ID>-<period>`, so that two devices recording the same one make
  a single document, not two. If inserting one returns 409, it has already
  been recorded, by sync or before an interruption.
- **Signing in** takes a password once (`POST /_session`), which is never
  stored. After that, CouchDB's own `AuthSession` cookie carries the
  session. It's HttpOnly, set with `same_site = strict`, and
  `allow_persistent_cookies = true`. CouchDB (3.5.0, measured) renews the
  cookie on the first request after a tenth of its `timeout` has passed. The
  `timeout` is 10 days, so it renews within a day, and Safari's 7-day cap
  allows 6 days without use.
- **The app and CouchDB are sibling subdomains**, so the cookie is sent on
  cross-origin requests without a proxy, the same way locally and in
  production. Safari caps the cookie at 7 days because the two servers are
  in different IP ranges; signing in again after a week without use is
  acceptable.

  | | App | CouchDB |
  |---|---|---|
  | Local | `http://localhost:8080` | `http://localhost:5984` |
  | Production | `https://budget.<domain>` (Pages) | `https://budget-sync.<domain>` |

- **On iPhone, install the app to the home screen.** In a Safari tab, a
  site's IndexedDB is deleted after 7 days of Safari use without a visit to
  that site. An installed web app counts only the days it's used.
- Passkeys were considered as another option for handling authentication, but
  they did not seem to offer any advantages over CouchDB's `AuthSession` cookie
  and would have required more server-side infrastructure, and so were rejected.

## Steps

Each step is its own release PR. Groundwork comes first, and sync stays
hidden until the last step.

- [x] **1. Adopt budget-data 3.0.0.**
  A transaction not tied to an account omits `accountId`, and a negative
  amount is money going into a category. It's a major version because a
  2.x reader can rely on every transaction having an `accountId`. Update the
  spec version in the README's Data Structure line and in `AGENTS.md`.
- [x] **2. Record each refill as a transaction.** The refill in
  `src/data/budget.js` saves the category's new balance and month in one
  write, then adds a transaction with `who: "Monthly refill"`, no
  `accountId`, and `-budgeted` as both the total and the category amount.
  It is dated noon on the 1st, and its ID is `t-<categoryId>-<yyyy-mm>`.
  - Catch up one month at a time. A category with nothing budgeted advances
    without a transaction. An interruption can lose only a transaction,
    never the money or the month.
  - A new category's first fill is recorded the same way.
  - Deleting a refill reverses it through `unrecordTransaction`.
  - Two devices that refill offline and then sync end up with one identical
    refill, because PouchDB's deterministic revisions make the same change
    the same revision. A 409 on insert isn't handled yet.
- [x] **3. Give recurring occurrences fixed IDs.** `recordWhileDue` in
  `src/data/recurringTransactions.js` records each occurrence as
  `t-<recurringId>-<yyyy-mm-dd>`. It saves `nextDue` first, so an
  interruption can lose only an occurrence, never block later ones.
- [x] **4. Apply visual redesign to Settings page.** Settings is the last
  screen on the old design and should get the new design before users see it.
- [x] **5. Trial run of sync as it is today, locally.** No code and no release.
  Use `make db` with users A and B. Check that two browser profiles signed
  in as A sync both ways, that B sees nothing and gets a 401 or 403 from A's
  database, and what happens when A records an expense offline on both
  profiles in the same category. Run with Puppeteer through the Settings
  screen, in a script that was not kept. Found:
  - Two profiles signed in as A sync both ways within seconds, balances
    included.
  - B gets 403 reading or writing A's database, and a profile signed in as
    B gets nothing. A wrong password gets 401.
  - Offline expenses on both of A's profiles: no error while offline, and
    both synced about 3 s after reconnecting, with both transactions on
    both profiles. But the category conflicts, and the winning revision
    keeps only one expense's subtraction ($77.66 instead of $57.66), the
    same on every device. That is the category balances problem below.
  - `configureSync` passes `skip_setup: false`, so a mistyped server sends
    PouchDB trying to create a database, and the error says "You are not a
    server admin". Step 7 should skip setup, since `couch_peruser` creates
    the database.
- [x] **6. Derive category balances from transactions.** Step 5 showed
  that two offline expenses in one category keep only one subtraction. See
  `docs/category-balances-plan.md`.
- [x] **7. Sign in with CouchDB's session cookie.** The Settings form posts
  to `/_session`. `configureSync` drops the Basic Auth `fetch` wrapper, since
  PouchDB already sends cookies, and gets the username from `GET /_session`.
  The cookie settings are in `db-config/couchdb/docker.ini`. There is no
  sign-out.
- [x] **8. Resume sync at launch.** `resumeSync` in `src/data/sync.js` runs
  after start-up without holding it up. If `GET /_session` says the session
  is still valid, sync starts. If not, a "Sign in to sync" banner links to
  Settings, but only on a device that has signed in before, so sync stays
  hidden until step 11. An unreachable server shows nothing and is asked
  again when the browser comes back online. A session that ends mid-use (a
  changed password, or a phone that froze the app for over 10 days) shows
  the same banner, and dropouts show nothing, since PouchDB retries.
  - After a restart, `couch_peruser` replays every user change, and it stops
    for good at a deleted user whose database is gone. The UI suite purges
    its users instead. Step 10 should check this before users are ever
    deleted in production.
- [ ] **9. Pull before refilling.** In `startUp` (`src/App.svelte`), pull
  once (`replicate.from`) with a timeout of about 5 s before the refill and
  recurring step, then start live sync. Skip the pull immediately when
  offline or signed out. Also run the refill and recurring step after the
  first pull when a device signs in.
- [ ] **10. Production sync server.** Needs a domain, the Pages custom domain
  (a GitHub setting, so Matt's call), and a CouchDB host on
  `budget-sync.<domain>` with TLS, `couch_peruser`, CORS for
  `budget.<domain>`, and the cookie settings. Layerbase ($15/mo) needs
  checking for custom-domain support; your own server with Caddy (about
  $5/mo) supports one. The subdomain is `budget-sync`, not `sync`, so other
  apps can have their own. Set the app's default server per environment.
  Test on an iPhone with the app installed.
- [ ] **11. Show sync in the app.** Restore the gear button that's commented
  out in `src/views/Budget.svelte`.

Parts 2, 3, 6 and 9 are verified by Gherkin scenarios, with the wording
approved before any steps are written. The UI suite syncs through CouchDB,
each device a browser context of its own, so the fixed-ID scenarios have two
devices make the same change offline and then sync. Steps 7 and 8 are
tested the same way rather than by hand.

## Not solved here

- **Merging existing data.** Signing a device that already has its own data
  into an account would either merge two budgets or discard one of them.

## Sources

- [CouchDB: database per user](https://docs.couchdb.org/en/stable/config/couch-peruser.html)
- [CouchDB: auth config (cookie, JWT)](https://docs.couchdb.org/en/stable/config/auth.html)
- [CouchDB security](https://docs.couchdb.org/en/stable/intro/security.html)
- [Safari 16.4 IP-based cookie cap](https://louder.com.au/2023/07/06/apple-itp-targets-http-cookies-with-7-day-cap/)
- [Couchbase Lite JS release notes](https://docs.couchbase.com/couchbase-lite-javascript/current/releasenotes.html)
- [Capella free tier](https://docs.couchbase.com/cloud/get-started/create-account.html)
- [Layerbase: serverless CouchDB](https://layerbase.com/blog/serverless-couchdb)
- [Amplify DataStore deprecation (via RxDB)](https://rxdb.info/articles/alternatives/aws-amplify-datastore-alternative.html)
