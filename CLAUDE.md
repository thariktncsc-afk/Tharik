# TNCSC CRS — working notes for Claude Code

Statement management for Tamil Nadu Civil Supplies Corporation ration shops
(Madurai region). These are real government supply records — the figures end up
on statutory statements, so a wrong number is worse than a missing feature.

Most of what follows is here because it already cost someone a day.

## The one thing to understand first

The app is React (Next.js App Router) end to end. Every screen lives under
`src/app/(app)/*`; `/` just redirects to `/dashboard`.

**`src/legacy/` is not a second app. It is the source of the statement
engine** — 13 files, all that survives of the original single-file build.
Nothing in it runs in the browser as a script any more. It exists because
`tools/build-stmt-module.mjs` concatenates it into two importable modules:

| Generated | From | Used by |
| --- | --- | --- |
| `src/generated/statements-legacy.js` | 11 files | `/api/statements/render` (Node) |
| `src/generated/dss-legacy.js` | `17-dss-export.js` | Daily Entry's DSS export (browser) |

`DSS_A` / `DSS_B` are additionally sliced out of `03-daily-entry.js` for both
preludes, which is the only reason that file is still here.

Regeneration is wired into `predev` / `prebuild`, so the modules cannot drift
from their sources. **If you edit anything in `src/legacy/`, run
`npm run verify:statements` before you believe it.**

## Why the statement code is still legacy JavaScript

These are statutory print formats. `12-statement-builders.js` alone is 1,827
lines of string building whose output ends up on government paperwork, and
`golden/statements/` holds 306 snapshots of exactly what it produced before the
conversion. `npm run verify:statements` renders every shop × section through the
generated module and diffs byte-for-byte against them.

That check is the safety net, so:

- **Don't rewrite the builders in TypeScript for tidiness.** The rewrite buys
  nothing a user can see and risks a silent digit change on a statutory form.
- Prefer a **new numbered file at the end** that overrides an earlier function,
  the way `22-allotment.js`, `26-crs29.js` and `39-staff-roles.js` already wrap
  `stmtGetData`. Add it to `FILES` in `tools/build-stmt-module.mjs`.
- The legacy files are **classic-script style** — `var`, hoisting across the
  whole block, later definitions overriding earlier ones. That still holds
  inside the generated factory function, which is one concatenated scope.
- Symbols from files that no longer exist are supplied by the generator's
  `PRELUDE`. If you hit a `ReferenceError` after adding a file, that's where it
  goes — not into a resurrected engine part.

Historical note: this used to be a two-app repo (a legacy browser engine at `/`
alongside the React routes), guarded by a `verify:parity` check against the
original `TNCSC_CRS_Demo_19 (1).html`. The legacy UI and that check are gone;
the golden snapshots replaced them, and are the stronger guarantee because they
check rendered output rather than source text.

## Database

Supabase Postgres. Everything goes through Next.js route handlers — the browser
never talks to Supabase directly.

`crs_state` holds the engine's stores verbatim as JSONB, one row per
`(scope, store_key)`, with a `version` column for optimistic locking. Monthly
keys are `<crsId>_<month>_<year>` (e.g. `23_6_2026`); daily entries are
`<crsId>_<date>`. Masters use `__`-prefixed keys: `__shops`,
`__commodityMaster`, `__crsMaster`, `__holidays`, `__config`, `__counters`,
`__accounts`.

`users` is a real table (migration `0002`) with bcrypt hashes via pgcrypto.
`crs_state_audit` records every write.

Migrations in `supabase/migrations/` are **not run on deploy**. Pushing to Vercel
ships the frontend only — run the SQL against the live database yourself, or the
app 500s against an older schema.

### RLS posture

RLS is enabled on every table with **no permissive policy**, deliberately. The
app keeps its own login rather than Supabase Auth, so there is no `auth.uid()` to
write a policy against. The publishable key can read nothing; all access goes
through route handlers holding the secret key.

`security definer` functions need `set search_path = public, extensions` —
Supabase keeps pgcrypto in `extensions`, and pinning to `public` alone makes
`crypt()` invisible inside the function body.

**Postgres grants EXECUTE on new functions to PUBLIC by default.** Revoking from
`anon` by name is not enough — revoke from `public` first, then grant to
`service_role`. Migration `0003` exists because both auth functions were briefly
world-callable, `set_user_password` included.

## Auth

Sign-in is decided **only by the database**. `POST /api/session` verifies through
`verify_login()`, and the engine then calls `enterApp()` directly with the
account the server returned. The hardcoded `p !== 'pds123'` check still sitting
in ported `07-auth.js` is dead code — do not reintroduce a client-side password
check.

`username` is deliberately **not unique**: a shop username maps to both its Bill
Clerk and its Packer (`crs7`, `crs20`, `crs23`, `crs24`, `crs25`). Sign-in is a
two-step for those — the first call returns `needsRole` plus candidates and **no
cookie**, the second binds the session to the person chosen. Never make an
authenticated call between those two steps; there is no session yet. That bug
looked like "invalid credentials" and took a while to find.

Every seeded account still shares the password `pds123`.

**A sign-in never hangs.** `login()` (authClient.tsx) abandons the request
after `SIGN_IN_TIMEOUT_MS` (20 s) and says so, and the login page always takes
the button back from "Connecting…" (try/finally) — it used to wait for ever on
a request that never answered. The sign-in's activity-log row is written with
`after()`, so the answer no longer waits for three log round trips.

**A sign-in the server accepted either opens the app or says why it
cannot** (office, 2026-09-28; `npm run verify:sign-in`, add
`--base=http://localhost:3000` for the flow in Chrome, desktop and phone).
An administrator (the ADMIN account, signing in by its phone number) pressed
Sign In 19 times in 33 seconds: `verify_login` accepted every one — the
activity log has 19 "Signed in" rows — but the browser kept no session
cookie, so each "yes" went to /dashboard, the middleware (cookie presence)
sent it back to /login, and the page said nothing: "Connecting…" for a
moment, then the same form. Shop users signed in normally the same day, so
it was that browser, not the server or the account.
- The answer now also sets `crs_signed_in=1` (`sessionMarker.ts`): the
  session's own attributes, not HttpOnly, carrying no identity. No marker
  after a yes → one GET /api/session; still no session → *"…this browser
  did not keep the sign-in… allow this site under Cookies and site data…"*.
  A kept sign-in costs nothing extra.
- The page's first "who is signed in?" check could answer AFTER a sign-in
  (a cold server) and set "signed out" over it; an `epoch` now discards an
  answer older than the latest sign-in or sign-out.
- The login error box was pale pink (`#FCA5A5`) on the WHITE card — close to
  invisible, so even a wrong password looked like no answer. Now dark red on
  light red, `role="alert"`.

**A shop's sign-in username is the shop's — `crs8` — never the person's
name.** The Users screen's Add / Edit form used to send `username: name` on
every save, so editing an account silently renamed its login: on 2026-09-22
an admin edit of CRS 8's Anand turned `crs8` into `Anand`, and `crs8` /
`pds123` answered "Incorrect username or password" (verify_login found no
row — its `lower(username) = lower(input)` match was never the problem).
`signInUsernameFor()` (engine/staffAssignment.ts) now decides: a new account
takes `crs<N>`; an edit sends no username, unless the account moves shop,
when a shop username follows it as a transfer does. #5016 was restored to
`crs8` (backup in `backups/user-5016-…`). `npm run verify:staff`.

## Paid downloads

Shop users pay per sheet before a statement can be opened; **ADMIN downloads are
always free**. There is no gateway — the customer pays into the office's UPI
handle, types the UTR back, and an admin matches it against the bank feed and
approves. Every approval is a human decision, and `decided_by`/`decided_at` on
`payment_orders` is the only thing standing behind it.

Tariff (migration `0004_payments.sql`, editable in Settings): **₹40 per sheet
inclusive of GST**, so 13 sheets = ₹520 and 14 = ₹560; **DSS ₹5 per day plus
GST**; GST 18%. A *sheet* is a statement section, not a printed copy — the four
sections with `copies: 2` still cost one sheet. **CRS 29 has twelve sections**,
not thirteen, so `13` is never hardcoded: counts come from
`engine.sectionsFor(crsId)`.

**Money is stored in paise as integers.** Rupee floats do not survive being
totalled and reconciled against a bank statement.

### Where the gate actually is

`/api/statements/render` and `/api/statements/pdf` — and both run the ONE
gate in `lib/statements/renderServer.ts` (`buildStatements`: validate →
`authorise()` before anything is built → re-derive what the shop may ask for
→ build exactly those). Do not give either route its own copy: a second copy
of the gate is one forgotten check away from a free statement. The /statements page used to build
sheets in the browser, which made any React gate advisory — the document was
already in the page. The builders now run under Node in
`src/lib/payments/server.ts` (`loadStatementEngine`), reading crs_state
directly, and **the page no longer imports the statement engine at all**. Do not
put it back: that one import is the difference between a paywall and a disabled
button.

Preview, Print and Excel all take that route because they are the same document.
Gating only the download would collect nothing — Print → Save as PDF is free.

The builders themselves are unchanged; only their location moved.
`npm run verify:statements` still proves every section byte-identical,
and that is the check that matters after touching anything here.

**The DSS export is the exception.** It is still assembled in the browser: the
styled .xlsx needs `xlsx-js-style`'s borders and fonts, which the `xlsx` in this
project cannot write, and shipping a DSS with its formatting stripped is a worse
regression than a weaker gate. Its check is server-verified but client-enforced.
`xlsx-js-style` is now a dependency (the statement Excel export uses it), so
closing that gap is just a matter of porting `downloadDSSExcel()` server-side,
shimming `XLSX.writeFile` to capture the workbook instead of writing it.

### Which dates get a DSS page

One page per shop per date (`src/lib/engine/dssDays.ts`): every day sheet,
plus a page **worked out when the DSS opens** for every date with Receipt
Register receipts and no sheet — Opening carried from the chain, that date's
receipts, Sales 0, Closing = Total. Never stored, so a receipt added, edited or
deleted, or Sales saved on that date later, changes it at once and cannot
duplicate (saving Sales makes the real sheet, which already carries the
register receipt, the one page). Skipped: months keyed on Monthly Entry (the
projection already states them) and receipts before a shop's first sheet. The
DSS fee (`daysWithEntries` in `/api/payments`) counts the same set, so a shop
pays for exactly the pages it gets. The legacy DSS builder is unchanged — it
is handed the augmented entryStore. `npm run verify:dss-days`.

**Every page is the day as the chain works it out** (2026-12-24,
`dssEntryStore`). The DSS reads Opening and Receipt off the sheet, and a
stored sheet is a copy that can lag the register (see "A save that lands in
part never drops the rest"). So the sheets are first run through the rebuild
every save uses (`rebuildChain`, in memory, never stored): Opening carried, a
fixed Opening kept, Receipt the register's, that date's inspection, Total,
Closing. Sales and everything keyed are untouched, and a Monthly Entry
projection is handed over as it is. A sheet already in step comes back
unchanged, so the DSS now always equals Daily Entry's screen.

### The DSS viewer on a phone

`17-dss-export.js`, the viewer's own CSS: an `@media screen and (max-width:560px)`
block (office, 2026-09-22). The title and the Excel / Print-PDF / Close buttons
wrap into two rows; the table sits in `.dss-tbl-wrap` and scrolls inside it,
sized to its content (≈ 770px — a fixed width cut the Tamil headings), with the
commodity column pinned while it scrolls. Markup is the same apart from the
wrapper and `dssv-*` class names, so every figure is identical (all 10 of CRS
19's September pages compared old vs new), and tablet, desktop and the printed
page lay out exactly as before (compared position for position at 768 and 1280).

### The DSS prints one full A4 sheet per day

Office, 2026-10-29 (`17-dss-export.js`, the viewer's `@media print` block).
The printed / PDF DSS filled only the top ~60% of the page, small and
narrow.
- **The cause**: the app behind the viewer was hidden with `visibility`,
  which still takes up its width, so the printed document was wider than
  the paper and Chrome shrank every page to ~81%. On paper the viewer is
  now the only thing laid out (`body>*:not(#dss-viewer){display:none}`).
- **The page**: `@page A4 portrait, 8 mm margins`; each `.dss-page` is
  280 mm tall (1 mm spare) as a column. The title, the box and the meta
  line keep their size; the table takes the height left, so its rows
  stretch down to the C A/C line and the signature.
- **Widths on paper**: A4's printable width (≈ 733 px) is narrower than
  the screen's 840 px page, so the columns are re-set on paper so every
  figure and word is whole (விலையில்லா and the headings were clipped on
  screen too): S.No 48, commodity 156 (a long name wraps), rate 92,
  amount 100, the five quantity columns share the rest; table type 12.5 px,
  headings 9.5 px (a long heading may break), units 8.5 px.
- **Print only**: the markup, every figure, the screen view (840 px, 13 px
  cells) and the .xlsx are unchanged; the DSS verifies pass unchanged.
- Localhost, read-only live copy, the app's own viewer printed to PDF by
  Chrome (CRS 8 Oct 18 days, CRS 19 Oct 20, CRS 29 Sep 9, CRS 5 Sep 4):
  one A4 portrait page per day, text from 14–15 mm to 287 mm of 297, the
  title on one line, no cell clipped, the table never overlapping the
  C A/C line.

### The DSS prices sales at the SAVED rate

`DSS_A` / `DSS_B` are sliced out of `03-daily-entry.js` by the module builder,
**rates and all**, so every rate in the generated engine is frozen at whatever
was compiled into that file. The office moved CIS to ₹10.00 on the Commodities
screen on 2026-09-22 and every DSS page went on printing 12.00 — and pricing
the day's salt sales by it (office, 2026-09-26).

The DSS engine now takes `ctx.commodityMaster` (Daily Entry passes
`__commodityMaster`, read when the DSS is opened) and **overwrites the rate of
any commodity the master names**, in `DSS_EPILOGUE`. One preview, one Excel
export, one print — all three read the same list, so they cannot disagree.

- **Only the rate.** Which commodities exist, their order, their Tamil labels
  and which are free stay the engine's; a master row for a commodity the DSS
  has no line for adds nothing. A missing, blank or non-numeric rate leaves
  the compiled one; a rate of `0` is a rate.
- The lists are created fresh inside each `createDssEngine` call, so the
  override cannot leak between instances.
- Live, 2026-09-26: **CIS is the only commodity whose saved rate differs from
  the compiled one** (10 vs 12) — every other rate and free flag already
  agrees, which is why this changes exactly that one figure.
- **The statement engine still uses the compiled rates** (`c.rate` in
  `12-statement-builders.js`, e.g. the Sale Tax sheet), so a statement prints
  CIS at 12.00 while the DSS now prints 10.00. Same fix would apply — the
  statements were left alone because their output is checked byte-for-byte
  against the goldens and that is the office's call.

`npm run verify:dss-rates`.

### The DSS TOTAL row, and what the C A/C line states

Both changed on the office's asking (2026-09-26); `npm run verify:dss-totals`.

- **The TOTAL row carries the money alone.** It used to add the kilo columns
  down the page — opening + receipt + total + sales + closing — figures the
  form does not ask for. Those five cells are now blank (their ruled box
  kept), and the row keeps its number, its மொத்தம் label, ரூபாய் and the
  amount. Both TOTAL rows: the main one and the police one.
  `sectionRows` / `writeSection` still add the sums up; nothing prints them.
- **The C A/C line is the money BANKED for that sales date**, read from the
  day sheet's own deposits (`dssRemitOf`, the same reading as
  `engine/remittance.ts` `txnsOf`: the `remits` array, else the single
  `remitAmount` an older sheet carries). It used to be `A.total + B.total`,
  the day's sales priced out — CRS 8's 21-09-2026 page said **4639.50** where
  the shop had banked **4640**.
  - Every deposit on the date counts, Cereal and Non-Cereal alike: the line
    states what reached the bank, and shops key Non-Cereal only, so a
    cereal-only reading would print 0.00 on nearly every page.
  - An administrator's correction, an added deposit and a removed one all
    land in that array, and the sheet is read when the DSS is opened — so the
    next DSS shows them, and nothing is cached. A date with no deposit prints
    **0.00**, which is what the shop banked.
- Preview, Print/PDF and the .xlsx (D–H of rows 35 and 43, G45) all changed
  together; the commodity rows, the rates and the OB→CB arithmetic are
  untouched.

### C.Box and Poly print Sales only on the DSS

Office, 2026-10-16 (`17-dss-export.js` `DSS_SALES_ONLY`, `npm run
verify:dss-sales-only`).
- **The fault**: the DSS printed C.Box / Poly with a NEGATIVE Opening,
  Total and Closing. CRS 1's one 22-box sale on 30-09 showed −22.000 on
  every October page, with no sale on any of them.
  - These two rows hold no stock on the sales grid: their bags are Gunny
    Stock Management's (see "C.Box and Poly: the sale is the Gunny issue").
  - So the day sheet's Closing for them goes below 0 with every sale, and
    every later day carries it as its Opening.
  - Daily and Monthly Entry already hide those four cells (`SALES_ONLY`).
    The DSS printed the stored figures.
- **Now** the DSS prints the two rows as Sales only, in the preview, Print
  and the .xlsx alike:
  - Opening, Receipt, Total and Closing are blank.
  - Sales is the day's saved sale when it is above 0. A 0 or no entry
    prints blank, as every 0 on the DSS does. A negative is never printed
    or priced.
  - Rate is unchanged, and Amount = Sales × rate.
- **Display only**: the day sheets, Monthly / Daily Sales, Gunny, the
  Receipt Register and the statements are untouched.
  - Every other row prints as before, real negative stock included
    (CRS 25 Palm Oil 06-10 still shows its −74).
  - `DSS_SALES_ONLY` is a copy of `SALES_ONLY` (commodities.ts); the
    verify checks the two match.
- **Live, read only, 2026-10-16**: every DSS page of every shop, rendered
  with the engine before and after (389 pages, receipt-only days included,
  32 shop-months):
  - 220 C.Box / Poly rows changed, all of them only in Opening / Receipt /
    Total / Closing; 0 negatives left.
  - Their 38 real sales print the same quantity and amount.
  - 0 other rows, 0 TOTAL rows and 0 C A/C lines changed. In the .xlsx, 590
    C.Box / Poly stock cells changed and 0 other cells.

### C.Box and Poly carry nothing, and print Sales only on the statements

Office, 2026-11-01 (`stockChain.ts`, `monthlyRollup.ts`, `nosRow` /
`emptyRow` in `12-statement-builders.js`; `verify:gunny-sync` §7,
`verify:reconcile` §7).
- **The fault**: CRS 15 October's Page 2 printed C.BOX Opening and Total
  **−71**, P.GUNNY **−20**: September's sales, carried.
  - These rows hold no stock on the grid (their bags are Gunny Stock
    Management's), so a day's Closing is 0 − sales.
  - The day chain carried that into the next day's Opening, so every month
    after the first opened below zero (live: 613 day-sheet rows, and every
    shop's October and November month rows).
- **The calculation now**:
  - The chain carries nothing into EMPTY_BOX / EMPTY_BAG
    (`buildChainIndex`, `walk`). Every day opens them at 0, so a sale is
    that day's alone.
  - The roll-up opens the month at 0 for them, whatever an older stored
    first sheet says.
  - Closing stays 0 − sales, the grid's own arithmetic, which the stock
    guard keeps; nothing shows it.
- **The statements**: CRS Page 2 (rows 21 / 22) and Cost Com print Sales,
  rate and amount only. Opening, Receipt, Total and Closing are blank. Sale
  Tax was already Sales only, and the DSS since 2026-10-16.
- **Unchanged**: every sale, every amount, TOTAL, EXCESS, the
  reconciliation, Gunny (its Issues are these sales), the PV (Gunny rows)
  and 50 KG SS.
- **Live, read only**, every section of every shop, September and October,
  before and after:
  - only Cost Com (29 shops, both months) and Page 2 (17 shops, October)
    changed, in those two rows only;
  - CRS 15 October reads C.BOX 72 / ₹43.20 and P.GUNNY 21 / ₹52.50. Preview
    = PDF.
- **Stored sheets**: the old negative Openings stay in the database until
  rewritten. Every reader now ignores them, and the next save of a day
  re-carries the days after it. `node tools/repair-stock-chain.mjs
  [--write]` rewrites them all at once. Dry run 2026-11-01: 318 day sheets
  in 17 shops, only these two rows' Opening / Total / Closing, sales kept.

### Payment Access Control (shop-wise switches)

`/payment-access` (admin only) sets, per shop, whether the **DSS** and the
**Statements** need paying for — two independent switches
(`src/lib/payments/gate.ts`, crs_state `__paymentGate`, written only by the
admin-only `/api/payments/gate`, never by `/api/state`). **Unset = Payment
Required**, i.e. the behaviour before the switches existed. The global
`payment_settings.enabled` still sits above them: charging off = everything
free. Enforced on the server: `authorise()` in `/api/statements/render`,
`/api/payments/access` (`free` = Statements, `dssFree` = DSS — keep them
apart; Daily Entry's DSS button must read `dssFree`), and order creation
refuses a shop whose switch is OFF. Switches never touch orders or approvals.
Each change is an activity-log row (`Payment Access`, `ON → OFF`), bulk ones
too, one per shop. The Statements page and this page re-read on a live-sync
change to `__paymentGate`. `npm run verify:payment-gate`.

### Payment Management and the shop's UPI reminder

Office, 2026-10-16 (`src/lib/paymentMgmt/`, `/api/payment-management/**`,
`npm run verify:payment-mgmt`). What each shop OWES the office, apart from the
paid downloads above. **No migration to run.**
- **Where it is**: the Payments screen, as the office asked ("i need that in
  this screen") — never a sidebar page of its own.
  - **Administrator**: tabs ✅ Download Approvals (the queue, unchanged, the
    default), 💰 Payment Management, ⚙️ UPI & Reminder Sound. `?tab=management`
    / `?tab=settings` open those; an address naming neither (the sidebar, a
    bell link `?id=<order>`) goes back to the queue.
  - **Shop user**: a Payment Reminders card above its own requests, once the
    shop has been reminded (`_reminders/ShopReminders.tsx`).
- **An obligation** is one shop × month × type: Monthly Statement, PV
  Statement, Previous Month Balance (one each per shop-month, 409 for a
  second) or Other (any number, with a title). The administrator types the
  amount due; nothing is assumed per shop.
  - **Combined types** (office, 2026-10-17): Monthly + PV, Monthly +
    Previous Month, PV + Previous Month, Monthly + PV + Previous Month. ONE
    record with ONE amount (office's choice) — its parts are not tracked
    apart. `PM_TYPES[].parts` says what each covers, and a shop-month may
    hold a part only once (`overlapOf`): a Monthly Statement beside a
    "Monthly + PV" would bill the Monthly twice, so the second is refused
    (409, the form warns first). Other is never blocked. Reference codes
    MSPV / MSPB / PVPB / MSPVPB.
  - **Payments are entries, never overwritten**: date, amount, UPI / cash /
    other, UTR, remarks. A correction keeps what it replaced (`edits`); a
    payment entered in error is voided with a reason, never deleted.
  - **Balance = due − paid, worked out, never stored.** Paid at 0. A payment
    above the balance, or a due below what is paid, is refused.
  - **Money in paise.** Rupee text is parsed on the server (`parseRupees`:
    digits, at most two decimals — no commas, signs or `1e3`).
  - Delete only while it has no payment and no reminder.
- **Stored in `crs_state` scope `payment_mgmt`** (`pmob:<id>`, id
  `<crs>-<year>-<month>-<type>`, e.g. `1-2026-10-pv`; `pmset:media`), under
  `version` like `pv_upload`. Never `'global'`, so /api/state, live sync,
  clears and the backfill never see it. Files (QR, sounds) go to a PRIVATE
  bucket `payment-media`, created on first use; what a file is comes from
  its bytes (PNG / JPEG / WEBP; MP3 / WAV / OGG / M4A), never SVG or HTML.
- **The UPI ID is the one `payment_settings` row the paid downloads use** —
  one office UPI ID. Its save writes ONLY `upi_vpa` / `upi_payee_name`; never
  the full-replace `/api/payments/settings` (it would reset the tariff). A
  blank or malformed UPI ID is refused (blank would make downloads free).
- **Send Reminder** → one notification to THAT shop's active BC and Packer
  (`notifyShopPayment`, type SYSTEM, urgent, status `sent` — not `pending`,
  or 0007's index would swallow a repeat), link `/payments?ob=<id>`. Each send
  is a new reminder with the figures of that moment; payments are never
  touched. A paid obligation is refused (409); nobody at the shop → 400;
  notifications not installed → 503.
- **The shop's reminder** (`PaymentReminderPopup`, mounted beside
  MessagePopup): within a beat (the bell's inbox topic), full screen on a
  phone. Month, type, due, paid, balance, the office's words ("…the October
  2026 PV statement is ₹350. Please complete…"), the uploaded QR (none
  uploaded → none shown, never a made-up one), the UPI ID with Copy, and
  Google Pay (`tez://upi/pay?`), PhonePe (`phonepe://pay?`), Paytm
  (`paytmmp://pay?`) and Other (`upi://pay?`) — one query, from `upiUri`,
  payee / amount / reference pre-filled. An app that does not open says so
  and points at the QR; a computer is told to scan with a phone.
  - **The sound**: the active uploaded sound on a loop, else a beep. Only OK
    acknowledges — showing, sounding and the tap that unblocks sound record
    nothing. Autoplay blocked → "🔇 Tap anywhere to turn on the reminder
    sound", and the next tap starts it. One tap is five events (pointerdown
    … click), each starting it again: only a STOP silences it (`stops`), or
    the tap could leave it silent. A file the phone cannot play falls back
    to the beep (its AudioContext is unlocked inside the tap). The file
    route answers byte ranges (206) — an iPhone will not play a sound
    served whole.
  - **OK** stamps every waiting reminder of that obligation (`ackAt`, who)
    and that person's notification; it changes no money. Another phone of
    the shop closes its reminder on the `paymgmt` live topic.
  - It stays on the shop's Payments screen and in its notifications to
    reopen; a paid one shows "Fully paid" and no app buttons.
- **Permissions on the server**, every handler: administrators only, except
  `/mine` and `/mine/ack`, whose shop comes from the session alone. Another
  shop's obligation answers 404. A shop user may fetch only the current QR
  and the active sound.
- **Activity log**, module `Payment Management`: entered, edited, payment
  recorded / corrected / voided, reminder sent, `acknowledged` (new action),
  UPI ID, QR, sounds. UTRs and remarks go in `changes`, never the summary.
- **Live sync**: topic `paymgmt` (`pmFingerprint`: every version for an
  administrator, the shop's own otherwise).
- Localhost, the REAL handlers on their memory store, a read-only live copy,
  three browsers (admin, CRS 1's BC on an Android phone, CRS 2): the
  office's ten scenarios — ₹350 PV entered; reminder to CRS 1's BC + Packer
  only; QR, ₹350 and the four links on CRS 1; the sound loops and OK stops
  it; CRS 2 sees nothing and is refused (403 / 404) on every route;
  ₹200 → ₹150 Partly paid; ₹150 → ₹0 Paid, reminders refused; a reload
  keeps all; Monthly ₹500 / ₹100 beside the paid PV; ₹500 against ₹150
  refused, and tapping Google Pay records nothing — plus autoplay blocked,
  then a tap. No sideways scroll at 375 px.
- **Not proven here**: the Supabase store (bucket, `.contains` filter, the
  UPI-only update) — the first deploy is the test; and the app buttons on a
  real phone (Android intents, iPhone).

### Gotchas

- **The payee VPA is NOT in `__config`.** Any signed-in user can write crs_state
  through /api/state, so a shop user could redirect every payment to their own
  handle. It lives in `payment_settings`, written only through the admin-only
  `/api/payments/settings`.
- **Entitlement is per SHOP, not per user.** crs9's Bill Clerk and Packer are
  two users behind one shop; billing that shop twice for one month would be
  indefensible.
- **Approvals accumulate.** Buying three sheets today and ten tomorrow leaves
  the shop entitled to all thirteen, re-downloadable without paying again.
- **Prices are frozen onto the order.** Changing the tariff must not
  retroactively alter what someone already paid.
- **The server never reads an amount from the request.** It takes only *what* is
  being bought and re-derives the price from the settings row.
- **`Math.max(0, NaN)` is NaN, not 0.** Quantities go through `units()` in
  `pricing.ts` before touching money — a NaN reaches the customer as a "₹NaN"
  price tag and lands an unreconcilable amount in the ledger.
- Missing `payment_settings` (0004 not run) falls back to charging **off**, so a
  migration gap makes downloads free rather than locking shops out of statutory
  paperwork.

## Two ways to key a month — and the projected day sheet

A shop keys its month either **by day** (Daily Entry; the sheets accumulate
into Monthly Entry and lock their rows) or **by month** (straight into Monthly
Entry). Never both. `src/lib/engine/monthProjection.ts` is the rule.

A month keyed by month has no day sheets, and two things only ever print from
day sheets: the DSS, and the two date-wise statement sections. So the
month-close (the save button) writes the month out as **one day sheet dated
the last calendar day**, marked `__projection`, plus the manual rows'
adjustments into `inspectionStore` on that date, marked the same way — the
DSS recomputes a day from inspectionStore and ignores a sheet's own
total/close, so without them it would disagree with Monthly Entry.

- **The roll-up never reads a projected sheet.** It is an output of the
  month's manual values. Read back, it would lock every row as "from Daily"
  and the shop could never correct its month again — and once a real sheet
  was keyed, the month would count twice.
- **Saving a real day sheet drops the projection** for that month. That is the
  exclusivity rule, enforced in code, not by convention.
- **An inspection alone no longer locks a row.** The original engine's rule
  was `days > 0 || excess || shortage || transfer`. Monthly Inspection lands
  on the last day, so under that rule recording a shortage wiped the month to
  zeros. Now only a keyed day sheet makes a row `'daily'`; adjustments
  overlay the manual row — replaced, not added, because after a save the
  manual row already holds the same sums.
- Monthly Inspection is the Daily Entry overlay with a month `context`; the
  record is keyed by the last calendar day in both modes. One store, one key,
  nothing to sync.
- Remittance and gunny are NOT copied onto the projected sheet. Their monthly
  stores already carry them and the statements fall back to those; a copy
  would be summed twice.

**A month opens where its FIRST day sheet opens** (office, 2026-09-29;
`dailyRollupForMonth`). The roll-up used to take a commodity's Opening from
the first sheet on which it had a NON-ZERO figure, so a commodity that opened
the month at 0 took its Opening from a later day that already carried a
receipt the month also counts as Receipt — counted twice. CRS 8 CIS: 0 on
01-09, 100 received on the sheet-less 15th, sold on the 21st — published as
Opening 100 + Receipt 100 − Sales 100 = Closing 100, where the shop held 0.
Now the Opening is the first sheet's, zeros included, less anything received
or adjusted on the month's sheet-less days before it (the chain carried those
into it). Found on live data the same day: CRS 8 (BRA, PHH BRA, AAY, CIS),
14 (NPHH FRK), 19 (PHH BRA, AAY), 20 (the four police lines), 30 (RRA, CIS,
RFFS) — every one now closes where its last day sheet does and the old
figure did not. `verify:rollup` allows exactly that difference from `dev`
and nothing else, and carries the CRS 8 case. CRS 8's stored CIS row was
rewritten with `node tools/republish-month-rows.mjs --crs=8 --month=9
--year=2026 --ids=SALT_CIS [--write]` (a Daily-keyed row only, and only if
the republished Closing equals the last day sheet's; backed up); the other
rows follow on the next render or Monthly Entry save.

**The goldens cannot see any of this.** `verify:statements` renders from the
stored `monthlyStore` and never runs the roll-up — but production does
(`server.ts` rebuilds the month before rendering), so a roll-up change
reaches every statement unnoticed. `npm run verify:rollup` covers the gap:
the roll-up at `dev` and the working tree must publish identical figures for
every live month, plus the two-mode rules as synthetic months. Run it after
touching `monthlyRollup.ts` or `monthProjection.ts`.

32 of the 35 live months are keyed by month (the imported workbooks). They
are projected only when someone presses save on them — never on open.

## Notifications

`notifications` + `notification_recipients` (migration `0005`). One mechanism
for every approval: a module words its request (`src/lib/notify/core.ts`) and
calls `notifyApprovalRequested` / `notifyApprovalDecided`
(`src/lib/notify/server.ts`). `src/lib/notify/approvals.ts` holds the two that
exist — payments and clear requests. A future approval module adds a wording
pair there; no schema change.

- **It never breaks an approval.** Both approval calls swallow their own
  failures, the tables not existing included. Only `sendMessage` throws.
- **The requester is the sender of the request notification.** That is how a
  decision finds who to tell, for any module, without each one carrying its own
  requester column.
- **Payments notify on submit, not on create** — an unpaid `pending` order is
  nobody's to approve. **A clear tells its requester only once `cleared`**:
  approval can still fail back to pending.
- **Scoping is by query** (`recipient_user_id = session.userId`), never
  load-then-filter. No notification route takes a user id.
- **Read times are first-write-wins.** `markPatch` never moves a timestamp, and
  only the person's own action — open, mark read, acknowledge — sets `read_at`.
  A poll sets `delivered_at` and nothing else; a popup appearing sets nothing.
- **Polling, not Supabase Realtime, on purpose.** RLS is on with no policy
  (there is no `auth.uid()`), so a subscribed browser receives nothing. Making
  it receive would mean a policy exposing every shop's notifications to the
  public key, or a guessable broadcast channel — and either breaks "the browser
  never talks to Supabase". The bell rides the live-sync beat: `/api/sync
  ?topics=inbox` answers `<unread>:<newest recipient id>` for the session's
  user (`inboxBeat`), and a change makes the bell fetch its summary — so a
  badge moves within ~4 s. A 30 s poll, focus and the person's own actions
  are the fallbacks.
- **One request, one notification.** `notifyApprovalRequested` skips a
  request that already has a `pending` notification, and migration `0007`
  says the same with a partial unique index (a 23505 is treated as "already
  there"). A result is skipped if one with the same decision was already sent
  since the latest request notification. A payment rejected and resubmitted is
  a new request, so it is notified again.
- **Waiting requests are backfilled.** An administrator's first summary per
  server process announces every `awaiting_approval` payment and `pending`
  clear request that has no notification (`backfillPendingApprovals`) — read
  only, idempotent, and only once the tables are known to exist. An unpaid
  `pending` payment order is not waiting for anyone and is not announced.
- Request wording is the office's: `CRS 7 – Daily Sales Clear Request` over
  `16-09-2026 | Requested by Name (BC) | 10:35 AM` (time in IST).
- Recipients are denormalised at send time, so a Packer transferred next month
  still appears under their old shop in an old message's read report.

`npm run verify:notifications` covers who a message reaches, the read-time
rules and the approval wording.

## The entry reminder agent

Office, 2026-12-25 (`src/lib/reminders/`, `/api/reminders/**`, `/reminders`
admin only, `npm run verify:reminders`). 9:00, 14:30 and 18:00 IST: each
shop is checked against the database, and only one with something pending is
reminded, naming the sections. **No migration, but ONE setup step** (below).
- **What is pending** (`checkShop`, core.ts), from how the shop works:
  - Daily Sales: shops keyed BY DAY only (`keyingMode`). Today's sheet, plus
    working days missed in the last 7. A holiday is never a missed day.
  - Monthly Sales: shops keyed BY MONTH; a month not closed.
  - Card Details / Allotment: from day 25 (live shops save them at the month's
    end), and last month's until saved. Gunny the same, off by default.
  - Receipt: only when the whole month has none by day 15. Nothing in the
    database can say a delivery is missing on a given day.
  - Days, sections, times, words, holidays and shops are the administrator's.
- **Holidays**: the holiday words when something is pending; when nothing is,
  one "completed" message that day, not three. Complete on a working day:
  silence.
- **The schedule**: Supabase's pg_cron calls `/api/reminders/tick` every 5
  minutes (nearly every call finds nothing due). **Install it once** from the
  Reminder Agent page on the live site ("Show one-time setup" → Supabase SQL
  Editor). The page says "The schedule is not running" until it is. Vercel's
  daily crons (vercel.json, half an hour later) stand in, only if CRON_SECRET
  is set. A late call still sends within 2 hours, never after.
- **Once per person per time**: the run record is claimed by its key; each
  notification carries `<date>:<slot>:<crs>`, so a retried run tells only the
  shops not yet told. Failures leave the run open, up to 6 tries.
- **Push is Web Push, not a native app** (there is none). On Android, Chrome
  delivers it through FCM with the app closed, and Chrome's own notification
  channel sounds it. A web page cannot choose the sound file or the channel's
  importance; Silent Mode and Do Not Disturb stay the phone's. `public/sw.js`
  has NO fetch handler: it caches nothing and never touches a page load.
  - Each person must tap "Turn on reminders" once on their phone. An iPhone
    needs the app on its Home Screen first. Without it, the reminder is in the
    bell only and the history says "No phone turned on".
  - A phone keeps its reminders after Sign out (a session lasts 12 hours; the
    9 AM one comes before anybody signs in). It belongs to the last shop user
    who opened the app on it.
- **Keys** (push, schedule, receipts) are derived from APP_SESSION_SECRET.
  Changing it means installing the schedule again; phones re-register when the
  app is next opened.
- **Delivered is not read**: "sent" = the push service took it; "delivered" =
  the phone showed it (sw.js says so with a signed token) or the bell fetched
  it; "read" = tapped or opened.
- **Records**: crs_state scopes `reminders` and `push_device` (never
  'global'); the reminders themselves are ordinary notifications, module
  `reminders`, type SYSTEM, status 'sent' (never 'pending').
- **Checked** on localhost with real Chrome and FCM, stubbed sign-in: turn on,
  test alert, and pushes shown with every app page closed. **Not checked**: a
  real Android phone (sound, Silent Mode, lock screen), an iPhone, the pg_cron
  schedule, and the database writes of a real run.

**A notification test ends where it began** (office, 2026-12-30;
`PhoneReminders.tsx`, `lib/lastScreen.ts`). Turning on ends with a test alert.
The page waits until the device has SHOWN it (the worker says so, by the test's
own number), then goes back to the screen the person came from. Refused, blocked
or not seen in 25 s: they stay, and are told why. Administrators have the same
card on Reminder Agent → Settings, which stays put while settings are unsaved.

## The Opening → Closing chain runs in date order

A saved day sheet stores its own Opening. **Only the start of the chain — a day
with nothing earlier to carry from — keeps a typed Opening.** Every other day
opens with the previous applicable day's Closing, plus receipts and inspection
on the sheet-less days between (`stockChain.ts`); a missing date is stepped
over, never read as zero. Daily Entry shows that carry read-only, for every
role.

- **Order of keying does not matter.** Key the 16th first with a typed 200,
  then the 2nd: the 16th re-opens at the 15th's Closing.
- **Every balance-moving write rebuilds the chain from its date forward** and
  republishes every month it moved (`engine/rechain.ts`,
  `rechainAndRepublish`): Daily Entry save, a receipt saved or deleted, an
  inspection, a Monthly Entry month-close, and every approved clear. A
  rewritten row also takes its date's inspection adjustments, as a re-save
  would. Projected sheets are never rewritten, only carried from.
- The stock guard's Opening lock lets a saved Opening move **to its carried
  balance and nothing else**, or a shop saving an earlier day would be refused
  for the later days it re-carries.
- **A sheet's Closing is calculated, never read.** `buildChainIndex` walks each
  commodity in date order and works out every sheet's Closing from the Opening
  carried into it, that day's register receipt, inspection and sales — what
  Daily Entry shows for that day. A stale stored Closing can therefore never
  leak into the next day's Opening (CRS 7: 16 Sep stored 100 while its screen
  showed 3342, and 17 Sep opened at 100). The rebuild writes the same figures
  back: Opening, Receipt where the register speaks, adjustments, Total, Closing
  — never Sales or anything else keyed.
- Stored sheets that predate the rule are repaired with
  `node tools/repair-stock-chain.mjs [--crs=N]` (dry run) then `--write`, which
  backs up the rows to `backups/` first and writes under version.

- **A commodity added after the chain began starts at 0** (office,
  2026-10-07; `buildChainIndex`, `walk`; `verify:commodity-scope` §9).
  - The sheets saved before it was on the shop's list held none of it. Its
    first row opens at 0 plus what was received or adjusted from the
    shop's first sheet on. This is the roll-up's reading too.
  - Before, those receipts were lost. CRS 10 received 2 kg of OAP FRK on
    25-09 (R/2026/087), its first OAP FRK row is 30-09, and the month
    read −2 + 2 = 0.
  - Unchanged:
    - the shop's first sheet is the start of its chain;
    - an administrator's fixed Opening wins;
    - every commodity already on the sheets is unchanged. Live, 291
      sheets: the only figure that moves is CRS 10's OAP FRK, 0 → 2 from
      30-09 on.

- **CRS 10 OAP FRK, written live 2026-10-07** (office: "OB 0, Receipt 2,
  Total 2, Sales 2, CB 0 bags; remove the −2"). Page 2 now reads 12A OAP
  FRK: bags 0 + 2 = 2 − 2 = 0, kgs 0 + 2 = 2 − 0 = 2.
  - `repair-stock-chain.mjs --crs=10 --write` carried R/2026/087's 2 kg
    onto 30-09 … 06-10 (only OAP FRK moved). Backup
    `backups/stock-chain-repair-2026-10-07T02-01-…`.
  - That tool republished without the shop's own lists and dropped OAP
    FRK's row from September / October. It now passes
    `commodityListsFor(master, crs)`, as the app's save does.
  - `tools/set-month-bags.mjs --crs=10 --month=9 --year=2026
    --id=OAP_FRK --receipt=2 --sales=2 --write` is Monthly Sales' save of
    a from-Daily row's bag boxes (dailyBags, only where it differs from
    kgs ÷ pack). It republished September and October with the shop's
    lists, restoring the row. Only OAP FRK changed (checked field by
    field). Backup `backups/month-bags-10_9_2026-OAP_FRK-…`.
  - Kgs: 2 kg received (an Advance receipt), none sold, so the kgs close
    at 2 while the bags close at 0, as the office asked. COLL keeps the
    advance in its ADVANCE table (0 in its balance).
  - The Manual PV now chains a commodity only the system's month carries
    (`chainQuarter`: the built-in list plus any carried id). A month
    without the row holds 0 bags, so the period's bags add up: 0 / 2 / 2
    / 2 / 0 on both PVs.

- **CRS 10 OAP FRK, the 2 kg recorded as sold** (office, 2026-10-07: "OB 0
  RECEIPT 2 TOTAL 2 SALES 2 CB 0 in all statements and the PV").
  - `tools/correct-sales.mjs --crs=10 --date=2026-09-30 --id=OAP_FRK
    --sales=2 --write`: Daily Entry's save of a changed Sales figure. The
    months were republished and the chain rebuilt; October opens at 0.
  - Every statement and both PVs now read 0 + 2 = 2 − 2 = 0 from the data,
    and the PV-only KGS override was removed. Page 2 prints a 0 kgs as
    blank, as for every commodity.
  - The typed Receipt 2 / Sales 2 bags were cleared
    (`set-month-bags.mjs --receipt=0 --sales=0`): OAP FRK is kgs only, and
    those bags had added 2 to Gunny SS Receipt (306 → 308). It is back to
    306, its stored copy.
  - **COLL**: R/2026/087 had been saved as an ADVANCE receipt, which COLL
    keeps out of its balance, so COLL read −2. The office confirmed it was
    September's stock: `tools/set-receipt-type.mjs --crs=10
    --receipt-no=R/2026/087 --type=regular --write` changed only its type.
    The tool proves the month and the chain are identical before and after.
    COLL now reads OAP FRK 0 / 0 / 2 / 2 / 2 / 0, and OAP FRK left its
    ADVANCE table. Backup `backups/receipt-type-crs10-R_2026_087-…`.
  - Backups: `backups/correct-sales-10_2026-09-30-OAP_FRK-…` and
    `backups/month-bags-10_9_2026-OAP_FRK-2026-10-07T03-00-…`.

`npm run verify:chain-rebuild` has the reported CRS 7 case, gaps, and each kind
of change.

**An Initial Opening keyed into the wrong commodity's box** is corrected with
`node tools/swap-opening.mjs --crs=N --date=YYYY-MM-DD --a=ID --b=ID` (dry run)
then `--write`. It trades the two Openings on the shop's chain-start sheet
(refusing any later, carried day), moves each Total and Closing by the same
amount, then does what a Daily Entry save does — rebuilds the month and the
chain after it — and writes only that shop's records, backed up and under
version. It first proves that rebuilding the untouched month reproduces the
stored one. Used for CRS 10 on 2026-09-22: PHH BRA 2056.02 ↔ PHH FRK 1195.982
on 01-09-2026 (backup `backups/swap-opening-crs10-…`).

## Commodity scope — All Shops or one Particular Shop

Office, 2026-10-01 (`src/lib/engine/commodityScope.ts`, `npm run
verify:commodity-scope`). Commodity Master's Add / Edit takes an **Order**,
a **Scope** (All Shops / Particular Shop) and, for a particular shop, the
CRS.
- **One record, never a copy per shop**: `{ scope: 'shop', shopId: 14 }` on
  the master row. No scope = All Shops, so every row that existed before is
  exactly as it was.
- **Every entry list is "global + this shop's own", in Order** —
  `commodityListsFor` / `useStockLists` (masters.ts), i.e. Daily Entry,
  Monthly Entry, Inspection, Receipt, Allotment, the Dashboard stock lists.
  CRS 29's fixed camp list takes its own scoped rows at their Order too.
  An all-shops view (no shop chosen) sees every row.
- **Order is the position on every list.** A free number moves nothing; a
  taken one moves only the run of rows from it up to the first free number
  (`placeAtOrder`), never the rest. Order is one numbering across both
  sections (Main 1–22, Police 23–27, then additions).
- **The server holds the line** (`/api/state`): a shop user's read of the
  master is `masterForShop` (global + own — never another shop's); only an
  administrator may write `__commodityMaster` (a shop user's filtered copy
  written back would drop every other shop's rows — and nothing in the shop
  screens writes it); `inspectScopeWrite` refuses a figure KEYED into a
  commodity that belongs to another shop (day sheet Sales / Receipt, a
  month's Opening / Receipt / Sales, a receipt line), administrators
  included. Figures saved before a re-scope, re-carried by the chain, pass.
- **Editing**: names, unit, rate, Order and Scope always; code and section
  only while no shop holds a saved figure for it (every record is keyed by
  both). Narrowing to one shop when others hold figures asks first; their
  figures stay in the database, the commodity leaves their screens.
- **A shop's own commodity reaches its statements and PV** (office,
  2026-10-07; CRS 10's OAP FRK, `verify:commodity-scope` §9). Before this,
  NO added commodity appeared on the statements, the PV or the DSS.
  - **The PV** prints its rows in the shop's own list and Order
    (`buildPVTable`'s `commodities`, both PVs). A row carrying figures that
    the list lacks (an uploaded PDF's OAP FRK) still prints, after them.
    A commodity the master ADDED to the shop's list prints even with no
    figures in the period, at 0, like every other line, never skipped
    (CRS 10's Jul–Sep PV, office 2026-10-07). The built-in and camp lines
    are unchanged: CRS 29 gains no Kerosene row.
  - **The statements** (`src/legacy/46-shop-commodities.js`,
    `stmtWithOwnRows`): a shop's OWN (scope 'shop') commodity gets a row of
    its own. It sits after the row of the commodity the shop's Order has
    just before it, on every form that has one:
    - CRS Page 2, Free Com, Sale Tax, RBI and COLL. B6 fills its existing
      OAP FRK / APS FRK line.
    - The serial is the preceding one + "A" (12A, 9A, 3A). RBI numbers its
      rows itself, so its later rows move up one.
    - The rice totals of Free Com / RBI include it.
    - The month's roll-up uses the shop's list for such a shop only
      (`ownListsFor`, server.ts). Every other shop's statements are
      byte-identical: 412 of 418 sections, live September copy; the golden
      run is identical before and after.
  - **OAP FRK is kgs only on the statements and the PV** (office,
    2026-10-07: "remove the Bags for OAP FRK"):
    - Its bag cells print blank on CRS Page 2, Free Com, B6 and both PVs.
    - It adds no bags to a total: `stmtBagCounts` gives it 0, so Free
      Com's RICE TOTAL bags drop by its 2.
    - The kgs are unchanged.
    - Monthly Sales and the stored bag counts are untouched: display only.
    - The list is `KGS_ONLY` (commodities.ts, the PV) and `STMT_KGS_ONLY`
      (46-shop-commodities.js, the statements); keep the two alike.
    - Live September copy: only CRS 10's B6, Page 2 and Free Com change;
      the other 415 sections are byte-identical, and `verify:statements`
      is identical.
  - **CRS 29's Kerosene (KERO) is kgs only too** (office, 2026-10-07:
    "there is no bags for kerosene in CRS 29"; the camp's own PAGE2 prints
    none).
    - It is in both lists. On the camp's Page 2 and B6 (`c29StockGrid`,
      26-crs29.js) its five bag cells are blank, through `stmtBagCell`;
      they printed 0 / 43 / 43 / 43 / 0 (litres ÷ 50).
    - On the PV its bag cells are blank too.
    - The litres, rate and amount are unchanged. KERO is in no Gunny pack
      (`PACK_BASE`), so no Gunny figure moves.
    - Live September copy: only CRS 29's Page 2 and B6 change, in that row's
      bag cells. The other 416 sections are byte-identical, and the
      `verify:statements` output is identical.
      `verify:commodity-scope` holds the rows.
  - **Not covered:** the DSS (compiled lists, unchanged) and All Shops
    additions on the statements (the forms are the office's).
  - **Receipt** lists the shop's master list, as Daily / Monthly do. OAP
    FRK now has its Gunny bag box (GUNNY ÷ 50, as OAP) there, in
    `PACK_BASE` and in the statements' gunny twin (42-gunny-live.js).
  - **Placing a commodity**:
    - **Commodity Master → Edit** (Order, Scope), or
    - `node tools/set-commodity-place.mjs --id=ID --order=N (--crs=N |
      --all) [--write]`: the screen's `placeAtOrder`. It refuses to narrow
      while another shop holds figures, or if any other commodity would
      change place. It backs up and writes under version.
    - Written live 2026-10-07: OAP_FRK → CRS 10, Order 28 → 10. CRS 10 reads
      … OAP 9 · OAP FRK 10 · APS 11 …; every other shop unchanged, with no
      OAP FRK. No shop held OAP FRK figures. Backup
      `backups/commodity-place-OAP_FRK-…`.
  - Localhost, fresh read-only copy of live data, every write judged by the
    real guard:
    - CRS 10's Receipt lists OAP FRK 10th with a Gunny box (100 kg → 2
      bags); the receipt saves and survives a reload.
    - Daily Sales: row 10, Receipt 100. Monthly Sales: row 10, 2 bags /
      100 kg. PV: row 10, under OAP.
    - CRS 1 has no OAP FRK.
- Localhost, admin, live copy: Special Rice CRS 14 / Order 23 → CRS 14's
  Daily and Monthly Entry between Empty Polythene Bag and OAP FRK, absent on
  CRS 1 / 5 / 10; Order 23 → 5 → between PHH BRA and AAY FRK; → All Shops →
  on CRS 1 and 30; existing rows untouched; 390 px phone, no sideways scroll.

## The OAP / APS / ANP statement (Reports)

Office, 2026-10-01 (`src/lib/engine/oapStatement.ts`, `reports/OapStatement.tsx`,
`npm run verify:oap-statement`). Reports → **🧓 OAP / APS / ANP**: one A4
landscape sheet per shop, in the office's "OAP & ANP" layout (TAMIL NADU …
MADURAI REGION / title / CRS n … MON'YY / COMMODITY · O.B · RECEIPT ·
SHORTAGE · TOTAL · SALES · C.B).
- **Kept apart from the statements**: not a section of the statement
  engine — no paywall, no golden, no builder touched.
- **The family is the Commodity Master's**: every code OAP…, APS… or ANP…
  (today OAP, APS — the POS's "ANP" —, OAP_FRK; ANP / APS_FRK / ANP_FRK join
  when added). Commodity: one of them, or All (the sheet's title is then the
  ones on it, "OAP & APS").
- **A shop gets a sheet only with an entry**: the commodity has some
  Opening, Receipt, Shortage, Sales or Closing that month. An administrator
  ticks any set of shops (all by default); a shop user sees their own.
- **Figures are Monthly Sales' own** (`rebuildMonthlyFromDaily` with the
  shop's master list), worked out on every render — Daily / Monthly edits
  show at once. TOTAL and C.B are the month's own, i.e. O.B + RECEIPT and
  TOTAL − SALES when there is no shortage (with one, TOTAL is after it, as
  everywhere else).
- **Print / PDF**: a document of its own printed from a hidden frame
  (`lib/printHtmlFrame.ts`) — `@page A4 landscape`, one page per shop, no
  app on it; "Save as PDF" in the dialog gives the PDF.
- **Also on the Statements page** (office, the same evening: "not showing"
  — they looked for it there): an OAP / APS / ANP card under the Statement
  Sections (`statements/OapCard.tsx`), for the shop and month chosen.
  - It shows a one-line summary, 👁 Preview and 🖨️ Print / PDF: the same
    sheet and the same print as Reports.
  - It is not a section: no checkbox, not in select-all / Excel / PDF /
    Print of the sections, no payment.
  - With no entry it says so ("No OAP / APS / ANP entry for CRS 23 in
    September 2026"), and its buttons are disabled.
  - It resets on a change of shop or month.
- Localhost, live copy, September 2026: CRS 10 (OAP 3+2−5=0, APS 10), 19
  (OAP 5), 26 (OAP 0+5−5=0) — the 27 others left out; APS alone → CRS 10;
  the printed document → 3 pages, each 297 × 210 mm; CRS 19's Packer sees
  CRS 19 only. (No shop has an OAP entry for August.)

## Dates on screen are DD-MM-YYYY

Office, 2026-09-29 (`npm run verify:date-format`). A phone's Chrome in US
English showed Daily Entry's date as **09/29/2026**: `<input type="date">`
draws its text in the BROWSER's language and ignores the page (`lang`, CSS,
nothing changes it).

- **Every date box is `DateField`** (`src/components/DateField.tsx`) — never
  a bare `<input type="date">` (the verify refuses one). It shows our own
  text, `29-09-2026`, and keeps the browser's calendar: on a touch screen the
  native input lies invisibly over the box, so a tap opens the phone's own
  picker; with a mouse the date can be typed (digits, dashes come by
  themselves; `min`/`max` hold) and 📅 calls `showPicker()`.
- **Value in and out is ISO `YYYY-MM-DD`**, exactly what the native input
  gave — stores, keys, the chain, holidays and every calculation unchanged.
- `src/lib/dateFormat.ts`: `dmy`, `dmyTime`, `parseDmy` (DAY FIRST; the US
  `09/29/2026` is not a date, never guessed into one), `maskDmy`,
  `dmyFromLocale` (a receipt's STORED `savedAt` text is only re-shown; what
  is stored is unchanged).
- The screens' hand-made `DD/MM/YYYY` (remittance rows, Sales Close, clear
  requests, confirm dialogs) are `DD-MM-YYYY`. Named-month texts ("Tuesday,
  29 September 2026", "29 Sept 2026") stay — they cannot be misread.
- **The printed statements and the DSS are untouched**: their dates are the
  statutory forms' own (`fmtDate` in the builders) and the goldens hold them.

## Daily Entry — which day is on screen

The foot of Daily Entry reads `← Previous Date | Current Date | Next Date →`,
each button showing the date it goes to (`daily-entry/dateNav.ts`; office,
2026-09-21 — clerks were losing track of which day they were keying).

- Worked out from the date ON SCREEN, never from today, in UTC so no time
  zone can shift it. Next stops at today, as the date box already did.
- The date box, the "Selected" label and the bar all read the one `date`
  state; every change of date goes through `goToDate()`.
- A new date reloads that day's saved sheet from scratch (the key effect's
  `applyFill`), so nothing of the previous day can show on it. Figures typed
  but not saved would be lost by a date change, so `goToDate()` asks first
  ("Stay on …" / "Go to …"). Saved days are never touched.
- The OB → CB chain is untouched: 20-09 opens at 19-09's Closing whichever way
  you arrive at it.

`npm run verify:daily-date-nav`.

- **The bar takes the clerk back up** (office, 2026-09-28): ← Previous and
  Next → change the day and then — once the new day is on screen (the
  `scrollTo` effect waits for `date` to be the one asked for, and runs after
  the fill effect) — scroll to `#de-entry`, the shop's blue header over
  Section A, 12 px under the top bar. **Current Date** is a button that only
  scrolls, never changes the day. The date box at the top does not scroll.

### An administrator may save a day without a remittance

Office, 2026-09-28. `remitCollect()` refuses an empty deposit list for shop
staff exactly as before ("Please enter the Remittance Amount."), but lets an
ADMIN through: the sheet is saved with `remits: []`, `remitAmount 0`, blank
`remitDate` — what every reader already takes as nothing banked (the DSS's
C A/C line 0.00, no Monthly Remittance row). The server never required a
deposit, so nothing there changed; a remittance added later on Daily Entry
goes through the usual save and chain. The note under Remittance says which
rule applies to the person looking at it.

### Last Entry Date | Total Entry Dates

Under the shop / date pickers (office, 2026-09-28; `npm run verify:entry-dates`),
from `engine/entryDates.ts`:
- **A date counts once, for a real saved day sheet**: key `<crs>_<YYYY-MM-DD>`,
  some figure not zero (`sheetHasStock`), and NOT a Monthly Entry projection
  — a form emptied and saved is not an entry. Calendar, working days and
  holidays play no part.
- **Saved, not typed**: it reads dataStore's `useSavedStore('entryStore')`,
  the copy last confirmed in the database (`getSaved`, parsed once per saved
  JSON). A sheet still being sent or one the server refused is not counted;
  a landed save, another person's save and an approved clear (live sync) move
  it at once. `save()` now emits when a save lands, so readers of the saved
  copy hear about it.
- Live, 2026-09-28: CRS 19 19-09-2026 | 14 days, CRS 7 26-09-2026 | 22 days.
- **Total Entry Dates is the month on screen's** (office, 2026-11-01): the
  month of the date Daily Entry shows (`entrySummary(store, crs, 'YYYY-MM')`),
  recounted when the date moves into another month. It used to count every
  month together: CRS 15 read "46 days" (September 22 + October 23 +
  November 1). Last Entry Date is still the shop's latest entry, any month.
  - Live, read only: every shop's months add up to its old total.
  - It is worked out in the browser from the saved day sheets. No server
    query counts it.

## Phones: dashboard order and the header bell

`responsive.css`, the last `@media (max-width: 560px)` block (office,
2026-09-21). Tablets and desktops are untouched.

- **Dashboard order**: Quick Actions straight under the hero; the three
  summary cards (Entries This Month, Days Without Entry, Receipt Dates) together
  at the foot. `#page-dashboard` becomes a flex column and `.dash-hero` /
  `.dash-quick` / `.dash-kpis` take an `order` — the markup and data are
  unchanged, and it is by class, so it is the same for every user.
- **The bell**: the title block had no `min-width:0`, so it never shrank and
  pushed the right-hand group (bell + date chip, 88px) 46px off a 375px screen,
  leaving the bell jammed against the edge with no room for its badge. The
  title now gives way (it ends in "…"), the bell group never shrinks, and the
  date chip is hidden on a phone — it was already off-screen there.
- Checked at 320 / 375 / 390 / 414 / 430: no sideways scroll, header fits, bell
  12px from the edge (the badge sticks out 6px), panel on screen.

### Last month's Closing is this month's Opening — for administrators too

Office, 2026-10-01 (`npm run verify:carry-forward`). CRS 5 October 2026, an
administrator on Monthly Entry: every Opening box 0.000 although September
had closed. `rowFor` worked the carry out only for a shop user's LOCKED
Opening; an administrator's box showed a typed or saved figure, and a month
nobody had saved has neither — a month-close would have saved the zeros.
- Where the month holds **no saved row** for the commodity, the Opening is
  the carry for everyone: the stock chain's balance on the 1st, else last
  month's published Closing (`prevMerged` — a month keyed by month and not
  yet closed has no sheet for the chain: CRS 23, September BRA 1000). A
  typed or saved Opening still wins; the box shows the figure that will be
  saved; the sales-only bag rows (Empty Card+Box / Polythene Bag) keep the
  chain's 0 — their stock is Gunny's. The rule for shop staff is unchanged.
- **Gunny**: October opens at September's STORED Closing (`gunnyRowFor`),
  and 20 shops' September copies lagged their sales (CRS 11 50 KG SS 870 vs
  1291; CRS 7 none vs 311). `refresh-gunny --month=9 --year=2026 --write`
  was run on 2026-10-01 (office's go-ahead; derived copies only, backed up
  `backups/refresh-gunny-9-2026-…`); it now compares figures, not
  `updatedAt`, so a re-run writes nothing.
- Localhost, live copy: CRS 5, 1, 11, 23, 29, 14, 7 October — every
  commodity Opening and SS / Poly / C.Box = September's Closing, as admin
  and as CRS 1's Bill Clerk; after a refresh, leave-and-return, a shop
  change, and a month-close (CRS 5 BRA saved 2173) reopened.
- **Over the year too** (office, 2027-01-01): the carry always crossed December →
  January, but Monthly Entry's Year box was typed as 2025, 2026. Year boxes use
  `yearChoices()` (dateFormat.ts): up to this year, and next year in December.
- Not changed: CRS 10's September Salt rows are a hand-keyed month row
  (Opening / Closing 100) beside its day sheets; the chain does not see it,
  so October carries 0 there — the office's to settle.

## Holidays — one engine

`src/lib/engine/holidays.ts` decides every date: a **government holiday on
exactly that date** (the `__holidays` master, `{ d, name }` per year) first,
then the **1st/2nd Friday and 3rd/4th Sunday**, else a working day. The
Dashboard's status and its Entries / Days Without Entry counts
(`workingDayCounts`), Daily Entry's date line and the holiday calendar all call
it — do not add a formula anywhere else.

- **"3rd Sunday" is the third Sunday in the month: `ceil(day / 7)`.** The
  ported engine used the calendar row (`ceil((day + firstWeekday) / 7)`), which
  in September 2026 called the 13th the 3rd Sunday and missed the real 4th (the
  27th). The legacy prelude and `10-holidays.js` carry the corrected formula
  too; no statement builder reads either, and `verify:statements` output was
  identical before and after.
- Nothing is cached: the Dashboard recomputes from `new Date()` every render
  (the clock re-renders it each second), so it moves past midnight on its own.
- A holiday's date is only as right as the master. `__holidays` 2026 had
  Vinayagar Chaturthi on 2026-09-17 (seeded from the legacy literals); the
  office confirmed 2026-09-14, and both the live row and `10-holidays.js` were
  corrected. Check such dates with the office rather than working around them
  in code.

`npm run verify:holidays`.

## Who may type an Opening — once for a shop, always for an admin

`src/lib/engine/stockInit.ts`, enforced in `stockGuard.ts` (rule 1) on every
`/api/state` write; the screens only mirror it.

- **Shop staff type an Opening once, ever** — the shop's Initial Opening
  Balance, before it has *started*. After that every Opening they save must be
  the carried balance, or the figure already stored where nothing carries in.
  They also may not key a day before the shop's first day (it would re-carry
  the Initial Opening away), nor change or remove a saved remittance (rule 1b
  — see "Remittance", below; adding a deposit is unchanged).
- **"Started" = the shop holds stock data**, recorded in crs_state
  `__stockInit` (`{date, at, by, source}`) and **recalculated from what
  remains** (`reconcileStockInit`) after every landed save that touches a
  shop's sheets (`shopsTouchedBy`) and after every approved clear
  (`stockInitServer.reconcileShops`). A sheet counts only if some figure is
  non-zero or it is a Monthly Entry projection (`sheetHasStock`) — a form
  emptied and saved is not a start. Clear the only stock and the record goes
  (a new shop again: the Initial Opening can be keyed on any date); clear the
  first day and it moves to the next sheet; clear a later day and nothing
  changes. Not in `ALLOWED_KEYS`, so no client writes it. It never reads
  `__shops.active` / `__crsMaster.status`, so Active → Inactive → Active
  changes nothing. `node tools/reconcile-stock-init.mjs [--write]` applies the
  rule to every shop (it fixed CRS 20, whose 18 Sep Initial Opening had been
  saved over with zeros while the record kept 18 Sep).
- **An administrator's Clear on a saved day or month** is carried out by the
  server at once (see "An administrator's clear asks nobody"), so the
  executor really removes it, rebuilds the chain and reconciles the record.
  "Just empty the form" keeps the old behaviour for retyping.
- Seeded with `node tools/seed-stock-init.mjs --crs=7,19,30 --write` (the office
  named them; CRS 16 holds a 1 Sep sheet but was listed as not started, so it
  was deliberately left out). The tool only adds.
- **Administrators may correct any Opening, Total or Closing** on Daily Entry.
  Total and Closing are arithmetic, so a correction is saved as the Opening
  that produces it — Sales (money banked) stays as keyed. A corrected row is
  marked `openFixed: true`; `buildChainIndex` and `rebuildChain` keep a fixed
  Opening instead of the carry, and the days after carry from it. The Initial
  Opening is saved fixed too, so a day keyed before it later cannot carry it
  away. Emptying an admin's Opening box goes back to the carry. Total and
  Closing arithmetic is still enforced for everyone.
- Administrators correct a saved remittance in place (✎, same id), so Monthly
  Remittance and the statements — which read the day sheets — follow without
  a duplicate row.

`npm run verify:initial-opening` has the office's scenarios A–H.

### An Opening correction is asked about before it is saved

Office, 2026-09-30 (`npm run verify:opening-correction`). A correction on a
LATER day is stock the month cannot see: the month opens at its first
sheet's Opening and closes at Opening + Receipt ± adjustments − Sales, so
the corrected day — and next month — no longer agree with it ("previous
month CB → next month OB" breaks). CRS 5, 30-09-2026: Police BRA carried 0,
12 was typed on Daily Entry; September closed at 0 while October would have
opened at 12. It looked like "Police OB not syncing to Monthly Entry"; the
roll-up was right.
- Daily Entry's save now asks an administrator first (`newOpeningCorrections`
  in `daily-entry/openingCorrections.ts`): every Opening about to be saved
  fixed that differs from its carry, each with carried / typed / difference.
  "Go back" is the default and saves nothing. Not asked: the start of the
  chain (the Initial Opening), a figure typed back to the carry, a correction
  already saved at that figure. The rule, the permission and the calculation
  are unchanged.
- The office decided the 12 was right, so CRS 5's 01-09 Police BRA Opening
  was put back to 12 (it had been set to 0 from the POS on 2026-09-29):
  01-09 12 → September 12 + 18 − 18 = 12 → 30-09 carries 12 (no longer a
  correction) → October 12. Done with `node tools/correct-opening.mjs
  --crs=N --date=YYYY-MM-DD --id=ID --open=V [--write]` — Daily Entry's admin
  correction on a saved sheet; a later fixed Opening that then equals its
  carry loses the mark; month republished, chain rebuilt, backed up, under
  version.

## Gunny figures: the screen's rule is the only rule

`src/legacy/42-gunny-live.js` wraps `stmtGetData` and rebuilds `d.gunny`, so
the statements resolve gunny exactly as **Gunny Stock Management** displays it.

**The bug.** The screen worked Opening / Receipt / Total / Closing out on every
render but only WROTE them to `meGunnyStore` when somebody edited a row, and
`stmtGetData` used that stored record whenever any field in it was non-zero.
The statements therefore printed whatever the figures were the last time a row
was touched. CRS 19, September 2026: the screen showed Receipt 205 and Total
496 for 50 KG SS and 14 and 57 for POLY and C. BOX; the statement printed
Receipt 10 and Total 301, and nothing at all for the other two — the stored row
dated 11 Sep, and POLY/C. BOX never touched, so they fell through to a
different derivation again (the `EMPTY_BAG` / `EMPTY_BOX` monthly rows, which
are not where those bags come from).

**The rule**, per item, matching `GunnyTable.tsx`:

| | |
| --- | --- |
| Opening | this month's own figure, else last month's Closing carried, else 0 — a stored COPY of the carry (`openingAuto`) follows last month's Closing |
| Receipt | the sum of the bag counts MONTHLY SALES shows, by pack — its only source; see "Gunny Receipt is counted from the saved sales" (Sales Close and a typed `receiptImported` are no longer read, 2026-09-30) |
| Issues | as typed, else POLY / C.BOX's month's EMPTY_BAG / EMPTY_BOX sales, else 0 |
| Total | Opening + Receipt |
| Closing | Total − Issues |

- **The stored `receipt`, `total` and `closing` are never read.** They are
  derived copies, and reading them is what let the statement drift.
- Keyed figures — Opening, Issues, an imported Receipt — are still the
  office's and still win. A keyed Opening of `0` counts as keyed.
- Both the Gunny statement and the gunny report at the foot of the Receipt
  statement read `d.gunny`, so both were wrong together and are right together.
- The wrapper swallows its own errors and leaves the earlier resolution in
  place: a statement is never lost over this.

`npm run verify:gunny-rows` has the live CRS 19 case and each source in turn.

## C.Box and Poly: the sale is the Gunny issue

Office, 2026-09-26. `npm run verify:gunny-sales`.

Empty Card+Box and Empty Polythene Bag are **not stocked on the sales grid** —
the bags they cover are held in Gunny Stock Management. Selling 166 boxes on a
grid that stocks none printed a closing of **−166.000**, because the binding
ran the wrong way: typing **Issues** in the Gunny table WROTE those sales rows
(`onIssuesToMonthly`). It now runs the way the office keys it.

- **The sale is the Issues figure.** `gunnyRowFor` (and its legacy twin
  `42-gunny-live.js`, so the Gunny statement agrees) takes POLY and C.BOX
  Issues from the month's own EMPTY_BAG / EMPTY_BOX **sales**. A keyed figure
  — an administrator's correction — still wins. **50 KG SS has no commodity
  row of its own and stays hand-keyed**, by the shop as before.
- **The entry row takes Sales only for those two** (`SALES_ONLY`,
  engine/commodities.ts), on Daily and Monthly Entry alike: Opening, Receipt,
  Total and Closing are not shown at all (office, 2026-09-27; the Closing
  alone went on 2026-09-26), because those four are kept in Gunny Stock
  Management and four empty boxes on the grid only invite a second,
  contradictory stock record. Rate and Amount are unchanged, so the money
  still reaches remittance. Display only: what is stored, what the statements
  print and what the DSS prices are untouched — every section of every shop
  renders byte-identical on live data.
- **Deducted once.** Sale → amount → remittance → gunny Issues → statement
  sales. Nothing else subtracts those bags.
- **The gunny figures are the office's.** Opening, Receipt, Total, Closing and
  the two automatic Issues are read-only for shop staff; an administrator may
  correct Opening. (Receipt was admin-typable through `receiptImported` until
  2026-09-30; it is now Monthly Sales' figure for everyone, and Issues are
  typed by the shop too — see "Gunny Receipt is counted from the saved
  sales".) **Total and Closing stay derived for everyone** —
  they are `Opening + Receipt` and `Total − Issues`, and a typable one only
  lets a row disagree with itself, the same rule the commodity grid keeps.
- **Enforced on the server**: `stockGuard.ts` rule 5 (`inspectGunnyWrite`),
  run from `/api/state`. A shop user's write must agree with what the rule
  works out — which is what the screen sends, since it stores those derived
  copies. Refusals are labelled `Gunny Stock`. There was **no server rule at
  all** before: the guard only ever looked at entryStore, meManualStore and
  monthlyStore.
- **Monthly Entry writes the gunny rows out on save**, because a shop can now
  key a whole month without touching that table and **next month's Opening is
  the Closing stored here**. The derived Issues are deliberately NOT stored: a
  stored figure reads as keyed and would stop following the sales.
- **No TOTAL summary** under the gunny table: sacks, bags and boxes added into
  one figure state a quantity of nothing. Each row keeps its own Total.
- Live, 2026-09-26: no month has C.Box/Poly sales and every gunny Issues is
  blank, so none of this moves an existing figure.

### Gunny Stock Management's own Save

Office, 2026-09-29. `npm run verify:gunny-save`.

- **💾 Save Gunny Stock**, under the table's ⓘ notes (its own row, full
  width on a phone), saves the selected shop and month **exactly as the
  month-close does**: both call `gunnyMonthRecords` (monthly-entry/lib.ts).
  Do not give either one its own copy of that write.
- Stored: keyed figures as keyed (an Opening the office set, typed Issues),
  plus the derived copies the table always
  kept — the carried Opening, Receipt, Total, Closing. POLY / C.BOX automatic
  Issues are still NOT stored. Next month opens at the Closing stored here.
- `gunnySaveProblems` runs first: a keyed Opening / Receipt / Issues that is
  not a number ≥ 0 is refused with nothing sent; a Closing below 0 asks
  ("Closing below zero") before saving.
- The tick (`gunnySaved`) appears only after `saveConfirmed()`. A refusal
  (e.g. stockGuard rule 5) shows the server's reason and no tick. A second tap
  while one is being sent is ignored.
- Permissions are the inputs' own and rule 5's; the button changes neither.
  A shop user's Save passes rule 5 because it stores what the rule works out.
- **Save-only, with an unsaved marker** (office, 2026-09-30). Typing used to
  write the store, whose 5-second autosave sent each keystroke — so pressing
  Save often had nothing left to send, and the office read that as "Save
  does not work" (CRS 29, 11:11 and 11:36: two saves that changed only the
  timestamp). Now typing changes a DRAFT held by the table, per shop-month
  (`drafts[ctx.key]`), and nothing reaches the database until Save. Total
  and Closing follow the draft on the same render; the button turns amber
  ("unsaved changes", `data-dirty`), a value typed back to the stored one
  drops out of the draft, and leaving the page with a draft asks first
  (`beforeunload`). Save lays the draft over the month AS THE DATABASE HOLDS
  IT NOW (so someone else's newer figure is kept), validates, stores, and
  clears only the edits that were sent once `saveConfirmed()` lands; edits
  typed while it was on its way stay unsaved.
- **An administrator may type the Receipt** (office's choice, 2026-09-30):
  stored as `receiptTyped`, it wins over Monthly Sales' figure for that
  month, shown orange with "Monthly Sales says N"; clearing the box drops
  the field and goes back to Monthly Sales. Shop staff: read-only, and rule
  5 refuses a `receiptTyped` a shop user changes. The legacy
  `receiptImported` (CRS 5's 236 / 23) stays unread — only a Receipt typed
  from this date counts. Screen, rule 5, PV and statements (42-gunny-live.js)
  read it the same way.
- Browser run on a copy of live data (stubbed API; each write judged by the
  real guard): every row × Opening / Receipt / Issues on its own, all nine
  in one Save, clearing a typed Receipt, CRS and month changes, a shop user's
  Issues, CRS 20 and 29 — each saved, ticked after the database, and read
  back after a reload.

### Gunny Save carries POLY / C.BOX into Monthly Sales and the last day

Office, 2026-09-30 (`engine/gunnySync.ts`, `npm run verify:gunny-sync`).
Keyed once, in Gunny Stock Management: its Save turns POLY / C.BOX **Issues**
into Empty Polythene Bag / Empty Card+Box **Sales** — the only rows those
bags have on Monthly and Daily Entry, and where their money reaches
remittance — before storing the gunny rows. Worked out first; if it cannot
be placed, nothing is sent.
- **Monthly Sales**: meManualStore's EMPTY row = the Issues (the grid's own
  arithmetic; unchanged figures are not rewritten).
- **The last CALENDAR date** carries what the month's other day sheets have
  not sold (so the month = the Issues, once; more already sold than the
  Issues → refused). Keyed by day: the sheet there is updated in place (its
  remittance and every other row untouched), or — office's choice — CREATED
  as a Daily Entry save makes it (carried Openings, that day's register
  receipts and inspection, Sales 0 elsewhere, no remittance; it counts as an
  entry date and gets a DSS page). Only once the date has come (office's
  choice): before it, Monthly Sales alone, and the first Gunny Save on or
  after the date writes the sheet. Keyed by month: the projection is updated
  if the month was closed; otherwise the month-close projects it. CRS 29: no
  sheet is made without its Free / Cost Rice.
- Then the month republishes and the chain rebuilds from the last day, so the
  next month opens at its Closing (day chain and Gunny Opening alike).
- **50 KG SS** has no row on either screen: Gunny Stock Management only.
- No loop: nothing reads a Gunny figure back from these sales except the
  table's existing rule (POLY / C.BOX Issues = those sales when not keyed).
- Permissions unchanged; /api/state's guards judge the write as ever. Live
  dry run 2026-09-30, read only: CRS 20 → 30-09 created (C.Box 108, Poly 72),
  CRS 5 → 30-09 updated (62 / 22); only those shops' keys; stock guard passes
  as shop user and admin.
- On the day chain, C.Box / Poly have no stock (it is kept here), so their
  hidden Closing on the sheet goes below 0 by the sales — as it always has
  when those bags are sold on Daily Entry.

### Typed POLY / C.BOX Issues give way to a later sale

Office, 2027-01-01 (`issuesFollowSales`, monthly-entry/lib.ts;
`verify:gunny-sync` §8).
- **The fault**: CRS 27 December had POLY Issues 32 typed in Gunny. Daily
  Sales was corrected to 33, Gunny stayed at 32 (a typed figure wins), and the
  next Gunny Save wrote 32 back over the 33.
- **Now the later entry wins.** A Daily Entry save or a month-close that moves
  the month's Empty Polythene Bag / Card+Box sales drops the typed Issues, and
  the row follows the sales again. Gunny Save still writes the other way.
- Kept: when the save did not move those sales, and before the month's last
  day is saved while the typed figure still covers what is sold. 50 KG SS is
  never touched. Rule 5 judges a row without Issues by the sales.

### Gunny Receipt is counted from the saved sales

Office, 2026-09-30 (`engine/gunnyPack.ts`, `npm run verify:gunny-receipt`).
ONE rule for the Gunny screen, the month-close, Daily Entry, rule 5, the PV
and — in `42-gunny-live.js` — the statements:
- **Receipt = the packs the month's saved sales emptied**: per commodity,
  floor(month's sales ÷ pack size) (`bagsOf`) — GUNNY: BRA, AAY, AAY FRK,
  NPHH FRK, PHH FRK, PHH BRA, RRA, NPHH FRK RRA, WHEAT, T.DHALL (+ OAP, APS,
  police BRA) ÷50; POLY: SUGAR, AAY SUGAR ÷50, SALT CIS / RFFS ÷25; C.BOX:
  P.OIL ÷10, OOTY, TAN ÷50. On the MONTH's total from the roll-up, so keyed
  by day and keyed by month give the same count, once.
- **Only rows with a bag box on the Monthly Sales grid are counted.** Police
  sugar / wheat / dhall / palm oil have none there (`NO_GUNNY`), so they left
  `PACK_BASE` on 2026-09-30 — a bag Gunny counted that Monthly Sales does not
  show would be a mismatch. No live month has a police sale that fills a
  pack (largest 10), so no figure moved.
- **The Receipt page's Gunny / Poly switch is saved** on the receipt line
  (`items[id].pack`) for WHEAT, RRA, NPHH FRK RRA (and police BRA); a
  month counts each as its latest receipt dated in that month says, else
  Gunny (receipts saved before 2026-09-30 carry no switch → Gunny).
- **Sales Close no longer sets the Receipt** (office's choice). CRS 7
  September moves from its Sales Close 112 / 11 / 33 to 311 / 39 / 88 —
  its POLY / C.BOX Closings −28 / −55 → 0; every other live shop unchanged.
- **Monthly Sales is the single source — nothing typed overrides it** (amended
  the same afternoon: an administrator's `receiptTyped` does; see "Gunny Stock
  Management's own Save")
  (office's second instruction, 2026-09-30; reverses "an administrator's
  Receipt wins" of the same morning). The Receipt is the SUM OF THE BAG
  COUNTS MONTHLY SALES SHOWS in its Sales column, by pack: `salesBags` is
  one row's count exactly as the grid works it out (the office's stored
  `g_sales` where it keyed one that differs from the division, else sales ÷
  pack size), `monthSalesBags` a whole month's; on screen the table is
  handed the grid's own figures. `receiptImported` is **no longer read** by
  the screen, rule 5, the PV or the statements, and the Receipt box is
  read-only for administrators too. CRS 5 September showed 236 / 23 from a
  Receipt typed off the POS on 2026-09-29 while Monthly Sales said
  **227 / 28** — it now reads 227 / 28 / 61. Live, read only: that was the
  ONLY record with a typed Receipt, and no Monthly Sales row anywhere has a
  bag count differing from the division, so no other shop moves; all 16
  shop-months with sales: Monthly Sales = Gunny screen = Gunny statement.
  The stored `receiptImported` values are left in place, unread.
  `tools/import-monthly-xlsx.mjs` still writes one from an office workbook;
  it is likewise unread — the imported sales' own bag counts decide.
- **Issues are typed by the shop too** (office; reverses 2026-09-26's
  read-only POLY / C.BOX Issues for shop staff). Blank → POLY / C.BOX show
  the month's EMPTY sales, as before; a typed figure is never replaced.
  Rule 5 checks only that it is a number ≥ 0 and that Closing follows.
- **The stored copies follow the sales** (`refreshGunnyMonths`,
  `lib/gunnyRefresh.ts`): Daily Entry's save, a receipt saved or removed,
  the month-close and Gunny Save's following months, and an approved clear
  (`clearExecute.ts`, only a month that keeps a record and whose sales it
  moved) re-work Receipt / Total / Closing and re-carry every following
  month whose Opening is a carried copy — so CB → next month's OB holds.
  Keyed figures stay. Rule 5 judges a re-carried Opening against last
  month's Closing as the same write leaves it.
- **Stored copies saved before this** lag (live 2026-09-30: 18 September
  records, e.g. CRS 11 Closing 870 stored vs 1291). Each shop's next save
  in the month refreshes it; `node tools/refresh-gunny.mjs --month=M
  --year=Y [--crs=…] [--write]` catches all up (dry run; meGunnyStore
  only, backed up, stock guard, under version).
- Golden dump: Gunny and Receipt statements byte-identical for all shops.

### A "from Daily" row's bag counts are saved as typed

Office, 2026-09-30 (recording: CRS 1 September, BRA Rice — Opening bags
29 → 30, Sales bags 59 → 60, Save, the tick — and back on Monthly Entry it
read 29 / 59 again). `npm run verify:daily-bags`.
- **Two faults, both fixed.** The month-close skipped a daily row entirely
  (`if (r.derived) continue`), so its bag boxes — keyable on every row — were
  never sent; the tick was true of everything else. And the roll-up
  re-derived every daily row's bag counts as kgs ÷ pack size on each
  republish, so even a stored figure would have been replaced by the next
  Daily Entry save.
- **Where they live**: `meManualStore[key].dailyBags[sec][id]` —
  `g_open` / `g_receipt` / `g_sales`, only a count that DIFFERS from kgs ÷
  pack size (a typed 0 included). Typed back to that figure → dropped, and
  the box follows its kgs again. Not inside the a / b rows: a row there is a
  hand-keyed month, and a bags-only row would become one the day the sheets
  were cleared.
- `rebuildMonthlyFromDaily` lays them over the daily row (`withDailyBags`:
  Total = Opening + Receipt, Closing = Total − Sales − C.S, the grid's own
  arithmetic), so every republish — Daily Entry save, receipt, rechain,
  Gunny Save, the statement render — keeps them; a count NOT typed still
  follows its kgs. The kgs are untouched and stay the day sheets'.
- They reach what already reads the published bags: the Gunny Receipt
  (`salesBags`: a stored g_sales that differs from the division wins), the
  statements, the PV.
- `syncGunnyToSales` now spreads the month record before rewriting a / b,
  so Gunny Save cannot drop them. The activity log names each change
  ("BRA Rice · Gunny Opening (bags): from kgs → 30").
- Permissions unchanged: the boxes were already keyable for whoever sees
  them; nothing in stockGuard judges bag counts. Clear: a month clear
  removes the record with the month, as before.
- Browser run on a copy of live data, each write judged by the real guard:
  the recording (OB 13, Sales 60 → 13 + 30 = 43, CB −17), then another page,
  a refresh, CRS and month changes; Opening only / Receipt only / Sales only;
  typed back to kgs ÷ 50; CRS 19 with all three — each saved and read back.

### A commodity's bags on the statements are Monthly Sales' bags

Office, 2026-09-30 (`src/legacy/45-bag-counts.js`, `npm run
verify:bag-counts`). CRS 19 September: Palm Oil's Opening bags saved as 53
on Monthly Sales — stored, published, shown again after navigating away —
while CRS Page 2 printed 52. Nothing was cached (every Preview / Print / PDF
re-renders from the database); **Page 2's `bags()` never read a saved
count** — it divided the kgs every time (525 ÷ 10), so Wheat 40 / Toor Dal
11 / AAY Sugar 1 printed 39 / 10 / 0 too. Free Com, Cost Com and B6 read
the stored Opening / Receipt / Sales but took Total and Closing from stored
copies (kgs Total ÷ pack), not the grid's arithmetic.
- `stmtBagCounts(d, id)` is Monthly Entry's `rowFor()`, bag for bag:
  Opening / Receipt / Sales = a count typed on a FROM-DAILY row (dailyBags, a
  typed 0 included), else a stored count above 0 that differs from kgs ÷
  pack, else kgs ÷ pack; **Total = Opening + Receipt, Closing = Total −
  Sales − C.S**. CRS Page 2 (rows and RICE TOTAL), Free Com, Cost Com and B6
  all print from it; a 0 prints "0" where the figure has kgs, blank where it
  has none (Page 2's old convention). The kgs, amounts and every other cell
  are untouched.
- Golden dump: all four sheets byte-identical for every shop. Live,
  September 2026: 69 of 120 sheets change, every changed cell a bag count
  (452 cells) — the saved counts, and Totals / Closings that now add up the
  grid's way (e.g. CRS 19 B.RICE CB 71 → 72, CRS 5 SUGAR TOT 34 → 33).
- Browser run on a copy of live data, each write judged by the real guard,
  the statement built as loadStatementEngine builds it: CRS 19 Palm Oil
  53 → 54 → 52 → 53 (each saved, page left and reopened, Preview and PDF
  equal to the screen), Wheat Sales bags, CRS 1 BRA Opening bags.
- **CRS 29's own Page 2 and B6 too** (office, 2026-10-01). The camp's
  sheets are a separate family (`26-crs29.js`, `c29StockGrid` — one grid
  for both) and still divided the kgs by each row's pack size: CRS 29
  September printed RRA 2 / 25 / 27 / 25 / 1 while its Monthly Sales showed
  the saved 3 / 25 / 28 / 26 / 2, and every Closing as the kgs Closing ÷
  pack (B.RICE 0 where 0 + 471 − 470 = 1). It now reads `stmtBagCounts` too
  (CYL, not stocked, stays kgs ÷ pack); RICE TOTAL adds the rows' counts.
  Live: only bag cells change (15 on each sheet); golden dump identical.
- **An open preview follows the data** (statements/page.tsx): when a store a
  statement reads changes — this tab's save or another person's by live
  sync — the section on screen is built again from the server. Print and
  PDF were already built fresh on every click.
- Localhost, live copy, the Statements page itself (its render / pdf /
  access routes answered by the engine built as loadStatementEngine builds
  it, from the same in-memory database): CRS 1 BRA Opening → 53, CRS 19
  Wheat Receipt +2, CRS 29 RRA Sales +1, CRS 14 (keyed by month) Sugar
  Opening +1 — each saved, the page left and reopened, then Monthly =
  Preview = PDF on all five bag columns; a preview left open went 53 → 54
  when another tab saved.

### Typed Receipt bags on a register row reach the statements

Office, 2026-11-28 (`withRegisterReceipt`, monthlyRollup.ts).
- **The fault**: CRS 26 November, keyed by month. BRA Receipt bags were
  typed 100 for 4985 kg and saved twice, but the statements printed 99
  (4985 ÷ 50). When a row's Receipt kgs come from the Receipt Register, the
  roll-up re-worked its Receipt bags as kgs ÷ pack and dropped the typed
  count. Every CRS 26 receipt row in October and November was one short.
- **Now** a typed Receipt count is kept when the register's kgs equal the
  kgs on the row (the same delivery). Total and Closing bags follow it.
  Bags are re-derived only when the register moved the kgs.
- **Monthly Sales shows it too** (`bagRowFor`, bagChain.ts): the grid
  keeps the typed Receipt count by the same rule, so screen = statement.
- **Openings unchanged** (office: "dont change opening"). Only the CARRY
  into next month (`carriedBagsFor` → `monthBags(…, forCarry)`) still
  re-derives a register row's Receipt bags, so no Opening moved. CRS 26
  October now closes BRA at 22 bags while November opens at 21: the
  office's to settle.
- **From January 2027 the Opening is the Closing shown**, a typed Receipt count
  included (office, 2027-01-01; `BAGS_CARRY_AS_SHOWN_FROM`, bagChain.ts).
  CRS 5 and 23 closed December one bag above where January opened, in ten
  rows. Every 2026 Opening stays as it was.
- **Audit, 2026-11-29** (live, read only, September–November, 29 shops,
  CRS 29's own Page 2 aside): 6,160 figures, each Monthly Sales figure (kgs
  and bags, from Daily or Monthly Entry, and every typed bag count) against
  the cell CRS Page 2 prints. 0 mismatches.
- Live, read only, October and November, every section of every shop:
  only CRS 26's Page 2, B6, Free Com and Cost Com changed, in Receipt /
  Total / Closing bag cells. November: BRA 21 + 100 = 121 − 64 = 57, PHH BRA
  40 + 78 = 118 − 71 = 47, Wheat 43, Sugar 20, CYL 10, AAY 7. No kgs moved.

### Bag counts carry: last month's Closing bags are this month's Opening

Office, 2026-10-01 (`src/lib/engine/bagChain.ts`, `npm run verify:bag-carry`).
CRS 23: September's BRA Opening bags were saved as 47 (2316.998 kg ÷ 50 =
46) and closed at 47, and October opened at **46**. Every Opening bag count
nobody had typed was worked out again from the kgs. A bag count is a stock
figure of its own:

    Opening bags + Receipt bags = Total bags
    Total bags − Sales bags (− C.S bags) = Closing bags
    last month's Closing bags = this month's Opening bags

- **Opening = last month's Closing bags**, worked out month by month from
  the shop's first month (`carriedBagsFor`; a month holding nothing passes
  it through). Never from the kgs.
- **A typed Opening wins**: on a "from Daily" row it is `dailyBags.g_open`,
  kept only where it differs from the carry. On a hand-keyed row the
  month-close marks it `g_openFixed`. A hand-keyed row saved WITHOUT the
  mark follows the carry: its stored `g_open` is a copy, not read. So a
  September change reaches October, and nothing stored goes stale.
- **Only in a shop's FIRST month** (nothing earlier to carry from) is the
  Opening what it always was: typed or imported, else kgs ÷ pack. Live
  2026-10-01: September is every shop's first month, so September is
  unchanged everywhere.
- **Receipt and Sales bags are unchanged**: typed, else the office's stored
  count, else kgs ÷ pack. They are movements keyed with their kgs, and the
  Gunny Receipt adds up the Sales bags.
- **Rows that carry nothing**: Empty Card+Box / Polythene Bag, whose stock
  is Gunny's, and the police rows with no bag boxes (`NO_GUNNY`).
- **One rule everywhere it shows.** Monthly Sales' `rowFor` and its save
  both use `bagRowFor`. The statements get each month's Opening from the
  server: `loadStatementEngine` hands the engine `ctx.bagOpening` =
  `bagOpeningLookup(stores)`, and `stmtBagCounts` (45-bag-counts.js) takes
  it over its own rule. That covers Page 2, Free Com, Cost Com, B6 and CRS
  29's sheets. With no lookup (the goldens), or where it says nothing, the
  builders' rule stands, so `verify:statements` is unchanged.
- **No stored data needed fixing**: live holds September only (every
  shop), and nothing is stored for October; the carry is worked out when
  read. October Openings that move from kgs ÷ pack to September's Closing
  bags (read only, 2026-10-01): **80 rows in 24 shops**, by ±1 mostly
  (CRS 19 BRA 71 → 72, CRS 23 BRA 46 → 47 / SUGAR 13 → 14 / WHEAT 10 → 11).
  Two September Closings are **−1** (CRS 20 AAY SUGAR, CRS 30 PHH FRK):
  more bags sold than held by count. They carry as −1, which is what
  Monthly Sales already shows as September's Closing, and are the office's
  to correct.
- All 615 shop-commodity rows: October Opening = September Closing. All 1,584
  September + October rows add up (OB + RC = TOT, TOT − SAL − C.S = CB).
- Localhost, live copy, each write judged by the real guard:
  - CRS 23 October opened 47.
  - September Sales bags 46 → Save → September CB 1 → October OB 1, on
    Monthly Sales, Page 2 Preview and the PDF. Gunny Receipt 46.
  - Same after Dashboard and back, a refresh, and CRS / month changes.
  - October Opening +1 / Receipt +1 / Sales +1 moved Total and Closing at
    once. Saved as `g_openFixed` 2, reopened 2, Preview 2.
  - CRS 19 October opens at September's 72.

## The Gunny statement: three rows, one column

`buildGunny` in `12-statement-builders.js`. Two things the office asked for
(2026-09-20), both changing what prints:

- **The spare fourth row is gone.** A row of eleven empty cells printed under
  50KG SS / POLY / C. BOX on every statement — a ruled line from the paper
  form. The three varieties always print, a variety with no figures keeping
  its row with its cells empty: a stock statement that leaves a variety out
  reads as if none was ever held.
- **Every variety's figures print in the EMPTY GUNNY sub-column**, leaving
  GUNNY WITH GRAINS blank. 50KG SS used to be written into WITH GRAINS while
  POLY and C. BOX went into EMPTY, so the figures sat in different cells down
  the sheet and read as scattered. The office named EMPTY GUNNY as the column
  for all three. **Which figure belongs to which variety and stage is
  unchanged** — only the cell it prints in moved.
- That is also where the Receipt statement's own gunny report (`gRow` in
  `buildReceipt`) has always put them, so the two sheets now agree — which is
  a reason to believe the column is right.
- A closing balance of zero still prints `0`; every other zero still prints
  blank. That rule is untouched.

`npm run verify:gunny-rows` states the whole table cell by cell at one, two
and three varieties with figures, and at none.

## The Receipt statement's rows follow its receipts

`buildReceipt` in `12-statement-builders.js` reproduces a paper form with ten
ruled lines — seven, a TOTAL, three more, a second TOTAL — and it used to emit
all ten whether or not there was anything to put on them. A month with two
receipts printed two rows and eight empty ones; a month with none printed ten
empty rows under the headings. **The office asked for the lines to follow the
entries** (2026-09-20), so:

- one row per receipt recorded, and nothing reserved;
- a batch's TOTAL only when that batch has rows, so a month with no receipts
  leaves the headings standing alone above the gunny report;
- the second block is no longer capped at three (`slice(7,10)` → `slice(7)`):
  an **eleventh receipt in a month used to be left off the statement
  altogether**, and off its TOTAL with it.

`buildDataRow` and `buildTotalRow` are untouched, so a recorded receipt prints
exactly as it always has. **This is an intended change to a statutory format,
so the `*_receipt.html` goldens no longer match** — as is true of
`*_gunny.html` above. Both must be regenerated
and the diff shown to the office once `public/golden-stores.json` is refreshed
(see below). It was proved instead by rendering every shop's receipt section
before and after the change from the same data
(`node tools/render-section.mjs receipt <dir>`): the only difference is the
removed blank rows. `npm run verify:receipt-rows` covers 0, 1, 2, 4, 7, 8, 10,
12 and 25 receipts through the real engine.

**`public/golden-stores.json` is stale** (re-dumped from live on 2026-09-17,
after the Initial OB entries), so `verify:statements` already fails 285 of 306
on `dev` for reasons that have nothing to do with any of this. Until it is
refreshed — `node tools/dump-golden-stores.mjs`, then re-render and review —
that check cannot see anything, receipt sections included.

## What a SCREEN prints

The statements print from a window of their own (`printDoc.ts`, below), which
holds none of the app. A screen that prints ITSELF is the other case, and
until 2026-09-27 **there was no `@media print` rule in the app at all**:
`#sidebar` is `height:100vh` and stood down the left of every sheet, `#main`
hides its overflow and `#content` scrolls, so the paper got a squeezed column
of statement cut off at whatever happened to be on screen.

`src/app/print.css` (loaded by the root layout) takes the furniture away and
unclips the page; `src/lib/printArea.ts` marks one area as the thing being
printed. `npm run verify:print-layout`.

- **Nothing here changes how a statement looks** — its own styles still decide
  that. The rules hide `#sidebar`, `#topbar` and `.no-print`, set
  `overflow:visible` and `height:auto` on the shell, and make anything still
  `fixed` or `sticky` static.
- **`position: absolute`, never `fixed`.** A fixed element prints its first
  page and nothing after it — which is how a multi-page PV lost everything
  past page one. The DSS viewer got this right from the start
  (17-dss-export.js) and is untouched.
- **A wide-screen table is brought back to the paper's width** inside a print
  area (`min-width:0;max-width:100%`): a `min-width:1400px` table in a
  horizontal scroller keeps that width on paper and drops its right-hand
  columns off the sheet, and because an absolutely placed area does not
  scroll, nothing shows that they are gone.
- Two screens print themselves: **Monthly Entry's statement preview** and the
  **PV on Reports**. Both now call `printArea()` and mark their document
  `.print-area`; the PV carries its own `@page{size:legal landscape}` — see
  "The PV sheet: Annexure-I on A4 or Legal paper", below.
- The check also refuses a NEW screen that calls `window.print()` without
  either printing an area or opening a document of its own — which is how
  this fault would come back.

## Exporting statements — PDF and Excel

`src/lib/statements/`. The builders are NOT involved: they still produce
exactly what the 306 goldens hold, and everything here is assembly of that
output. `npm run verify:statement-export` drives both exports over all 306.

- **Print (and so Save as PDF): one statement, one sheet.** `printDoc.ts`
  wraps each section — and each COPY of a `copies: 2` section — in its own
  `.stmt-sheet`, and appends its page rules AFTER every section's own
  `<style>`. Three faults lived here: nothing ever broke a page
  (`STMT_PRINT_CSS` breaks on `.stmt-page`, a class no builder emits); the
  Daily Sales builder's `@media print{@page{size:A3 landscape}}` is a
  DOCUMENT rule, so one wide statement put every other one on A3, which an A4
  printer then shrank; and its `body{font-size:8px}` reached everything.
- **Named pages are what keep them apart**: `@page stmtP` / `stmtL` (A4
  portrait and landscape, 8 mm margins), assigned per sheet. A named page
  beats the builder's unnamed `@page` for the elements that use it, so the
  A3 rule can stay where it is and the goldens stay byte-identical.
- **…but a named page cannot reach the FIRST page** (office, 2026-09-27).
  Chrome takes page one's size from the document's own `@page` and changes
  size only at a break, so the first statement printed on whatever the
  default was — **A3 landscape**, from the Daily Sales builder — in an
  otherwise A4 job, and every printer and Save-as-PDF then shrank the whole
  document to fit that one page. That is why the statements came out small
  and squeezed. Two rules fix it, both in `pageCss`:
  - **an A4 default** (`@page{size:A4 landscape}`), which also overrides the
    builder's A3. **Landscape**, because the default page is the box the
    browser fits the document to: against a 210 mm portrait default every
    landscape sheet is wider than its page and the whole job shrinks — the
    Receipt's smallest type went 5.2 pt → 3.6 pt when it said portrait;
  - **`@page :first`** carrying the first statement's own paper and margins.
  Naming the page on the `<main>` wrapper does not work, and neither does
  taking its box away with `display:contents` — both were tried against real
  PDFs. `npm run verify:print-pdf` prints the document with headless Chrome
  and reads the page sizes back out; it fails on all three counts against the
  old rules.
- **Print is ONE server-made PDF, printed in ONE session** (office,
  2026-09-27). Why, in the order it was learnt:
  - An HTML print reaches a physical printer with ONE Layout for the whole
    job. The statements mix landscape and portrait sheets, so on the
    office's EPSON (Layout = Portrait) every landscape sheet was shrunk
    sideways onto portrait paper — small, pushed left, half the page empty.
    Save-as-PDF hid it, because a PDF holds a size per page.
  - Splitting the print into a landscape job and a portrait job fixed the
    paper but made two print sessions, which the office would not accept;
    and a second `window.open` from `afterprint` is not a click, so Chrome
    blocked it ("The print window was blocked by the browser").
  - So **`/api/statements/pdf` renders the print document (printDoc.ts,
    unchanged) to ONE PDF in headless Chrome** (`lib/statements/pdfServer.ts`,
    `preferCSSPageSize`, so each sheet keeps its own A4 orientation), and the
    page prints that file from a hidden same-origin `<iframe>` loaded from a
    `blob:` URL (`printPdfBlob`, `lib/statements/printFrame.ts`). One dialog,
    every selected sheet in order, and the PDF viewer turns each page to the
    paper instead of shrinking it. No pop-up; nothing of the app can reach
    the paper, because the PDF is the whole document.
  - The **📄 PDF** button downloads that same file; **Print This** in the
    preview uses the same route for one statement.
  - If a browser refuses to print a PDF from a frame, the office is offered
    "Open PDF" — the only `window.open` left, and it runs on that click.
  - `verify:print-pdf` §4 drives the production `htmlToPdf` over mixed
    (P→L→P→L), landscape-only and portrait-only selections and reads the
    pages back: one file, every page A4, each in its own orientation, in the
    order ticked. `verify:print-layout` §6 holds the architecture.
  - **Deploy:** Chrome on Vercel is `@sparticuz/chromium` (~60 MB), kept
    out of the bundle with `serverExternalPackages` and shipped with
    `outputFileTracingIncludes` (next.config.mjs). The route sets
    `maxDuration = 60`; a cold start unpacks Chrome first (~5 s locally for
    a four-statement PDF). Locally it uses the installed Chrome (or
    `CHROME_PATH`). **Not yet proven on Vercel** — the first deploy is the
    test; check the function's size, memory (Chrome wants ~1 GB+) and time.
  - **Not provable from here:** that the office's printer driver turns
    landscape PDF pages to the paper. Chrome's Windows PDF printing
    auto-rotates; the office's first print is the confirmation.
- **Exactly what is ticked now** (`lib/statements/selection.ts`,
  `selectedInOrder`): the offered sections in their listed order, filtered by
  the ticks — never click order, never an id the shop/month no longer offers.
  The server then builds exactly those, de-duplicated, in that order. The
  four `copies: 2` statements (CRS Page 2, Gunny, Remittance, CRS Police)
  still print twice — the office confirmed the two-copy rule stays
  (2026-09-27). `verify:print-layout` §7; the whole flow (single, three,
  select-all, 5−2, stale tick, repeat print, zero `window.open`) was driven in
  a real browser against live documents.
- **Orientation is measured, not listed**: `columnCount` reads the parsed
  grid, so a builder that gains a column keeps printing right. Over 9 columns
  goes landscape (Receipt is 37, Daily Sale 22, CRS Page 1 only 2).
  `ALWAYS_LANDSCAPE` is the exception the office asked for: **CRS Police,
  Card Details and RBI** are filed on their side whatever their width (they
  are 9, 8 and 8 columns, just under the threshold). It applies to the
  preview, the printed sheet and the Excel page setup alike.
  **CRS 29's Indent** joined the list on 2026-10-01 (8 columns; office asked
  for A4 landscape): one page, and its table across the page — the camp's
  sheets cap their width at 900px (`.c29-wrap`, ~238 mm), so `pageCss` lifts
  that cap for the Indent sheet alone (`.stmt-sheet[data-section="indent"]`;
  the builder's markup is untouched). Printed with headless Chrome from live
  data: 297 × 210 mm, 1 page, text 9.5–287.6 mm across, signatures on it; in
  a select-all PDF of all 12 CRS 29 sheets only the Indent's page turned.
- **Excel: one statement, one WORKSHEET**, in one .xlsx. It used to be the
  statements' HTML with a `.xls` name — Excel opened it as a single sheet,
  and the flex-laid-out statements collapsed on top of each other.
  `sheetModel.ts` parses a statement into a grid (tables, and the flex rows
  that CRS Page 1 is made of), `toWorkbook.ts` writes the sheets.
- Parsed from the markup string, NOT through DOMParser, so the same code runs
  in the browser and under Node in the verify script.
- Numbers are written as numbers with the decimals the statement printed
  (`4750.000` stays three places); anything else stays text, so a date or
  `998 & 59` is never reinterpreted.
- `xlsx-js-style` writes cells, styles, merges, widths, heights, margins and
  defined names but has NO writer for freeze panes or page setup, so
  `applyPrintSetup` unzips the file and edits each sheet's XML (fflate).
  Order matters: `sheetPr` first, `pageSetup` last, or Excel calls the file
  corrupt — and the writer already emits a `<sheetViews>`, so the freeze pane
  must REPLACE it rather than be added beside it.
- Header rows repeat on every printed page through `_xlnm.Print_Titles`, and
  each sheet gets a `_xlnm.Print_Area`, A4, fit to one page wide.
- `node tools/sample-statement-export.mjs crs19 <outDir>` builds both files
  from the goldens — no database, nothing live — for looking at the format.

### The office's master workbook as the format

`src/generated/statement-template.json` is `CRS 19 AUG'26.xlsx` read by
`tools/extract-template.mjs` **with every figure, name, month and phone
blanked** — rerun the privacy scan after re-extracting. A data cell keeps
its caption (`p`: `"RICE CARD : "`, `"POLICE RECEIPT FOR THE MONTH OF "`,
`"CRS."`), and the fill supplies what follows.

- `TEMPLATE_FILL` in `templateFill.ts` lists the sections drawn on the
  office's sheet: `crs_page1` by caption, `crs_police` by table (row label ×
  column heading, figures only into non-static cells, title lines by
  caption prefix). Everything else still renders our own markup.
- Preview and Print draw the same `templateSheetPreview` markup.
  Formulas are evaluated for display (`evaluateFormulas`); the export keeps
  them unless a value was filled, and drops cross-sheet ones.
- **CRS Police and RBI fill their page** (`fillsPage`: the office prints them
  above 100%, not fitted). On the template sheet that is `fillScale` —
  worked out from the office's widths and heights, never below its own
  percentage; on our markup (RBI) it is `fillSheets` measuring in the
  browser. The Excel export keeps the office's own 145% page setup.
- **Remittance: CEREAL ACCOUNT is narrower, and the page has a right margin**
  (office, 2026-09-27). Measured on the printed PDF, the table ran from
  11.6 mm to **208.5 mm on 210 mm paper** — printers cut off TOTAL AMOUNT and
  the signature. Two causes, both fixed:
  - the workbook's right margin is 0 (Excel's "printer minimum", but as a CSS
    page margin it is the paper's edge) → now 5 mm, the same as the left
    (`pageSetup.ts`);
  - CEREAL ACCOUNT, empty on most shops' sheets, was 16% of the width → 11%.
    The table is 95% wide and centred (`buildRemittance`), with every other
    column's width unchanged as a share of the page, so TOTAL AMOUNT moved
    ~9.6 mm inward. The fill zoom is measured off the statement's wrapper, not
    the table, so the narrower table is not stretched back.
  After: borders ~10 mm from each edge, type unchanged (7.5–9.7 pt). Every
  shop's Remittance was rendered before and after: only the table width and
  the `<col>` widths differ. **An intended change to a statutory format, so
  the `*_remittance.html` goldens no longer match** (like receipt and gunny).
- **Free Com and Cost Com print between equal margins** (office,
  2026-09-27). Their workbook right margin is 0 too, so both ran to 297.1 mm
  of 297 — CLOSING BALANCE, CRS NO and AREA SUPERVISOR cut off — and Cost Com
  sat 18 mm in from the left. Changing their `margins` would also move the
  Excel page setup, so the printed page / PDF takes `paper` instead
  (`paperMargins()`, read by `printDoc.ts` and `printableBoxPx`; the Excel
  export keeps the office's `margins`):
  - Cost Com: 9 + 9 mm, the same 18 mm in all — the table is the same size
    and moved exactly 9.0 mm left (CRS NO 283.5 → 274.5 mm);
  - Free Com had only 3.4 mm of margin in all: 5 + 5 mm makes it 6.6 mm (2.2%)
    narrower, column shares unchanged.
  Type unchanged (6.0–9.7 pt), one page; no cell overflows at the new widths
  in any of the 30 shops. The builders are untouched, so no golden changes.
  **B6** the same day, like Cost Com: its 17.1 mm split 8.55 + 8.55, same
  size, moved 8.7 mm left (text 21.9 → 297.1 mm became 13.1 → 288.4 mm).
  **Still at the paper edge, not yet asked for:** Daily Sale and Gunny
  (right margin 0, measured 297.1 mm of 297); Receipt has 3.9 mm.
- **CRS Page 2 and B6 GROW to fill their A4 landscape page** (office,
  2026-10-01; `growsToPage` in pageSetup.ts, `data-fill-grow` in
  fillPage.ts, `npm run verify:page2-fill`).
  - **The problem**: Page 2 printed at 5.6 pt and stopped at 140 mm of
    210, its table `width:100%`, so the existing fill could not enlarge it.
    B6 printed at 6 pt and stopped at 156 mm.
  - **How they grow**: `fillSheets` lays each one out NARROWER, at the width
    that, zoomed back out to the printable width, fills the printable
    height. So type, padding, ROW HEIGHT, borders, the summary box and the
    signature line all grow by one factor. Both also stretch, so any height
    left goes into the rows.
  - **Nothing clips**: it backs off (×0.97 a step) while any cell is
    narrower than its text, or the sheet would be taller than the page.
    Worst case (every row, 9-digit figures): Page 2 ×1.07, B6 ×1.22, one
    page, no cell clipped.
  - **CRS 23 September**:

    | | Page 2 before | Page 2 after | B6 before | B6 after |
    | --- | --- | --- | --- | --- |
    | Zoom | — | ×1.41 | — | ×1.22 |
    | Text reaches | 140 mm | 192 mm | 156 mm | 188 mm |
    | Table type | 5.6 pt | 7.9 pt | 6 pt | 7.3 pt |
    | Title | 9.7 pt | 13.7 pt | 9.7 pt | 11.9 pt |
    | Summary / signatures | 7.5 pt | 10.6 pt | | |

    B6 is height-bound by its 33 rows. All one page; Page 2's two copies
    both grow.
  - CRS 29's own Page 2 and B6 (narrower sheets) fill the page too:
    Page 2 9.9 pt, B6 13 pt.
  - **Figures unchanged**: every printed token and every data and summary
    row is identical before and after (Page 2 and B6, CRS 23 and 29). 14
    shops print one page each. The builders are untouched (no golden
    changes).
  - **Preview = Print = PDF**: the preview runs the same `fillSheets` on the
    same wrapper (`SheetPreview`), and Print / 📄 PDF are the server's
    headless-Chrome PDF of the print document, which carries the fill script.
- **The fill re-measures once fonts are in, and in print** (office,
  2026-11-02: CRS 23 October's Page 2 PDF came out cut at the right).
  - `fillSheets` ran once, while the page was still loading. A sheet sized
    for one face no longer fits when a wider face arrives later, and the
    server's Chrome substitutes its own fonts for Calibri.
  - Reproduced locally by loading a wider "Calibri" late: Page 2's headings
    were clipped.
  - Now `FILL_SCRIPT` runs again on `document.fonts.ready` and on
    `beforeprint`. `htmlToPdf` re-runs it in print media
    (`REFILL_SCRIPT`) just before `page.pdf()`. A table wider than its box
    also counts as clipped, so the zoom never carries columns off the paper.
  - **CRS Page 2's POLICE row had 16 cells, not 17**: its amount printed
    under RATE, and its last CLOSING cell was missing, breaking the
    right-hand border. It now has 17, with the amount under AMOUNT. Live
    October: only that row changed, on 29 shops' Page 2.
  - Not proven on Vercel; the first deployed PDF is the test.
- **Remittance and Sale Tax stretch to the foot of the page**
  (`stretchesToPage`, office request 2026-09-21; COLL too). They are fit-to-page,
  which only shrinks, so `fillSheets` enlarges them as far as the width
  allows and then gives the height still left to the main table's rows
  (`data-fill-stretch`) — taller lines, same cells. Printable height is the
  office's own margins, with 3% spare so nothing tips onto a second page.

### COLL — the Advance block is its own one-column table

`buildColl` in `24-coll.js` (which overrides the one in
`12-statement-builders.js`). "ADVANCE FOR THE MONTH OF OCT'2026" prints
under the report as COMMODITY + one quantity column, in the office's row
order from the master's Coll sheet (rows 34–46, PHH FRK twice included) —
it used to be a section of the main table with six columns an advance does
not have (office request 2026-09-21). The quantities are still blank: there
is no source for them. Every shop's COLL was rendered before and after and
is byte-identical outside that block.

**An Advance receipt never reaches COLL's closing balance** (office,
2026-09-25). `npm run verify:coll-advance`.

- A receipt typed **Advance** on the Receipt Entry page is stock drawn ahead
  for next month. The Collector's sheet states this month's own movement, so
  the advance is out of RECEIVED FROM GODOWN, TOTAL **and** the CLOSING
  BALANCE, and prints instead in the ADVANCE FOR THE MONTH OF … table under
  the report, commodity by commodity, from the receipts actually keyed.
- **It was reaching the closing balance because two functions did not exist.**
  `collRow` has always asked for `rcpHasRowsInMonth` / `rcpRegularQty`, but
  they lived in `33-receipt-type.js`, which went in the port — nothing defined
  them in the generated module, the `typeof … === 'function'` guard was false
  on every render, and COLL fell back to the monthly receipt figure, which
  counts both types. They now live in `24-coll.js`, its only reader. A row
  with no `type` is a Regular receipt: the field was added later.
- The stored monthly close counts an Advance receipt like any other (the grain
  IS in the shop — `receiptRollup.ts` says so), so COLL takes the advance back
  off that figure and changes nothing else in it; C.S and the rest stand.
- **Only COLL.** CRS PAGE2, RBI, the DSS, Daily and Monthly Entry all still
  count an Advance receipt as stock received. Checked by rendering every
  section of every shop before and after: the only file that changed is COLL.
- The office's second "PHH FRK" row (its sheet, row 42) **is PHH BRA** —
  confirmed 2026-09-25. A commodity taken in advance that the office's table
  has no row for (AAY, the police lines) gets a row added under them: it has
  been kept out of the closing balance, so leaving it off would lose it.
- Live, September 2026: one advance receipt exists (CRS 7, 24-09 — BRA 5000,
  PHH BRA 1950, WHEAT 500, T.DHALL 500, P.OIL 400, SUGAR 700, AAY 250, AAY
  SUGAR 13). Every other shop's COLL changes only in that row label.
- The **Advance LOAD** (`meAdvanceStore`, keyed on Monthly Entry) is a
  different, older lever: it nets off RECEIVED and says so in the note under
  the table.
- **An Advance Load and Advance receipts for the same stock are taken off
  ONCE** (office, 2026-10-30; `collRow`, `verify:coll-advance` §5).
  - **The fault**: CRS 8, October 2026, had its advance receipts (22-10 and
    28-10: BRA 2250, RRA 250, SUGAR 300, T.DHALL 300, AAY 100, AAY SUGAR 4,
    PHH BRA 2000, P.OIL 280) AND the same figures typed as the Advance Load.
  - COLL left the receipts out of RECEIVED, then took the load off the
    REGULAR receipts again, and took both off the stored Closing.
  - BRA printed RECEIVED 0 and CLOSING **−967**, where the shop received
    2004 and closed at 1037. Seven rows went negative, and the sheet said
    "net of an advance load of 4096".
  - **Now** the load nets off only what exceeds the month's Advance
    receipts for that commodity (`max(0, load − advance receipt)`, still at
    most the regular receipts). A load with no advance receipt works as
    before.
  - **Live, read only**: CRS 8 October is the only Advance Load in the
    database. Only its COLL changed, out of 836 sections (September and
    October, every shop).
  - Every row now equals an independent count from the raw records:
    Opening (30-09's Closing) + regular receipts − October's sales.
    Examples: BRA 2500 + 2004 − 3467 = 1037, SUGAR 496.5 + 503 − 823 =
    176.5, P.OIL 88 + 562 − 574 = 76.
  - The ADVANCE FOR NOV'2026 table is unchanged. Preview = PDF.
  - ALLOTMENT prints 0 because no October allotment is saved for CRS 8.

**COLL's TOTAL is Opening + Received from Godown** (office, 2026-10-30;
`collRow`, `verify:coll-advance` §6).
- **ALLOTMENT is not stock.** It still prints in its own column, but it is
  no longer added to TOTAL. The grain arrives as the godown receipts, so
  adding both counted it twice.
  - CRS 8 October BRA printed 2500 + 5504.4 + 2004 = **10008.4** beside
    SALES 3467 and CLOSING 1037. It now prints TOTAL **4504**.
- **The rule, per row**: TOTAL = Opening + Received (− shortage + excess,
  as before), and CLOSING = TOTAL − SALES.
  - The TOTAL row adds the rows' totals.
  - A stored Closing is still used where the month has one.
- **The only CLOSINGs that moved** are months not yet keyed, whose Closing is
  worked out as TOTAL − SALES. An allotment alone showed there as stock in
  hand (CRS 5 October BRA 6295.5, CRS 12 PHH BRA 3435, CRS 10 OAP 5); they
  now read 0.
- **Live, read only**, September and October 2026, every section of every
  shop, before and after:
  - only COLL sheets changed: 9 in September, 8 in October;
  - in 360 rows, 154 TOTALs and 13 not-yet-keyed CLOSINGs moved, and no
    other cell;
  - every row now reads TOTAL = Opening + Received. Three rows also carry
    their inspection shortage (e.g. CRS 10 September PHH FRK: 1195.982 +
    2587 − 20).
  - Preview = PDF for CRS 8 October.
- Daily / Monthly Sales, the DSS, every other statement and all saved data
  (allotments included) are unchanged.

**COLL has no signature line** — the staff name and AREA SUPERVISOR under
its tables were taken off (office, 2026-09-21); it ends with the Advance
table. Every other sheet keeps its own. COLL also stretches to its page like
Remittance and Sale Tax (`STRETCH_TO_PAGE`): its main table's rows grow to
the office's bottom margin.

Under the title COLL prints the shop's code alone, centred at 13px (`22CA005PN`) —
"CRS 19" beside it was dropped (office, 2026-09-21). A shop with no code on
the master falls back to "CRS n" so the sheet still says whose it is.

**The app's table CSS stops at a statement.** `globals.css` styles bare
`table`/`th`/`td` for the app's own lists, and those rules used to reach
every statement in the preview: cells at 13px against the statement's own
7.5–10px, headings muted grey and uppercase, the last ruled line dropped,
rows shaded on hover. The print window never loads `globals.css`, so the
preview was showing a different document from the paper. They are now
`:where(td:not(.stmt-sheet *, .tpl-sheet *))` and so on — zero specificity,
so the app's own tables are unchanged — and `.stmt-sheet` sets `color:#000`.
Side effect worth knowing: sheets like CRS Page 2 now LOOK smaller in the
preview, because that is the size they have always printed at.

CRS Page 2, Free Com, Cost Com and B6 print their "NAME OF THE B.C … CRS
NO" line at 12px (was 10px; office, 2026-09-21).

### CRS Page 1 — saved Card Details and saved Allotment, nothing else

`buildCrsPage1` (office, 2026-09-21). `npm run verify:page1-card-allot`.
npm run verify:staff-posts     B.C / P.K.R by users-table role on every sheet: only BC, only Packer, both, none, role moved
npm run verify:daily-date-nav  Daily Entry ← Previous | Current | Next →: from the date on screen, calendar edges, stops at today

- **Allotment is the saved Allotment (`meAllotStore`) only.** It used to fall
  back to the month's godown receipts when no allotment was saved — and no
  allotment had ever been saved, so every Page 1 printed receipts under
  ALLOTMENT (CRS 19 Sep: 402 & 26.5, 851, 318 & 314…). A month with nothing
  saved now prints the captions with nothing after them; a saved month prints
  0 for a commodity it did not allot. The `receiptQty` redirect in
  `22-allotment.js` is left alone for its other reader (COLL).
- **Lines 1–5 are the office's; 6 and 7 are added**: 1.RICE&AAY = BRA & AAY,
  2 SUGAR & AAY_SUGAR, 3 WHEAT, 4 TOOR & PALM, 5 PHH_BRA & PHH_FRK,
  6.NPHH&AAY FRK, 7.RRA&NPHH RRA. There is no line 8: an 8.OAP&APS line was
  added and the office had it taken off, so OAP and APS allotments do not
  appear on Page 1.
- **Cards are placed by card id, in the office's order and captions**, plus
  LOF AAY CARD (the office's form had no row for it, so its count was in the
  total and nowhere else) and TOTAL CARD DETAILS = `d.cards.total`, the same
  sum Monthly Entry shows. A carried-forward draft nobody saved is not shown.
- **Staff lines follow the shop's roles** — see "Who signs a statement",
  below. The office's form (worded for CRS 19's Packer) is re-captioned per
  shop by `officeSheetFor()`; both posts add a name row and a signature block.
- The extra rows are added to the office's sheet in code
  (`templateAmend.ts`, `officeSheet()`), not in the extracted JSON, so
  re-extracting the workbook cannot lose them. Preview, Print and Excel all
  read the sheet through `officeSheet()`.
- Nothing is cached: every preview/print/export re-renders on the server from
  the database, so a save shows on the next preview. Live has no saved Card
  Details or Allotment for any shop (2026-09-21), so Page 1 currently shows
  0 cards and blank allotment everywhere — that is the saved data.

## Who signs a statement — B.C, P.K.R, both or neither

`src/legacy/43-staff-posts.js` (office, 2026-09-21). `npm run verify:staff-posts`.

- **The users table decides**, by role: `BC` prints as B.C / BILL CLERK / BC,
  `Packer` as P.K.R / PACKER / PKR — each sheet keeps its own wording. Only
  active users of that shop count; a role changed on the Users screen shows
  on the next render (the server reads the users table every time).
- **CRS_MASTER's `bc:`/`packer:` columns no longer name anyone on a
  statement.** They are spreadsheet columns, not roles: CRS 5, 8, 19, 28 and 29
  have a Packer in `bc:`, so every sheet called that Packer the Bill Clerk.
  `23-crs-master.js` still sets `d.bcName`; 43 runs after it and resets it.
- Only BC → B.C lines only. Only Packer → P.K.R lines only. Both → both, each
  with its own name and mobile, BC first (a phone line that could be read as
  either person's says whose it is, e.g. `CONTACT NO (P.K.R)`). Neither →
  no staff line at all, never an empty label or a ruled blank.
- Builders print through `staffJoin(d, fn)`, one line per filled post. A
  shop with only a Bill Clerk renders byte-identical to before (all 182
  sheets checked); the rest change only in their staff lines.
- Live, 2026-09-21: only BC 1, 9–12, 14–17, 23, 26, 27, 30; only Packer 5, 8,
  19, 28, 29; both 7, 20, 24, 25; none 2–4, 6, 13, 18, 21, 22.

### The Allotment section lists eight commodities

Office, 2026-11-01 (`ALLOT_IDS` in engine/commodities.ts, read by
`useAllotItems` / `meAllotItems`).
- **The rows**: RICE (BRA), AAY RICE, SUGAR, AAY SUGAR, WHEAT, T.DHALL,
  P.OIL, PHH RICE (PHH BRA), in that order. Quantity and Advance Load are
  keyed for these alone. CRS 29 keeps the camp's own seven.
- **Display only**: a figure saved earlier for another commodity stays
  stored and is still read. Live 2026-11-01 there are three:
  - CRS 19 September PHH FRK 4293 (Page 1 line 5);
  - CRS 10 October OAP 5 (COLL's ALLOTMENT column);
  - CRS 8 October Advance Load RRA 250 (COLL).
  They can no longer be changed on the screen; `tools/set-allotment.mjs`
  can still write any Section A commodity.
- Page 1's lines 6 and 7 (NPHH & AAY FRK, RRA & NPHH RRA) are not keyed
  here any more, so they print 0 on a saved month. That is the office's
  call (they were added at its request on 2026-09-21).

## Dashboard → Card Details & Allotment

A Quick Action (🪪, office 2026-09-28; `npm run verify:card-jump`) that
opens Monthly Entry scrolled to the EXISTING Card Details & Allotment
section (`CardAllot`, wrapped in `#card-details`) — there is no second Card
Details page, and nothing in CardAllot changed. `monthly-entry/jump.ts`:
the Dashboard leaves a one-time sessionStorage marker (the router may put
`#card-details` in the address only after the page mounts), the address
carries it for a reload; Monthly Entry scrolls once data is `ready` and the
section exists, settles once more after 450 ms (the tables above grow as
they render), focuses it, flashes it, then clears both so a change of month
does not jump again. A shop user's shop is preset, so it goes straight
there; an administrator has none, so the shop box is focused with "Choose a
CRS shop for Card Details & Allotment" and choosing one opens the section.
The Quick Actions row is five across (a phone stacks them).

## Card Details & Allotment boxes: typing, the wheel, Enter

`monthly-entry/NumInput.tsx`, used by every Card Count, Allotment and
Advance Load box (office, 2026-09-28; `npm run verify:card-inputs`).
- **The recording**: Sugar Card focused, pointer beside it, page scrolled —
  and the count stepped 0 ↔ 1 by itself. Chrome changes a FOCUSED number
  input on the mouse wheel; the same steps against the old box gave
  0 → 1 → 0 → 1. The wheel now scrolls the page (#content) and never steps
  the figure.
- While a box has focus it shows exactly what was typed (`draft`) — the old
  box showed the stored value reformatted on every key (`parseInt`), so the
  caret jumped and a key typed before a 0 gave 10. Every change still goes
  straight to setCount / setAllot / setAdvance (unchanged), so Total Card
  follows at once; on leaving, the box shows the stored value.
- Focusing selects the figure, so typing replaces the 0. Enter moves DOWN
  the same column (`data-num-col`). ↑ / ↓ and the spinner are the browser's
  own, within the existing min and step. Phones get a number pad and Next.

## Card Details keyed from a shop's POS screen

`node tools/set-card-details.mjs --crs=N --month=M --year=Y --rice= --lof_rice=
--sugar= --lof_sugar= --aay= --lof_aay= --oap= --police= --n_card=` (dry run),
then `--write`: exactly what **Save Card Details** does — `meCardStore[key]`
plus the month's saved mark in `meCardConfirmed` — for figures the office
reads off a shop's POS ("அட்டை விவரங்கள்"). All nine cards must be given (a
card the POS does not list is 0, said out loud), so TOTAL CARD is the sum and
nothing ever writes a total. Refuses a month that already has counts unless
`--replace`; touches no other key; backs both rows up to `backups/`; writes
under version; a re-run with the same figures writes nothing.
- POS → field: அரிசி அட்டை → `rice`, LOF அரிசி அட்டை → `lof_rice`,
  சர்க்கரை அட்டை → `sugar`, AAY அட்டை → `aay`, காவலர் அட்டை → `police`,
  பண்டகமில்லா அட்டை (no-commodity card) → `n_card`.
- **CRS 30, September 2026** (office, 2026-09-29): 728 / 4 / 13 / 0 / 27 / 0 /
  0 / 4 / 1 → TOTAL 777 (backup `backups/card-details-crs30-9-2026-…`). Read
  back through the server statement engine: CRS Page 1's PDF prints each card
  and TOTAL CARD DETAILS 777; Monthly Entry shows them "✓ saved".
- **CRS 20, September 2026** (office, 2026-09-30, POS photos): RICE 1048 /
  LOF RICE 254 / SUGAR 19 / LOF SUGAR 7 / AAY 38 / LOF AAY 5 / OAP 0 /
  POLICE 1 / "N" CARD (பண்டகமில்லா அட்டை) 1 → TOTAL 1373 (backup
  `backups/card-details-crs20-9-2026-…`).
- **CRS 26, September 2026** (office, 2026-09-30, POS photos): RICE 1195 /
  LOF RICE 12 / SUGAR 20 / LOF SUGAR 1 / AAY 14 / LOF AAY 0 / OAP 1 / POLICE 0
  / "N" CARD (பண்டகமில்லா அட்டை) 4 → TOTAL 1247, as the POS says (backup
  `backups/card-details-crs26-9-2026-…`). Page 1 preview and PDF read back.
- **CRS 27, September 2026** (office, 2026-09-30, POS photos): RICE 1123 /
  LOF RICE 19 / SUGAR 177 / LOF SUGAR 9 / AAY 12 / LOF AAY 0 / OAP 0 /
  POLICE 4 / "N" CARD (பண்டகமில்லா அட்டை) 25 → TOTAL 1369, as the POS's
  மொத்த அட்டைகள் says (LOF AAY and OAP are not on the POS: 0). Page 1
  preview and PDF read back; the screen holds them after reload, shop and
  month changes (backup `backups/card-details-crs27-9-2026-…`).
- **CRS 10, September 2026** (office, 2026-09-30, POS photos; the month
  clear of the same evening had removed any earlier record): RICE 805 / LOF
  RICE 6 / SUGAR 17 / LOF SUGAR 0 / AAY 57 / LOF AAY 0 / OAP 1 / POLICE 10 /
  "N" CARD 2 → TOTAL 898, as the POS says. Page 1 read back (backup
  `backups/card-details-crs10-9-2026-…`).
- **CRS 14, September 2026** (office, 2026-09-30, POS photos): RICE 1190 /
  LOF RICE 29 / SUGAR 165 / LOF SUGAR 4 / AAY 12 / LOF AAY 0 / OAP 0 /
  POLICE 0 / "N" CARD (பண்டகமில்லா அட்டை) 34 → TOTAL 1434, as the POS says
  (Police, LOF AAY and OAP are not on it: 0). Page 1 preview and PDF read
  back (backup `backups/card-details-crs14-9-2026-…`).
- **CRS 1, September 2026** (office, 2026-09-30, from a Page 1 sheet headed
  "MONTH : AUG'2026" — saved under September on the office's answer): RICE
  544 / LOF RICE 4 / SUGAR 54 / LOF SUGAR 1 / AAY 19 / LOF AAY 0 / OAP 0 /
  POLICE 1 / "N" CARD 12 → TOTAL 635, as the sheet says (backup
  `backups/card-details-crs1-9-2026-…`).

## A day sheet keyed from a paper statement

`node tools/save-day-sheet.mjs --crs=N --date=YYYY-MM-DD --sales=ID:qty,…
[--remit=<amount>] [--remit-date=…]` (dry run), then `--write`: Daily
Entry's own save, run with the app's own functions as an administrator on
the office's instruction. Only SALES and the deposit come from the paper;
Opening (the chain's carry), Receipt (the register), adjustments, Total,
Closing and Amount (master rate) are worked out exactly as `derive` does.
Then, as the save does: projection / monthly register row dropped, month
republished, chain rebuilt from the date. The server's stock guard and CRS
29 rice guard are run on the result before anything is sent; only that
shop's keys may change; a date that already has a sheet is refused (it adds
a day, never replaces one); stores backed up and written under version; the
activity log gets `diffStateWrite`'s rows and the started-record is
reconciled, as after any landed save.
- **CRS 19, 29-09-2026** (office, 2026-09-29, from the shop's paper
  statement): BRA 176, PHH BRA 50, AAY 35, SUGAR 18.5, AAY SUGAR 1.5,
  T.DHALL 13, P.OIL 13; one deposit ₹1,200.00 dated 29-09 (the paper's
  "1200/2" is ₹1,200, not ₹600 — the office's reading). Sales amount
  ₹1,197.75. Republishing the month with the fixed roll-up also corrected
  CRS 19 September's stored PHH BRA and AAY (see "A month opens where its
  FIRST day sheet opens"). Backup `backups/day-sheet-19_2026-09-29-…`.

**A whole month from a POS stock summary, on its last day** (same tool,
office 2026-09-29). A shop keyed by DAY (its Initial Opening is a day sheet)
cannot take the month on Monthly Entry, so the month goes onto ONE day
sheet: `--receipt=ID:qty,… --receipt-no=…` (one Receipt Register receipt
dated the sheet's date — the register stays the only source of receipts),
`--shortage=ID:qty,…` (that date's inspection; Section A only),
`--gunny-receipt` (RETIRED 2026-09-30 and refused — the Gunny Receipt is
Monthly Sales' bag counts, never typed; the tool now refreshes the stored
Gunny copies from the sales as Daily Entry's save does), `--correct-open=DATE:ID:v`
(an administrator's Opening correction on an earlier sheet; the chain is
rebuilt from it) and `--expect=ID:closing,…` (nothing is written unless
every Closing equals the paper's).
- **CRS 5, September 2026** (POS "பொருட்கள் இருப்பு நிலவரச் சுருக்கம்"
  01-09 → 29-09): one sheet on 29-09-2026 — Receipt `POS/5/09/2026`
  (14 commodities), Sales, shortage SUGAR 9 and PALM 4 — all 18 closings
  equal the POS (BRA 2173, SUGAR 680.624, PALM 220…). Gunny 50 KG SS
  89 + 236 = 325 and POLY 0 + 23 = 23 from the POS sack column (C.BOX kept
  at the system's 61 from Palm Oil sales; the POS shows NA) — **superseded
  2026-09-30**: the office made Monthly Sales the only source, so these two
  typed Receipts are no longer read and the month shows 227 / 28. Police BRA's
  Opening on 01-09 corrected 12 → 0 (the POS's; office decision). DSS pages:
  01-09 and 29-09 only. Monthly Remittance untouched (the 29th's ₹848 stays
  there, so the 29-09 DSS C A/C line reads 0.00). Backup
  `backups/day-sheet-5_2026-09-29-…`.
- **CRS 26, September 2026** (office, 2026-09-30; POS "பொருட்கள் இருப்பு
  நிலவரச் சுருக்கம்" 01-09 → 30-09): Receipt and Sales only, on one sheet
  dated 30-09 — Receipt `POS/26/09/2026` (11 commodities) and the month's
  sales; Opening carried from the 01-09 Initial Opening, which already equals
  the POS. All 14 closings equal the POS (BRA 333, RRA 294, PHH BRA 773,
  PHH FRK 1443.126, AAY 3, AAY FRK 0.010, NPHH FRK 2384.014, NPHH RRA 0.026,
  OAP 0, T.DHALL 189.010, P.OIL 190, SUGAR 422.502, AAY SUGAR 1.500, WHEAT
  508.990). Sugar / AAY Sugar / Wheat were on the POS but not in the typed
  list — included on the office's answer. The police "P" rows, PHH பச்சை
  அரிசி and the Pongal lines are 0 or have no field. No remittance added
  (September EXCESS reads −88810.25 until deposits are keyed). Backup
  `backups/day-sheet-26_2026-09-30-…`.

**A shop's Initial Opening, from an office sheet** (same tool, office
2026-09-30): `--open=ID:qty,…` types the Openings on the shop's CHAIN START
(refused if any earlier day sheet exists), saved fixed (`openFixed`) as Daily
Entry saves an Initial Opening, every other commodity at 0; `--gunny-open=
ss50:n,poly:n,cbox:n` sets the month's Gunny Opening as an administrator
types it (`openingAuto: false`). With no `--sales` the sheet sells nothing.
`--open-bags=ID:n,…` stores the Opening BAG counts as Monthly Sales keys
them on a from-Daily row (`meManualStore[key].dailyBags`, Monthly Entry's
own save): only a count that differs from kgs ÷ pack size is kept, so a
count equal to it follows the kgs as before. The statements read the same
record (`45-bag-counts.js`).
- **CRS 23, from 01-09-2026** (office, 2026-10-01; CRS 23 held no stock data
  and was not started): BRA 2316.998, PHH BRA 417, PHH FRK 1000.012, NPHH
  FRK 1000.994, AAY FRK 50, RRA 1052.006, NPHH RRA 0.004, SUGAR 695.996, AAY
  SUGAR 3, WHEAT 542.996, T.DHALL 401.012, P.OIL 401, OOTY 665, SALT CIS 125;
  police BRA 2; Gunny 50 KG SS 1087, POLY 0, C.BOX 0. Opening bags as the
  sheet gives them: 47 / 8 / 20 / 20 / 1 / 21 / 0 / 14 / 0 / 11 / 8 / 40 /
  13 / 5. Only BRA 47, SUGAR 14 and WHEAT 11 differ from kgs ÷ 50 (46 / 13
  / 10), so those three are stored as typed. Started-record 01-09-2026.
  Read back: the day sheet, Monthly Sales (kgs and bags, after leaving and
  returning), Gunny, and the CRS Page 2 / B6 / Gunny / CRS Police PDFs. Only
  CRS 23's keys changed. Backup `backups/day-sheet-23_2026-09-01-…`.
  **Carried into October since the same day** (see "Bag counts carry"):
  October opens at September's Closing bags, BRA 47. It was worked out from
  the kgs again (46), which was then the existing rule for typed bag counts.
- **CRS 27, from 01-09-2026** (office, 2026-09-30; CRS 27 held no stock data
  and was not started): BRA 3908, PHH BRA 850, PHH FRK 1500.062, NPHH FRK
  5000.062, AAY 105, AAY FRK 154.010, RRA 1000, NPHH RRA 0.030, SUGAR
  1348.002, AAY SUGAR 9, WHEAT 1525, T.DHALL 677.020, P.OIL 679, OOTY 304;
  police BRA 26, SUGAR 2, WHEAT 2, T.DHALL 4, P.OIL 1; Gunny 50 KG SS 1496
  (POLY / C.BOX were blank on the sheet and are left blank). Started-record
  01-09-2026. Read back on the day sheet, the published month, Gunny, and
  CRS Page 2 / CRS Police PDFs. Backup `backups/day-sheet-27_2026-09-01-…`.
- **CRS 10, from 01-09-2026, re-entered** (office, 2026-09-30): an
  administrator had cleared CRS 10's whole September that evening (request
  #16 — every day sheet, the 01-09 Initial Opening included; receipt
  R/2026/046 of 25-09 stays), leaving it not started. Re-keyed BY DAY, as
  before (office's answer): `--open` on 01-09, no sales — BRA 4792, PHH BRA
  2056.020, PHH FRK 1195.982, AAY 1326, OAP 3 (the sheet's "OAP FRK"), APS 10
  ("ANP FRK"), SUGAR 779, AAY SUGAR 49.5, WHEAT 1825.030, T.DHALL 506, P.OIL
  505, OOTY 340; police BRA 36.5, SUGAR 2, WHEAT 2, T.DHALL 4, P.OIL 1; Gunny
  50 KG SS 1751, POLY 0, C.BOX 0. Started-record 01-09-2026. Backup
  `backups/day-sheet-10_2026-09-01-…`.
- **CRS 17, September 2026 movement** (office, 2026-10-01, POS summary 01-09 →
  30-09): RECEIPT AND SALES ONLY (office's instruction) on one sheet dated
  30-09 — Receipt `POS/17/09/2026` (15 commodities) and the month's Sales.
  The POS's Openings, its BRA −23 adjustment and its Closings were NOT
  entered: CRS 17 keeps its own 01-09 Initial Opening, so Closings differ
  from the POS by exactly the Opening differences (BRA 2592.698 vs the
  POS's 569.698 = 2000 + the 23 not entered; PHH BRA +2500, NPHH FRK
  +2126, SUGAR +600, WHEAT +400, T.DHALL +400, AAY +200, AAY SUGAR +8;
  police BRA +3.454 = the POS's separate P FRK BR line). RRA, PHH FRK, AAY
  FRK, P.OIL and the other police lines equal the POS. No remittance.
  Backup `backups/day-sheet-17_2026-09-30-…`.
- **CRS 10, September 2026 movement** (office, 2026-09-30, POS summary 01-09
  → 30-09): one sheet dated 30-09 with the month's Sales; RRA 600 (on no
  receipt) added as `POS/10/09/2026` dated 30-09; the register's
  R/2026/046 police lines corrected 18 / 18 / 36 → 16 / 16 / 32 (Sugar,
  Wheat, T.DHALL P — `correct-receipt.mjs --set`, office's answer: the POS);
  PHH FRK's −20 as a SHORTAGE of 20 on 30-09; the POS's OAP FRK ("BR OAP",
  2 / 2) added into OAP (sales 5) and P FRK BR (143 / 112.5) into Police BRA
  (sales 142.5, closing 37 = the POS's 6.5 + 30.5). All 20 closings equal the
  POS (BRA 0, RRA 50, NPHH FRK 1438, PHH BRA 959.02, PHH FRK 0.982, AAY FRK
  267, SUGAR 214.91, WHEAT 1486.03, T.DHALL 71, P.OIL 71, …). No remittance.
  DSS pages: 01-09, the receipt-only 25-09, 30-09. Backup
  `backups/day-sheet-10_2026-09-30-…`.
- **CRS 27, September 2026 movement** (office, 2026-09-30, POS summary 01-09
  → 30-09): one sheet dated 30-09 — Receipt `POS/27/09/2026` (14
  commodities), the month's Sales, and NPHH FRK's −19 in the POS's
  இருப்பு சரிசெய்தல் column as a SHORTAGE of 19 on 30-09 (the app stores a
  shortage as a positive amount taken off, shown red as −19; a literal −19
  would have added 19). All 19 closings equal the POS (NPHH FRK 2633.062,
  PHH FRK 501.062, AAY FRK 74.010, SUGAR 705.502, WHEAT 1483, T.DHALL
  216.020, P.OIL 217, …). Office's answers: R.R.A takes the screenshot's
  500 / 1500 (the typed list said 0 / 0); the POS's "P FRK BR" (police FRK
  rice, 54 / 36 / 18 — the app has no such line) is ADDED INTO Police B.R.A,
  which therefore reads 26 + 54 − 36 = 44 where the POS shows B.R.A 26 and
  P FRK BR 18 apart. Backup `backups/day-sheet-27_2026-09-30-…`.
- **CRS 19, October 2026, 01-10 → 27-10** (office, 2026-10-27, from
  `CRS19_October_2026_DSS.xlsx`, a table read off the shop's handwritten
  sheets): 20 day sheets (01, 03–08, 10–15, 17, 18, 21, 23, 24, 26, 27; the
  other dates are holidays), Sales only, no remittance (none in the file).
  - **Receipts** first, with `add-receipts.mjs`, Regular, numbered by date
    (the file gives no challan numbers): `POS/19/10/2026-05` Palm Oil 350;
    `POS/19/10/2026-13` BRA 1597, PHH BRA 1414, AAY 485, RRA 1000, Wheat
    1200, Sugar 398, AAY Sugar 26.5, Toor Dal 305, Palm Oil 356. Receipt
    cells marked "Not legible" were left out, never entered as 0.
  - **Office's answers** where the file was unsure: 01-10 Sugar 103 (the
    file's own ₹3,565 for that day fits 59; the office chose 103, so the day
    is ₹4,665) and Wheat 34; 11-10 BRA 578 (illegible in the file; BRA
    closes at exactly 0 that day); 05-10 PHH FRK 9 left out (CRS 19 held no
    PHH FRK).
  - Every sheet was written with `--expect` for all 14 commodities, worked
    out independently from 30-09's closings; all matched, none below 0.
    Month: amount ₹66,509.25; BRA 3589 + 1597 − 3859 = 1327, NPHH FRK 2500 −
    1887 = 613, PHH BRA 3776 + 1414 − 4028 = 1162, Sugar 878.5 + 398 −
    1065.5 = 211 … A read of live before and after: only CRS 19's October
    keys (and the receipt counter) changed. Backups
    `backups/receipts-crs19-2026-10-27T17-07-16-637Z.json` and
    `backups/day-sheet-19_2026-10-…`.
- **CRS 14, October 2026, 01-10 → 31-10** (office, 2026-10-31, POS stock
  summary): RECEIPT AND SALES only; Opening, Allotment and Gunny untouched.
  - **Register first.** The 12-10 delivery was saved twice: R/2026/150 and
    S.184608038, same quantities. R/2026/150 was removed
    (`correct-receipt.mjs --delete`, office's answer). On S.184608038,
    PHH FRK 2083 → PHH BRA and AAY FRK 170 → AAY, as the POS has them
    (`--move`). October's receipts now equal the POS: BRA 3606, RRA 1000,
    PHH BRA 2083, NPHH FRK 3563, AAY 170, Sugar 953, AAY Sugar 4.5, Wheat
    1677, Toor 484, Palm 584 + 550 (R/2026/151, 06-10) = 1134.
  - **Sales**: 03–11 October already had seven day sheets. What the POS
    sold beyond them went on ONE sheet dated 31-10 (office's choice),
    `--expect` on all 13 POS closings, no remittance. The month: BRA
    2000.33 + 3606 − 5606 = 0.33, NPHH FRK 5953 + 3563 − 6872 = 2644, PHH BRA
    0 + 2083 − 1638 = 445, PHH FRK 2587 − 2587 = 0, RRA 1000 − 800 = 200,
    Sugar 552.68, Wheat 2300, Toor 142.914, Palm 149, AAY Sugar 0.5, AAY /
    AAY FRK 0, NPHH RRA 0.01. Every closing equals the POS.
  - Live before and after: only CRS 14's October keys changed. Gunny moved
    only in its derived Receipt / Total / Closing (the bags of the new
    sales). OOTY (100, not on the POS) is as it was. Backups
    `backups/correct-receipt-crs14-R_2026_150-…`,
    `correct-receipt-crs14-S_184608038-…`, `day-sheet-14_2026-10-31-…`.
  - **Advance for November, added the same evening** (POS பொருட்கள் வருகை
    வரலாறு, TN59Q7470, month 11/2026), three ADVANCE receipts:
    - S184608588, 24-10: RRA 1000 (பச்சை அரிசி), BRA 4500, AAY SUGAR 8,
      TOOR 600, SUGAR 1000, WHEAT 200;
    - S184608589, 24-10: AAY 250 ("புழுங்கல் அரிசி ஏழையம்"), PHH BRA 2000;
    - S184608748, 27-10: PALM 650 (ச.எண்ணெய், litres).
    - The partly hidden row on S184608588 is its Toor Dal 600 (the
      screens scroll), so it was not entered twice.
    - Dated as the challans say, so, as Advance receipts always are, they
      count as October stock received. October's Closings rose by exactly
      those quantities (BRA 4500.33, PHH BRA 2445, AAY 250, Sugar
      1552.68, …) and no longer equal the POS summary, which leaves them
      out. November opens with them.
    - AAY 170 + 250 = 420 and PHH BRA 2083 + 2000 = 4083 equal October's
      allotment, which bears the mapping out.
    - Vehicle numbers are not stored: the register has no field for them.
    - Backup `backups/receipts-crs14-2026-10-31T16-42-…`.

## Receipts keyed from a shop's POS challans

`node tools/add-receipts.mjs --data=<file.json>` (dry run), then `--write`:
the Receipt page's Save for one shop — Receipt Register rows
(`{ crsId, receipts: [{ date, receiptNo, type: regular|advance, items }] }`),
then what `republishMonth` does: the day sheet takes the receipt, the month
republishes, the chain rebuilds from the date, Gunny follows. Refuses a
commodity not on the shop's Receipt list, a quantity ≤ 0, a receipt number
the register already holds, any other shop's keys, or the stock guard;
backs up to `backups/`, writes under version, logs activity. It adds; it
never replaces.
- **CRS 26, advance for October 2026** (office, 2026-09-30, POS "பொருட்கள்
  வருகை வரலாறு", received 28-09-2026, vehicle TN38H3303): three ADVANCE
  receipts dated 28-09 — S184607324 BRA 2000, T.DHALL 550, SUGAR 500, WHEAT
  400, AAY SUGAR 12; S184607325 NPHH FRK 2000; S184607326 AAY FRK 250, PHH
  FRK 2000. S184607324's BRA 2000 appears in two overlapping screenshots of
  that one challan and is entered once (office's answer). Dated 28-09 on the
  office's choice, so — as Advance receipts always are — September counts
  them as stock received: CRS 26 September's Receipts and Closings rose by
  exactly those quantities (e.g. NPHH FRK 2384.014 → 4384.014, BRA 333 →
  2333) and no longer equal the POS stock summary, which leaves them out.
  CRS 26 is not a COLL shop, so there is no ADVANCE FOR OCT'2026 table.
  Backup `backups/receipts-crs26-…`.
- **CRS 27, advance for October 2026** (office, 2026-09-30, same POS screen,
  received 28-09-2026, TN38H3303): two ADVANCE receipts dated 28-09 —
  S184607327 SUGAR 500, NPHH FRK 5000, WHEAT 100, AAY SUGAR 9, T.DHALL 550;
  S184607328 AAY FRK 150, PHH FRK 1500. Wheat 100 was in two overlapping
  screenshots of S184607327 and is entered once (office's answer). Dated
  28-09 as for CRS 26, so September's Receipts / Closings rose by those
  quantities (NPHH FRK 2633.062 → 7633.062, PHH FRK 501.062 → 2001.062, …).
  CRS 27 is not a COLL shop. Backup `backups/receipts-crs27-…`.
- **CRS 14, advance for October 2026** (office, 2026-09-30, same POS screen,
  received 28-09-2026, TN60A6777): three ADVANCE receipts dated 28-09 —
  S184607300 BRA 2000, WHEAT 100, SUGAR 1000, T.DHALL 650, AAY SUGAR 9;
  S184607301 NPHH FRK 3000; S184607302 AAY FRK 250, PHH FRK 2000. Wheat 100
  was in two overlapping screenshots of S184607300 and is entered once
  (office's answer). CRS 14 is keyed by month and already closed: the
  receipt path updated its manual rows and the 30-09 projection as well, so
  September's Receipts / Closings rose by exactly those quantities (BRA
  0.330 → 2000.330, NPHH FRK 2953 → 5953, PHH FRK 587 → 2587, …) and no
  longer equal the POS summary. Not a COLL shop. Backup
  `backups/receipts-crs14-…`.
- **CRS 10, advance for October 2026** (office, 2026-09-30, POS challans
  dated 25-09-2026, TN46E1127): S180602898 NPHH FRK 2500, P.OIL 300, AAY
  SUGAR 30, SUGAR 500, WHEAT 100; S180602899 AAY FRK 950, PHH FRK 2000;
  S180602924 T.DHALL 400 — dated 25-09 as the challans say. AAY SUGAR 30 was
  in two overlapping screenshots of S180602898 and is entered once. The
  30-09 sheet re-carried them, so September's Closings rose by exactly those
  quantities (NPHH FRK 1438 → 3938, PHH FRK 0.982 → 2000.982, …) and no
  longer equal the POS summary. CRS 10 IS a COLL shop: COLL lists all
  eight under ADVANCE FOR THE MONTH OF OCT'2026 and keeps them out of its
  closing balance. Backup `backups/receipts-crs10-…`.

### An administrator may change a saved receipt's DATE

Office, 2026-10-01 (`src/lib/engine/receiptDate.ts`, `npm run
verify:receipt-date`). Example: CRS 23's R/2026/082 was saved under
23-09-2026. Receipt Register → **📅 Edit Date** (administrators only)
opens the date box in the row's Date cell, with Save and Cancel.
- **In place**: same id, Receipt No., type and quantities; only `date`
  changes (`moveReceiptDate`). No delete-and-add, no duplicate, nothing
  to approve.
- **Both dates are republished**, exactly as a save and a delete do on
  their own date: `republishMonth` for the OLD date, then the NEW, both from
  the register before the move. That runs `resyncReceiptMonth` (the day
  sheets, a hand-keyed month's copy, the projection), rebuilds the chain
  from each date, then Gunny. The DSS, COLL and the statements read the
  register by date, so they follow on their own.
- **Validation**: a real date, not after today (the date box keeps a later
  one out too), not the same date. Monthly Entry's own month row
  (`source: 'monthly-entry'`) has no button; it is changed on Monthly
  Entry. The tick only after `saveConfirmed()`; a refusal shows the
  server's reason. The register's month filter follows the receipt.
- **Shop staff**: no button, and `/api/state` refuses their write when a
  saved receipt's date differs (`receiptDateMoves`, 403, an activity row
  "Refused: …").
- **Activity Log**: "Receipt Date Changed — R/2026/082: 23-09-2026 →
  30-09-2026". The row carries the CRS, Receipt no and Receipt date (old →
  new) as changes, plus who and when. Its entry date is the new date.
- **A receipt the month's sales relied on can leave a Closing below 0.**
  Moving it out of the month does not stop for that, for an administrator
  or for a delete. Localhost, live copy: CRS 23 R/2026/082 30-09 → 01-10
  took September's BRA Closing 2104 → −1390, because the 30-09 sheet sold
  5706.998 against both receipts. October opens at −1390 and its Receipt
  3494 brings it back to 2104.
- Localhost, live copy, every write judged by the route's own guards (the
  date rule included):
  - CRS 23's Bill Clerk sees no Edit Date, and a forged move is refused.
  - Administrator, R/2026/082 23-09 → 30-09: still one row.
    - 23-09 no longer counts it; 30-09's sheet Receipt is 5494 (with
      R/2026/083).
    - September's Receipt and Closing are unchanged.
    - DSS September 3 → 2 pages; the log row is written.
    - Daily Entry for both dates shows it.
  - It persisted after leaving the page and a refresh.
  - 30-09 → 01-10: September BRA Receipt 5494 → 2000; October 3494,
    opening at September's Closing.
    - DSS October +1 page.
    - Monthly and Daily Entry agree.
    - The Receipt statement Preview and PDF list it under October, not
      September.
  - A date after today: nothing written. **No live receipt was moved.**

### An administrator may edit a saved receipt in full

Office, 2026-11-29 (`src/lib/engine/receiptEdit.ts`,
`receipt/ReceiptEditor.tsx`, `npm run verify:receipt-edit`). Receipt
Register → **✏️ Edit** (administrators only, beside 📅 Edit Date and
Delete) opens a form: CRS shop, date (not after today), Regular /
Advance, Receipt No., and every commodity line (add, remove, more, less;
the Gunny / Poly switch where the Receipt page has one).
- **In place**: the same id, one row; what it held is kept on the row
  (`history`: who, when, the old figures). The activity log records old →
  new for every field, the CRS included.
- **Validated** (`receiptEditProblems`): a real date not after today; a
  Receipt No. used once per shop (case and spaces ignored, the target
  shop's own receipts); quantities above 0; commodities on the target
  shop's Receipt list; at least one line (the whole receipt goes by
  Delete); something actually changed. Monthly Entry's own month row
  (`source: 'monthly-entry'`) has no Edit.
- **Everything follows**, exactly as for a save, a delete or an Edit Date:
  `republishMonth` for the OLD shop and date and for the NEW ones, from
  the register before the edit (day sheets, a hand-keyed month's copy, the
  projection, the chain from each date, Gunny). Daily / Monthly Entry,
  Closing Stock, the DSS, COLL (Regular ↔ Advance) and the statements
  read the register. The tick appears only after `saveConfirmed()`; a
  refusal takes the stored receipt back on screen.
- **Shop staff**: no Edit, and the ✕ that removes a line is gone too.
  `/api/state` refuses their write when a SAVED receipt's shop, date,
  Receipt No., type or lines differ (`savedReceiptEdits`; 403 and an
  activity row). Adding a receipt is unchanged; Monthly Entry's row and a
  removed receipt (the clear guard's) are not judged by it.
- `verify:receipt-edit`: the rule, in place with history, quantity up /
  down, a line added / removed, the date across months, the shop moved,
  a number change moving no stock, Regular ↔ Advance (stock unchanged, COLL
  out / back), the Receipt statement, the server guard field by field, the
  stock guard passing the edit, the activity log and the wiring.
- **Not checked in a browser** (it needs a sign-in): the form itself.

**Correcting a saved receipt line** — `node tools/correct-receipt.mjs --crs=N
--receipt-no=NO --move=FROM:TO,…` (dry run), then `--write`: moves a line's
quantity to the commodity it belongs to on ONE receipt (date, number, type
and every other line kept), then republishes as the Receipt page's save
does. Refuses a FROM the receipt lacks, a TO it already carries or that is
not on the shop's list, another shop's keys, or the stock guard.
`--delete` removes the whole receipt instead, as the Receipt page's delete
does, with the same republish. It is for a delivery saved twice under two
numbers.

## A month keyed BY MONTH, closed from a POS stock summary

`node tools/close-month.mjs --crs=N --month=M --year=Y --sales=ID:qty,…
[--shortage=ID:qty,…] [--expect=ID:closing,…]` (dry run), then `--write`:
Monthly Entry's month-close as an administrator, for a month with NO real
day sheets (refused otherwise — use save-day-sheet.mjs). Only Sales and the
month's Inspection shortages come from the paper; Opening is what the month
holds (never typed by the tool), Receipt the register's (refused if a Receipt
is not a register total — add it with add-receipts.mjs first), Total /
Closing / Amount worked out as rowFor does. Then what the save does:
meManualStore rows, the shortages as Monthly Inspection's record on the last
calendar day, ONE projected sheet on that day (`__projection`; one DSS page),
republish, rechain from the 1st, Gunny refresh. Backed up, under version,
activity logged, started-record reconciled; a re-run writes nothing
(timestamps are not figures).
- **CRS 14, September 2026** (office, 2026-09-30, POS summary 01-09 → 30-09):
  Receipt and Sales only. The register's S184606559 (10-09) held PHH BRA 2429
  and AAY 255 where the POS has them under PHH FRK and AAY FRK — moved
  (correct-receipt); Wheat 1217 was on no receipt — added as
  `POS/14/09/2026` dated 30-09. Sales: BRA 10892, NPHH FRK 2182, PHH BRA 2000,
  PHH FRK 2038, AAY 200, AAY FRK 255, T.DHALL 1129, P.OIL 1129, SUGAR 1941,
  AAY SUGAR 15.5, WHEAT 1627; shortages BRA 25, SUGAR 7 (the POS's red
  −25 / −7). The office's typed list had Sugar at 532 / 1129 (the Palm Oil
  row) and Wheat sales 1627.060 — the screenshots' figures were used on the
  office's answer (Sugar 1439 / 1941, Palm Oil 532 / 1129, Wheat 1627, which
  the POS's own OB + Receipt − Sales = CB confirms). **No Opening was
  entered (office's choice)**: CRS 14 had never been started, so every
  Closing is the POS's CB less its OB — BRA −7917, PHH BRA −2000, WHEAT
  −410, SUGAR −509, … — until the Opening is keyed (POS OB: BRA 7917.330,
  PHH BRA 2000, PHH FRK 196, AAY 200, T.DHALL 737.914, P.OIL 741, SUGAR
  1084.180, WHEAT 2400). CRS 14 is now "started" (30-09-2026), so that
  Opening is an administrator's correction on Monthly Entry. Backups
  `backups/correct-receipt-crs14-…`, `receipts-crs14-…`, `close-month-crs14-…`.
- **CRS 14's Opening, the same day** (office's sheet): `close-month.mjs
  --open=… --gunny-open=…` — what typing into Monthly Entry's Opening box
  does, Sales / shortages kept as stored. BRA 7917.330, PHH BRA 2000, PHH FRK
  196, NPHH FRK 0, AAY 200, NPHH FRK RRA 0.010, SUGAR 1084.180, AAY SUGAR 9,
  WHEAT 2400, T.DHALL 737.914, P.OIL 741, OOTY 250 (not on the POS pages
  sent; the sheet's figure); Gunny 50 KG SS 492, POLY 0, C.BOX 0. Every
  Closing now equals the POS (BRA 0.330, PHH FRK 587, NPHH FRK 2953, SUGAR
  575.180, WHEAT 1990, T.DHALL 142.914, P.OIL 144, the rest 0; OOTY 250).

## Allotment keyed from the FPS Allocation Report

`node tools/set-allotment.mjs --month=M --year=Y --data=<file.json>` (dry
run), then `--write`: what **Save Allotment** does, for several shops at
once — each named shop's `meAllotStore[key]` REPLACED by exactly the figures
given (0 included), plus its saved mark in `meAllotConfirmed`. The file is
`{ "<crs>": { "fps": "<FPS code>", "<commodityId>": qty, … } }`; the tool
refuses an FPS code that is not the shop's in `__crsMaster`, a commodity
Allotment does not list, any change to a key not named, and a key already
holding different figures unless `--replace`. Backs both rows up (with the
input) to `backups/`, writes under version; a re-run writes nothing.
- **Report column → field** (settled 2026-09-29 from the office's own CRS 7
  entry of the same report, and confirmed): Rice → `BRA`, AAY Rice → `AAY`,
  Sugar → `SUGAR`, Wheat → `WHEAT`, Toor Dal → `TOOR`, Palm Oil → `PALM`,
  OAP Rice → `OAP`, AAY Sugar → `AAY_SUGAR`, **PHH Rice → `PHH_BRA`**. The
  five **Police** columns have no Allotment field (Allotment lists Section A
  only; Page 1 prints no police allotment) and are left out — the office's
  decision, not an omission.
- **September 2026** (office, 2026-09-29, the East zone TSO report dated
  01-09-2026): CRS 5, 7, 8, 9, 10, 11, 12, 30 written; CRS 7's own rounded
  entry replaced by the report's exact figures; CRS 6, 19 and every other
  shop untouched. Every shop's Page 1 PDF read back line for line against
  the report. Backup `backups/allotment-9-2026-…`.
- **CRS 20, September 2026** (office, 2026-09-30, the POS's இருப்புப் பொருள்
  ஒதுக்கீடு screens; FPS code taken from `__crsMaster`, 22DA001PN — the
  photos do not show it): BRA 10130.886, AAY 1085, PHH_BRA 7047, WHEAT
  **1517.974**, SUGAR 1565.918, AAY_SUGAR 44.57, TOOR 1061.997, PALM 1062,
  OAP 0, APS 0 (the POS's "ANP Rice"). The POS lists Wheat twice; the
  office named the 6th row (1517.974) and the 2nd (1610.565) is ignored,
  never added. Police lines left out as before. Page 1 PDF read back.
- **CRS 26, September 2026** (office, 2026-09-30, the POS's இருப்புப் பொருள்
  ஒதுக்கீடு rows 6–17; FPS code 22DA007PN from `__crsMaster`): BRA 7946.875,
  AAY 454, PHH_BRA 7389, WHEAT 1490.122, SUGAR 1358.998, AAY_SUGAR 21.5,
  TOOR 917.98, PALM 918. Rows 11–15 were in two overlapping screenshots and
  are entered once; the four police rows are 0 and have no field; rows 1–5
  were not in the images and nothing was stored for them. Page 1 PDF read
  back; the screen holds them after reload, shop and month changes.
- **CRS 10, September 2026, re-entered** (office, 2026-09-30, the POS's
  rows 6–17; FPS code 22EA003PN): the evening's month clear had removed the
  TSO-report entry above. BRA 6623.026, AAY 1619, PHH_BRA 4637, WHEAT
  892.876, SUGAR 1028.5, AAY_SUGAR 64.5, TOOR 703.792, PALM 704.7; police
  rows have no field. Page 1 and the screen read back.
- **CRS 14, September 2026** (office, 2026-09-30, the POS's இருப்புப் பொருள்
  ஒதுக்கீடு rows 6–17; FPS code 22CA002PN from `__crsMaster`): BRA 13135.048,
  AAY 455, PHH_BRA 4429, WHEAT 1241.457, SUGAR 1939.32, AAY_SUGAR 15.5, TOOR
  1134.964, PALM 1132.2. The four police rows are 0 and have no field; rows
  1–5 not in the images. Page 1 preview and PDF read back.
- **CRS 27, September 2026** (office, 2026-09-30, the same POS screen, rows
  6–17; FPS code 22DA004PN from `__crsMaster`): BRA 11207.988, AAY 310,
  PHH_BRA 2809, WHEAT 1253.262, SUGAR 1584.498, AAY_SUGAR 15.5, TOOR
  952.171, PALM 951. The four police rows are NOT zero here (Police Rice 54,
  Sugar 6, Toor Dal 12, Palm Oil 3) but still have no Allotment field, so
  they are not stored — and never added into the Section A lines. Rows 1–5
  not in the images, nothing stored. Page 1 PDF and screen read back.
- **CRS 1, September 2026** (office, 2026-09-30, the same AUG'2026-headed
  Page 1 sheet as its Card Details; FPS code 22BA003PN from `__crsMaster`):
  BRA 5286, AAY 665, SUGAR 783, AAY_SUGAR 24, WHEAT 692, TOOR 547, PALM 547,
  PHH_BRA 2981. The sheet's "5.PHH BRA&FRK : 2981" is one figure: stored as
  PHH_BRA only, PHH_FRK not stored (office's answer), so Page 1 prints
  "2981 & 0". Page 1 PDF and screen read back.

- **October 2026** (office, 2026-10-30, the East zone TSO report dated
  03-10-2026): written with `--fill`, which keeps every figure a shop has
  already saved and adds only the commodities with none.
  - Written: CRS 5, 6, 8, 9, 10, 11, 12 and 30, all new, every field from
    the report.
  - **CRS 7** had saved its own rounded figures (BRA 9817, P.OIL 882, T.DHALL
    884, WHEAT 1413, AAY SUGAR 24 …). They are kept as saved. Only OAP 0,
    which it had not keyed, was added.
  - **CRS 6** has no code on the CRS Master, so its row was matched by the
    report's FPS name, "TNCSC CRS 6" (the tool's `name` field). The code
    check stands for every other shop.
  - Police columns are left out, as before.
  - Page 1 read back for all nine shops, line by line.
  - Backup `backups/allotment-10-2026-…`. A re-run writes nothing.
  - COLL used to add ALLOTMENT into TOTAL, and so showed an un-keyed month's
    allotment as its CLOSING. It no longer does: see "COLL's TOTAL is
    Opening + Received from Godown".
- **CRS 14, October 2026** (office, 2026-10-31, the POS's இருப்புப் பொருள்
  ஒதுக்கீடு rows 3–16; FPS code 22CA002PN): BRA 13169.247, AAY 420, PHH_BRA
  4083, WHEAT 1777.05, SUGAR 1953.82, AAY_SUGAR 13.5, TOOR 1134.964, PALM
  1134, OAP 0, APS 0 ("ANP Rice"). This was a new record (none saved). The
  police rows are 0 and have no field.
  - Rows 1–2 were not in the photos, so nothing is stored for them. The
    office will send them.
  - Page 1's Preview and PDF were read back. Backup
    `backups/allotment-10-2026-2026-10-31T16-39-…`.

## Monthly Sales Close needs both sections SAVED

A month closes only once **Card Details** and **Allotment** have been saved for
that month — checked before the month-close confirmation, so the confirmation
never appears for a month that cannot close (`monthCloseBlock`,
`monthly-entry/lib.ts`).

- **Saved, not filled.** Card counts carry forward from last month as a draft
  (`cardDraft`), so a month nobody has touched can show 500 RICE CARD. The
  check reads each section's marker — `meCardConfirmed` / `meAllotConfirmed`,
  one flag per `crsId_month_year` — set by **Save Card Details** and **Save
  Allotment**, which are now two separate buttons with their own ticks.
  Editing a figure clears that month's flag again (`applySectionFlag`), so a
  change made after a save is saved again before it counts.
- **Administrators are warned, not stopped.** Months keyed before this rule
  carry no marker, and a correction to one of those must not be walled off.
  Shop staff are stopped, with the office's wording:
  *Card Details Not Saved* / *Allotment Not Saved* / *Monthly Details Not
  Saved*.
- **Nothing here writes another month.** Last month's card details and
  allotment are read for the draft and left alone; each month's figures and
  markers stand on their own key.
- `meAllotConfirmed` is a new crs_state store: it is in `ALLOWED_KEYS`, the
  clear lists and the activity log's store labels, beside `meCardConfirmed`.
- **Allotment is still not carried forward** — it is re-issued by the
  department every month, and prefilling last month's figures would put a
  government quantity on a month it was never issued for. Only its *save* is
  new. Card counts carry as they always have.
- Daily Entry's own **மாத விற்பனை நிறைவு** (the Sales Close mark) is NOT gated
  by this: it marks the last sales day from the daily screen, where card and
  allotment figures are not shown.

`npm run verify:month-close`.

## CRS Page 2's Remittance Amount is the deposits

Office, 2026-09-30 (`npm run verify:remit-total`). `buildCrsPage2` added up
the Monthly Remittance table's hand-keyed rows only and, when they came to
nothing, printed the sheet's own TOTAL as "Remittance Amount". A shop keyed
by day keeps its deposits on the day sheets, so CRS 8, September 2026,
printed 55061.30 (= Sales 54803.00 + C.Box 100.80 + P.Gunny 157.50) while its
Remittance sheet totals 55095.
- `stmtRemitTotal(d)` (`src/legacy/44-remit-total.js`) is the Remittance
  sheet's own TOTAL, worked out the way `buildRemittance` works it: per sales
  date the hand-keyed row, else the day sheet's deposits (`remitByDay`,
  every deposit on the date), plus the three extra rows. Page 2 prints
  exactly that; no remittance prints blank, never TOTAL. EXCESS keeps its
  formula (Remittance − TOTAL). `buildRemittance` is untouched.
- Live, September 2026: all 16 shops with deposits now print the Remittance
  sheet's TOTAL on Page 2 (each had printed less — TOTAL or the hand-keyed
  part only). Rendered from the golden dump, Page 2 is byte-identical for
  every shop (none there keeps deposits on day sheets).
- **Every statement that states the month's remittance reads it there**
  (office, same day, "one single source"): Cost Com (EXCESS / NET TOTAL) and
  Sale Tax (EXCESS / GRAND TOTAL) had the same hand-keyed-rows-only source;
  CRS 29's Page 2 read `remitDayTotal`, which leaves the extra rows out.
  Each sheet keeps its OWN EXCESS formula against its own totals, so
  EXCESS may differ between sheets (CRS 5 Sept: Page 2 and Cost Com −7.50,
  Sale Tax −457.50) — the remittance in all of them is the same figure.
  The Daily Sale sheet's remittance column already agreed.
- Live, September 2026: for all 16 shops with remittance, the Monthly
  Remittance screen's total = the Remittance sheet = Page 2 = Cost Com NET
  TOTAL = Sale Tax GRAND TOTAL = the Daily Sale remittance total (CRS 5:
  62372 everywhere; it had printed 62282 — the hand-keyed rows without the
  90 Poly & C.Box row, which happens to equal its Sales Amount).
- **One rule NOT changed:** for a date holding BOTH a Daily Entry deposit
  and a hand-keyed row, the Remittance sheet (and so `stmtRemitTotal`)
  takes the hand-keyed row — its comment calls that row the cereal /
  non-cereal split of the day's banking — while the Monthly Remittance
  screen shows the deposit. No such date exists live (2026-09-30); if one
  ever does, the office decides which rule is right.

## The month's reconciliation — Expected vs Remittance, one Excess

Office, 2026-09-30 (`npm run verify:reconcile`). `stmtReconcile(d)`
(`src/legacy/44-remit-total.js`) is the one calculation:

    Expected = POS sales + TEA / SALT + Police + C.Box / Poly
    Excess   = actual remittance (stmtRemitTotal) − Expected

- **POS sales**: every priced Page 2 commodity except tea / salt.
  **TEA / SALT**: OOTY, TAN, SALT CIS, SALT RFFS (keyed by hand, not on the
  POS). **Police**: Section B, as Page 2's POLICE row — included (office's
  decision). **C.Box / Poly**: Empty Card+Box / Empty Polythene Bag sold on
  the sales grid; when a shop keyed none there, the Monthly Remittance
  "Poly Gunny & C.Box" row (office's decision — CRS 5 keys it only there).
  Every figure is Page 2's own arithmetic.
- **Printed**: CRS Page 2's TOTAL is Expected and its EXCESS the Excess;
  Cost Com and Sale Tax print the SAME Excess (they had their own
  subtotals). Negative is printed as it is — never forced to 0; nothing
  banked prints −Expected. CRS 29 has its own sheets: `null`, unchanged.
- **The popup**: `ReconcileNotice` on the Statements page (under shop /
  month / year) and Monthly Remittance (above Save Remittance) asks
  `/api/statements/reconcile` — the engine's own calculation from the saved
  stores (signed in; a shop user only for their own shop). Negative → the
  "Reconciliation Mismatch" popup opens once per shop-month-figure with
  Statement Amount / Actual Remittance / Difference, the breakdown and the
  reasons, and a red line with "View details" stays; it refetches when a
  save of the remittance / day sheets / month lands, so a correction turns it
  green ("Reconciled … Excess ₹11.00") with no popup.
- **On Monthly Remittance the line is live** (office, 2026-12-31;
  `reconcileLive.ts`, `verify:reconcile` §8). It used to wait for a save and
  then for the server. It now works out the same sum in the browser from the
  remittance rows and the Monthly Sales grid as typed, on every key, and says
  "Not saved yet" while they are not stored. The popup and the Statements page
  still read the saved figures. It is a second copy of `stmtReconcile`: change
  both. Live, read only: 116 shop-months, September – December, identical.
- **Reasons are the shop-month's own** (`reconcileReasons`,
  `src/lib/statements/reconcile.ts`): the shortfall equal to one component
  (Police, C.Box/Poly, TEA/SALT or one tea/salt item) or two together; for a
  month keyed day by day, the days banked below their own sales; nothing
  banked; else a plain statement of the gap.
- Live, September 2026: 16 shops with remittance, all consistent (Page 2
  TOTAL = Expected, one Excess on the three sheets); only **CRS 5 is short,
  −97.50 — exactly its Police sales** (60032 + 2250 + 97.50 + 90 = 62469.50
  against 62372 banked).
- **Priced at the SAVED rate**: every amount is sales × the Commodity Master
  rate (`stmtRateOf` / `stmtPriced`; the engine gets `__commodityMaster` as
  `ctx.commodityMaster`, else its compiled rate; free stays the engine's), so
  a rate changed on the Commodities screen follows on its own. The other
  builders' own RATE / AMOUNT columns still use the compiled rates. Live
  2026-09-30: all 2,131 stored day-sheet amounts equal sales × saved rate.

### The Daily Sale sheet's money

`buildCrsDailySale` (office, 2026-09-30, CRS 5 September). It printed TOTAL
AMOUNT OF DAILY SALES 62379.50 = Section A 62282 **+ Police 97.50**, then added
"CRS POLICE + JAGGERY 97.50" again (TOTAL 62567.00), and put the day's
inspection shortage — SUGAR 9 + PALM 4 **kg** — in the money EXCESS column
as "-13".
- Each day's TOTAL AMOUNT = chargeable **Section A** sales × saved rate
  (tea / salt included; Empty Card+Box / Polythene Bag and Police are the
  footer's own lines). Worked out from the sales, never the stored amount.
- Footer: DAILY SALES (the column's sum) + POLICE (`stmtPoliceAmount`) +
  C.BOX / P.GUNNY (`stmtPackAmount`: grid, else the e1 row — no longer e2/e3)
  = TOTAL = CRS Page 2's TOTAL = Expected.
- The EXCESS column prints no inspection figure; its TOTAL cell is the
  month's Excess = AMT PAID IN BANK − TOTAL (= the reconciliation's).
  Remittance figures are unchanged.
- Live, September 2026: all 16 shops' TOTAL = Page 2 TOTAL and EXCESS = the
  reconciliation's; CRS 5 = 62282 + 97.50 + 92.20 (C.Box 62 / Poly 22 keyed
  on Monthly Entry 2026-09-30) = 62471.70 against 62472 → +0.30. Golden
  dump: only `*_crs_daily_sale.html` changes (its TOTAL-row EXCESS cell).

### Cost Com prints no negative CLOSING BALANCE

`buildCostCom` (office, 2026-09-30): a CB below zero prints **0** — both the
bags and the kgs column, and the C.BOX / POLY rows. CRS 5 September printed
C.BOX **-62** and POLY **-22**: they were sold on Monthly Entry with no stock
on the grid (their stock is kept in Gunny Stock Management), so the stored
close is Opening 0 − Sales. **Display only** (`cbShown`): the stored close,
the amounts, EXCESS and NET TOTAL are unchanged, and every other sheet prints
its own closing exactly as before. Golden dump: Cost Com byte-identical for
all shops (none there is negative). `verify:reconcile` §7.

## Remittance — who may change what

One sales date, many deposits, all on the day sheet's `remits` array
(`engine/remittance.ts`). Monthly Remittance **derives** its rows from that
array; it never holds a copy, which is what stops a deposit duplicating or
drifting.

- **Rule 1b, in `stockGuard.ts`, is the whole permission model** and it is
  enforced in `/api/state`, not in the screens: a shop user may ADD deposits
  and take back one they have not saved yet, but a deposit already in the
  database keeps its amount, date, account and reason **and stays there**.
  Removal is refused too — otherwise "delete it and add it again" is a way
  round the lock, which is exactly how a saved date could be changed before.
- **Administrators** may correct a deposit's amount, deposit date and account,
  remove it, and add another to the same date — on **Daily Entry** (✎) and on
  **Monthly Remittance** (✎ / ✕ / ➕). The Monthly controls write the DAY SHEET
  the row came from, by id, and recompute `sheetTotals`; the rows stay derived.
  They save immediately (`saveConfirmed`), not at the month-close.
- **Account and reason are one choice** (`RemitType`, `applyRemitType`): a
  reason always lands in Non-Cereal, an account always clears the reason. So
  "Cereal A/C with a reason" — money in a column that is not a money column —
  cannot be produced by any correction. The classification rules themselves
  are unchanged.
- **Cereal A/C is admin-only and asks no reason.** A Cereal deposit is a
  separate account, not a second Non-Cereal payment, so it skips the
  additional-remittance dialog even when it is not the date's first deposit.
  Shop staff still key Non-Cereal only.
- The date's total is simply every deposit on it (`sheetTotals.remitAmount`);
  `remitDate` is the earliest of them, which is what the statements read.
- A sheet saved before deposits had ids converts to one deposit, same money,
  when an administrator corrects it — `txnsOf` already read it that way.
- Days with **no day sheet** (a month keyed by month) keep their hand-keyed
  Monthly Remittance row for everyone, as before: that is the month's own
  entry, not a saved deposit, and locking it would stop shops keying a month.

`npm run verify:remittance-admin`.

### A C.Box deposit prints in POLY GUNNY & C.BOX, not in its date's row

Office, 2026-10-30 (`buildRemittance`, `stmtRemitCBox` in
`44-remit-total.js`; `verify:remit-total` §5).
- **The fault**: CRS 20, 30-10-2026, holds two deposits on the day sheet:
  ₹515 of sales and ₹150 with the reason C.Box. Monthly Remittance shows
  them as two rows. The Remittance statement printed ONE row of **665**
  and left its own POLY GUNNY & C.BOX row empty, because `remitByDay`
  carries the day sheet's `remitAmount`, which is the sum of all deposits.
- **Now**, on the Remittance sheet only:
  - a deposit with the reason **C.Box** prints in the POLY GUNNY & C.BOX
    row, added to any hand-keyed e1 figure;
  - that row's DATE OF SALES is the day sheet's date (a hand-keyed e1
    date wins), and its DATE OF REMITTANCE is the C.Box deposit's own date
    (office, same day: "where is the date?" — the remittance date was
    blank). A hand-keyed e1 row with no C.Box deposit prints as before;
  - the date row keeps the other deposits. Its remittance date is the
    earliest of those. A date whose only deposit is C.Box prints blank.
- **Missed / Tea / Salt stay on their date**: they have no row of their
  own.
- **A date with a hand-keyed row is unchanged**: that row still wins.
- **The TOTAL is the same money**, so `stmtRemitTotal`, Page 2, Cost Com,
  Sale Tax and the reconciliation are unchanged.
- **Unchanged too**: the Daily Sale sheet's remittance column, the DSS
  C A/C line and Monthly Remittance.
- **Live, read only**: September and October 2026, every section of every
  shop, before and after.
  - Only 8 Remittance sheets changed: September CRS 8, 12, 15, 19, 24 and
    29, October CRS 20 and 24.
  - In each, only the date row and the POLY GUNNY & C.BOX row changed.
    Every TOTAL is identical.
  - Preview = PDF for CRS 20 October (515 / 150 / TOTAL 99468), 24, 19, 8
    and 29.

### Monthly Remittance's own Save

Office, 2026-09-29. `npm run verify:remittance-save`.

- **💾 Save Remittance**, under the table's ⓘ notes (full width on a phone,
  the section's blue), saves the month's **hand-keyed** rows — the days with
  no deposit on a day sheet, and the three extra rows. They are one record
  per day (`meRemitStore[key][day]`) and per extra row, so pressing Save
  again rewrites the same record; it can never add one. A day sheet's own
  deposits are not touched: they stay derived, and an administrator's
  ✎ / ✕ / ➕ still save them on their own (per date, as before).
- `remitMonthProblems` (monthly-entry/lib.ts) runs first, with Daily Entry's
  rule per row: amounts are numbers ≥ 0, an amount above zero needs its
  Remittance Date, a date needs an amount. Refused → nothing sent, the rows
  named in the status. The tick (`remittanceMonthSaved`) appears only after
  `saveConfirmed()`; a refusal shows the server's reason and no tick.
- The hand-keyed boxes now write **as typed** (were on blur), so the row and
  the TOTAL follow at once. Their rows are keyed by shop and month: the boxes
  are uncontrolled, and a row reused across months kept the previous month's
  typed figure on screen.
- **Where the figure goes** (unchanged flow): the statements read
  `meRemitStore` for any day with no Daily Entry deposit (`remitByDay`,
  `buildRemittance`). The DSS and Daily Entry read the day sheets, so a
  hand-keyed row — a day with no sheet — has no DSS page or Daily Entry
  deposit to reach (a receipt-only DSS page still prints C A/C 0.00).
- **Permissions unchanged**: who may type a hand-keyed row, and rule 1b for
  day-sheet deposits, are exactly as before.
- **The TOTAL row under the pointer.** `globals.css`'s hover shading reached
  footer cells, painting the TOTAL's cells `#F8FAFC` under its white text —
  the row went blank whenever the pointer was on it. Hover now shades
  `tbody` rows only.

### Keyboard travel in Monthly Remittance

Office, 2026-10-01 (`monthly-entry/remitNav.ts`; one handler on the
table body, so every row behaves alike).
- **Amount box** (Non-Cereal A/C, `data-remit-amt`):
  - Enter or ↓ goes to the next row's amount box; ↑ to the one above.
  - ← goes to the same row's Remittance Date.
  - Arriving selects the figure, so typing replaces it.
  - The first and last boxes stay put rather than wrapping.
- **Date box**:
  - → goes back to the amount, but only with the cursor at the end, so → still
    moves through a date being typed.
  - Enter straight after arriving keeps the focus and opens the calendar.
  - Enter after typing a date takes it (DateField) and moves to the row's
    amount.
- **Rows filled from Daily Entry deposits** are read-only (no box), so they
  are not stops. Navigation only moves the focus.
- **Nothing is written or submitted by navigating**:
  - ↑ / ↓ never step a number;
  - the mouse wheel over a focused amount scrolls the page (a non-passive
    guard on the table body);
  - Enter never presses Save.
  - The as-typed write, the 5 s autosave and 💾 Save Remittance are unchanged.
- **Phones**: the amount boxes ask for `enterKeyHint="next"`, and Android's
  Next / Enter moves down as on a keyboard.
- **Localhost, live copy (CRS 23 September)**:
  - Your sequence: row 1 amount, then Enter, ↓ ↓ ↓ and ↑.
  - ← to the date, a typed date, then → back; Enter after typing; Enter
    straight after arriving.
  - The wheel did not step a focused amount.
  - Save Remittance stored only what was typed (no other row moved), and it
    stayed after a refresh and after leaving and reopening.
  - On a phone viewport, Enter moves to the next amount.
  - CRS 8: Enter visits only its 11 keyable days, then Poly & C.Box and
    the extra rows, skipping the 20 deposit rows.

## Clear requests — what a day and a month take

`clearExecute.ts`. A **day** clear removes that shop and date only: the sheet
(its remittance lives on it), that date's inspection, and Sales Close only if
it names that day. A **month** clear removes every month store for it AND every
Daily Sales sheet and inspection dated in the month — a month keyed by day has
nothing else to clear. Neither touches receipts, other shops or other months'
records; both then rebuild the chain after them, so the next day outside a
cleared month re-opens from the last Closing before it. `verify:clear-execute`.

### An administrator's clear asks nobody

Office, 2026-12-30 (`clearRun.ts`, `npm run verify:admin-clear`).
- **The fault**: the dialog raised a request and approved it in a second
  call. In between it sat in the administrator's own approvals, with a notice
  in their bell: 40 s and 176 s for CRS 27 that evening.
- **Now** an administrator's POST to `/api/clear-requests` clears, decided from
  the session. No request, no notice. The reason is optional. The tick shows
  once the records are gone. The snapshot and the Activity Log are kept.
- It fails → nothing removed, marked cancelled, never left waiting. If the shop
  had asked for the same clear, that request is answered and the shop is told.
- Shop staff are unchanged: a reason, then an administrator's approval.

## Live sync

Open screens take other people's writes within about 4 s, without a refresh.
`dataStore.ts` asks `/api/sync` for store **versions** only; a store someone
else wrote is fetched alone (`/api/state?keys=`) and taken in, with this
client's unsaved changes laid over it record by record (`storeMerge.ts`). A 409
is rebased the same way and re-sent instead of reloading — every shop's day
sheets share one row, so reloading used to throw away the second of two
near-simultaneous saves. Clear requests and payment orders are not stores: they
move a revision (`useLiveRevision`) that the screens showing them re-fetch on.
Not Supabase Realtime, for the same RLS reason as notifications.
`verify:live-sync` drives the real data layer against a stand-in server.

**A save never reports a stale or bare "Failed to fetch"** (office,
2026-11-28: CRS 26's Save Remittance said "Failed to fetch" while the
autosave had stored the remittance at 20:09 IST).
- **A stale error.** When a write landed but its answer was lost, the retry
  met a 409, rebased, and found nothing left to send. It returned without
  clearing the old error, so the next Save press (nothing to send) reported
  it. Rebasing to nothing now clears `lastError`.
- **The hidden-tab flush.** It used `keepalive`, which Chrome caps at 64 KB.
  Any flush carrying the day sheets (~2.7 MB, every shop in one row) failed
  before sending, every time. Over `KEEPALIVE_MAX` it now goes as an
  ordinary request.
- **A dropped connection** (fetch's TypeError, no answer at all) is tried
  twice more, 1 s and 3 s later. An answer the server gave is never retried,
  and a write that landed is found by the 409 rebase, never stored twice.
  Still unreachable → `NO_CONNECTION` in words; the figures stay on the
  screen for the autosave.
- `verify:live-sync` holds all four cases.
- **Preview, Excel, Print and PDF too** (office, 2026-12-31: CRS 11's PDF was
  made twice on the server, 1.1 MB, and never arrived). `fetchDocument`
  (lib/pdfParts.ts) asks again after 1 s and 3 s, then says
  `DOCUMENT_LOST`. Each try is its own activity-log row.
- **A PDF comes in 40 KB pieces and is joined into ONE file** (office,
  2027-01-01; `pdfParts.ts`, `pdfPartsServer.ts`, `/api/pdf-parts`,
  `npm run verify:pdf-parts`). CRS 30's was made six times and never arrived.
  - **The cause**: from the office's network, downloads from Vercel stopped
    part way, mostly 70 – 200 KB in, for other sites hosted there too
    (nextjs.org 9 of 14). Cloudflare and GitHub: none. 54 KB answers: none.
  - The server keeps the finished PDF in the PRIVATE bucket `pdf-downloads`
    (made on first use) under the person's id. Only they can collect it; older
    than 15 minutes goes at their next PDF. Storage failing → sent whole.
  - A stalled piece is given up after 6 s and asked for alone. Size and
    SHA-256 are checked. Statements and the PV download both use it.
  - Keep an answer that must arrive under 50 KB, or send it this way.
    `/api/state` at first load (0.33 MB) is still one answer.

**Screens never draw before the records are read** (office, 2026-12-25:
CRS 9 November shown as an empty shop, "Restore Missing Data";
`verify:live-sync`). Nothing was lost: 1,088 day sheets, all there.
- **The fault**: `load()` asked once. One failed read left every store empty,
  and an empty store draws as a shop with no data: default commodities, 0.000,
  "Keyed by month. No day sheets this month", with no error. Nothing asked
  again (`poll` needs 'ready'). Nothing could be saved in that state either,
  so the zeros never reached the database.
- **Now** a failed read is tried twice more, then on every live beat until it
  lands. `DataGate` (app layout) shows Loading, or why not, in place of any
  screen that reads the stores, until `crsData.loaded`. After that a failed
  re-read is a line above the screen; what is typed stays.
- **`/api/state` answers gzipped from the function** (`gzipJson`). Vercel
  refuses an answer over 4.5 MB as the function sends it; this one had reached
  4.03 MB and grows ~1 MB a month. Compressed it is 0.33 MB.

**A save sends only the records that changed** (office, 2026-11-29: "saving
takes too long", every module, every user; `src/lib/statePatch.ts`).
- **The cause**: every save posted whole stores. `entryStore` holds every
  shop's day sheets in one row (2.7 MB), so a Daily save, a receipt, a
  Gunny or Card Details save sent about 2.9 MB from the office or a phone,
  close to Vercel's 4.5 MB request limit. The server then read the 2.7 MB
  back once more after writing (`reconcileShops`).
- **Now** a record store over `PATCH_MIN_CHARS` goes as a PATCH (`set`:
  the records whose JSON differs from what this browser last saw from the
  server; `del`: the keys it removed). `/api/state` lays it over the row
  at the version the browser read; any other version is a 409, rebased as
  before. From there `stores` holds the full store, and every guard, the
  write, the activity log and the started-record work exactly as before.
  Arrays (the Receipt Register, masters) and small stores still go whole.
- `reconcileShops` is handed the day sheets just written; a retry reads
  them fresh.
- **Measured** with the real route on full live copies, each change sent
  whole and as a patch: the same answer and the same data in the database.
  Cases: admin new day / correction; shop user deposit added (200), another
  shop's day (403), own saved day deleted (403); a stale patch (409); bad
  input (400). Upload 2.89 MB → 3.4 KB, server time 130–170 → 85–100 ms.
- `verify:live-sync`: one day keyed in a 111,000-character store sends
  128 characters; an edit and a removal travel as set + del; a patch that
  meets another shop's save is rebased and both days land; arrays go whole.
- **Still whole**: the server writes the full row to Supabase, and
  `crs_state_audit` keeps a full copy per version (1,386 of `entryStore`
  by 2026-11-29). Writing patches in the database, or a row per shop, would
  be the next step.

**A save that lands in part never drops the rest** (sweep of live data,
2026-12-24; `verify:live-sync`, `verify:chain-rebuild`, `verify:dss-days`).
- **The fault**: CRS 25 saved its 23-12-2026 day sheet at 16:22, then an
  Advance receipt for that date at 16:25. Each store is its own row: the
  receipt, the counter and the month landed (16:25:11), the day-sheet row
  did not, and nothing wrote it afterwards.
  - The sheet went on storing Receipt 0 / Closing 57 for Palm Oil beside a
    register saying 340. Daily Entry, the month and the next day's Opening
    were right (they read the register); the DSS page would have printed
    Receipt blank and Closing 57.
  - The request took ~19 s on the server (its log row is that late). The
    same save replayed on the real handler writes all four stores, so the
    logic was right: the largest row's write failed.
- **Four causes, four fixes**:
  - **The browser threw the unsaved sheet away.** After a 409 the data
    layer reads the conflicting stores back; when THAT read failed it
    reloaded everything, replacing the unsaved records with the server's
    copy. It now keeps them, says `NO_CONNECTION`, and the next autosave
    sends them (`send`, dataStore.ts).
  - **The server called a failed write a conflict**, silently. An ERROR
    (not a version mismatch) is now logged (`[api/state] write failed…`)
    and tried again, after 0.4 s and 1.5 s (`WRITE_RETRY_MS`). The version
    check makes that safe. The route has `maxDuration = 60`.
  - **Nothing healed a sheet that lagged.** A rebuild walked forward from
    the date being saved. It now starts at the earliest sheet whose stored
    Receipt is not the register's (`lagStart`, rechain.ts), so the shop's
    next save of any later day puts it right and republishes its month.
    Only "the register speaks and the sheet disagrees" counts: a Receipt
    keyed where the register has none stands.
  - **The Receipt page said "not saved" for a receipt that was.** Its form
    stayed open, and a second press keys the same delivery again under a new
    number. A "no" from the save now leaves the form open only for a
    REFUSAL. A receipt that is stored (its day sheet still to follow), or
    still on the screen waiting for the connection, closes the form and
    says which, with "do not key it again".
- **The DSS no longer reads a stored copy**: see "Which dates get a DSS
  page" (`dssEntryStore`).
- **Live, read only, 2026-12-24**:
  - 1,146 DSS pages, old reading against new: 1 changed, CRS 25's 23-12,
    preview and .xlsx, to the register's figures.
  - A rebuild from a later date for every shop rewrites only that sheet's
    8 rows.
  - Real handler on a stand-in database: one failed write → retried, 200,
    nothing partial; failing every time → 409 as before, the cause logged;
    a real conflict → 409 at once.
- **Not written**: CRS 25's stored sheet. Its next Daily Entry save heals
  it, or `node tools/repair-stock-chain.mjs --crs=25 --write`.
- **Still open**: `entryStore` is 3.5 MB and written whole on every save,
  with a full copy in `crs_state_audit` (≈ 3 GB of JSON by 2026-12-24).
  That write is the one that fails. A row per shop, or patches applied in
  the database, needs a migration.
- `verify:stock-chain` had failed since 2026-10-07: one case still expected
  "nothing to carry" for a commodity the earlier sheet lacks. It now states
  that date's rule (0, plus what was received since).

**The database stores only the changed records too** (office, 2026-12-30:
"the tick is delayed"; `src/lib/stateStore.ts`, migration **0009**,
`npm run verify:admin-clear`).
- **Measured on live, 192 day-sheet saves**: 3.8 s typically, 7.5 s at the
  slow end, 20 s at worst. The tick was never the delay: the 4 MB `entryStore`
  row was rewritten whole, with a full copy in the history, on every save.
- **`save_store_patch` (0009, RUN BY HAND)** lays the changed records over the
  row under the same version check. On one machine: 510 ms → 91 ms, and the
  history grows about a sixth as much. Until it is run, saves write the whole
  row as before and the server log says so.
- **`crs_state_audit` after 0009**: a patched save is kept as
  `{"__patch": {"set", "del"}}`, with a whole copy every 50th version. To
  rebuild a version, take the last whole copy and lay the patches over it.
- **Reads** ask for versions first and fetch only rows this server has not
  read at that version (`readStores`). So EVERY writer must bump `version`.
  What it returns is shared between requests: never change it in place.
- A save makes one read, not three, and the browser no longer turns the day
  sheets to text twice per save.

**What Supabase sends is billed (egress)** (office, 2026-12-31: the free 5 GB
was full; `verify:live-sync`).
- The live beat is most of it: four small reads every 4 s for every open
  screen, about 5 MB an hour. A screen nobody has touched for a minute asks
  every 20 s; the first tap, key or scroll asks at once.
- The bell's own summary is a fallback every 5 minutes (was 30 s). The beat
  still moves the badge.
- `loadStatementEngine` reads through `readStores`, so a statement, the
  Payments screen and the reconciliation fetch only the stores written since
  that server last read them. It works on a COPY (the engine rebuilds months in
  place), and refuses to build when the records cannot be read.
- Never read a whole store on a timer.
- `crs_state_audit` keeps its space after rows are deleted: only
  `vacuum full crs_state_audit` gives it back.

## The save-success tick

One popup for all three saves — Daily Sales, Monthly Sales and a Receipt.
`src/components/SaveSuccess.tsx` is the host (mounted once in the root layout,
beside `DialogHost`); `src/lib/saveSuccess.ts` holds the wording and the
duplicate rule, so both can be checked without a browser.

- **It is evidence, not decoration: it appears only once the write has landed
  in the database.** The gate is `crsData.saveConfirmed()`, not `save()` —
  `save()` returns false for a refusal, for a save already in flight AND for
  nothing left to send, and only the first is a failure. With the autosave
  beat every 5 s, gating on `save()` would hide the tick on days that saved
  perfectly and send the clerk to key them again. `saveConfirmed()` waits out
  an in-flight save (3 s at most), then treats "nothing left to send" as
  stored unless a refusal left its reason in `lastError`.
- Each confirmation names the date the DATA belongs to (`16-09-2026`,
  `September 2026`), never today.
- **A repeat of the same save shows once.** The key is per shop and date or
  month (`daily:7:2026-09-16`), so a double-tapped button is one popup while a
  genuine later save of the same day is a new one.
- The month-close beside Daily Sales saves the day sheet `quiet`, then
  confirms the month — one tick per press, not two.
- The popup never takes the pointer and sits above the modals (z 9900 over
  9800), so it blocks nothing and is never hidden behind a dialog.

**No delay between the database and the tick** (office, 2026-09-22):
- `saveConfirmed()` WAITS on the save already in flight (`inFlight`) rather
  than polling every 120 ms — the press is answered the moment it lands.
- `/api/state` writes its stores side by side (`Promise.all`; each keeps its
  own version check, so each still lands or conflicts exactly as before) and
  records the activity log with next/server `after()`, once the response is
  sent. `reconcileShops` stays BEFORE the response: the next save's
  Initial-Opening guard reads what it writes.
- Receipt uses `saveConfirmed()` (it used `save()`, which says "not saved"
  while the autosave is sending); Sales Close shows its tick as soon as the
  save lands, not after its dialog is dismissed; Daily and Receipt save
  buttons ignore a second tap while a save runs.
- The popup's tick draws 0.08 s after the card (was 0.22 s) — same design.

`npm run verify:save-success`.

## Activity log (admin only)

`activity_log` (migration `0006`), shown on `/audit` — "Activity Log" in the
nav, administrators only, enforced by `/api/activity/log` returning 403 to
anyone else. `src/lib/activityLog/core.ts` holds the rules; `server.ts` writes
and reads.

- **Written on the server where data changes, never in the browser.**
  `/api/state` diffs stored vs written record by record (`diffStateWrite`);
  clear decisions, payments, statement renders, users and sign-in build their
  own rows. So a live-sync fetch, a rebased re-send or a save of identical
  content never logs anything, and a refused or conflicting write logs only
  the refusal. Printing from a preview and opening the DSS happen in the
  browser, so those two are reported through `POST /api/activity`.
- **Two dates on every row.** `at` is when the person acted; `entry_date` (or
  `entry_month`/`entry_year`) is the date the DATA belongs to, taken from the
  record's key.
- **The person, not the login.** User id, full name and role are copied onto
  the row — a shop's BC and Packer share one username.
- **System updates are marked.** Later days re-carried by a save, a receipt
  moving its day's figures, a register reconcile: `source: 'system'`,
  `action: 'recalculated'`, attributed to whoever caused them. The browser
  names the record the person saved (`crsData.markEdited`) so a hand-keyed
  Opening on that day stays theirs.
- `monthlyStore`, `meSourceStore` and `__counters` are never logged — the
  roll-up republishes them on every save.
- **Recording never fails the action.** Errors are swallowed; a missing table
  is noticed and skipped for a minute. Until 0006 is run the dashboard's Recent
  Activity falls back to deriving from `crs_state_audit` (`src/lib/activity.ts`).
- Live: the log page and the dashboard watch the `activity` topic on
  `/api/sync` and fetch only rows newer than the ones shown.
- **Append-only, in the database** (migration `0008`): update, delete and
  truncate raise for every role, the service key included. `anon` and
  `authenticated` hold no privileges on the table. There is no edit path.
- **Snapshots**: name, role and `actor_crs_id` (the shop they belonged to then)
  are copied onto each row, so transfers, renames and deletions never rewrite
  old rows. The page's User filter lists only the selected shop's current staff.
- **History** (`historical = true`): `node tools/backfill-activity-log.mjs
  [--preview|--write]` rebuilds what the database genuinely shows — consecutive
  `crs_state_audit` versions diffed with the live rules, payment order
  timestamps, the clear-request event list, user `created_at`. Maintenance tool
  writes (`import:xlsx`, `cleanup:…`) are System; a shared shop login (crs7)
  leaves the role blank; an unrecorded person or previous value stays blank.
  `backfill_key` makes re-runs add nothing, and evidence newer than the first
  live row is ignored.
- Admin updates to operational figures are summarised "Admin correction — …";
  a remittance change names the deposit (amount, date, reason, added, removed);
  shops activated/deactivated, admin messages sent, PV/report prints and the
  Monthly Entry last-day sheet generation are their own rows.

`npm run verify:activity-log`.

## CRS 29 — Free Rice and Cost Rice

CRS 29 (Refugee Camp) keys two extra figures per day on Daily Entry: the kilos
of rice issued **free** and sold at **cost**. Both are required to complete the
day, and `0` is an answer where blank is not. No other shop has these fields.

- Stored on the day sheet as `freeRice` / `costRice`. A month keyed by month
  types them on Monthly Entry and carries them on its projected last-day
  sheet; `receiptSync` keeps them there when it rebuilds that projection.
- Printed by `src/legacy/40-crs29-rice.js`, which overrides `c29CRice`:
  FREE RICE (KG'S) → TOTAL, COST RICE BRA, and TOTAL RICE as the two
  together. A sheet without them prints what it always did — which is why the
  goldens still match, and why `verify:crs29-rice` covers the other case.
- `/api/state` refuses a new CRS 29 sheet without both and a save that strips
  them from one that had them, for admins too (`src/lib/engine/crs29Rice.ts`).
- Not written to `monthlyStore`: the statement's TOTAL row is the month's
  figure, so the roll-up is untouched.
- The **Sales Report** is the office's own sheet, reproduced in
  `src/legacy/41-crs29-sales-report.js` from `CRS 29-REFUGEE CAMP AUG'26 -
  SALES REPORT.pdf`: BRA FREE is B.RICE sales, BRA COST is the day's Cost
  Rice (changed below). Its geometry is the PDF's, in points, on a named `@page c29-sales`, so
  the A3-landscape `@page` another builder carries cannot reach it.
  `verify:crs29-sales` checks it against the PDF's own figures.
  - **Columns since 2026-12-31** (office): BRA FREE, RRA, **FREE TOTAL**
    (= the two), BRA COST, then the priced lines. Eleven columns, 487.6 pt,
    equal side margins; the PDF had ten and no total.
  - **BRA FREE is the keyed Free Rice** (office's choice, same day), not
    B.RICE's sales, which hold the Cost Rice too (05-12: 7168 = 4154 + 3014).
    Live, September – December: no other column of it and no other sheet of
    any shop changed. Two days' Free + Cost do not equal their BRA sales
    (23-10: 2314 / 2575, 27-11: 1088 / 1068): the office's to settle.

### CRS 29's Receipt statement: the camp's own commodities

Office, 2026-10-31 (`c29ReceiptComms` in `26-crs29.js`, read by
`buildReceipt`; `verify:receipt-rows`).
- **The fault**: the Receipt sheet printed the standard 18 columns for every
  shop. CRS 29 got AAY, OOTY, TAN, PHH BRA, PHH FRK, AAY FRK, NPHH, PJ 100
  and the SALTs, none of which it stocks, and no column for KEROSENE.
  October's two Kerosene receipts (R/2026/167 1200 L, R/2026/168 990 L)
  printed as empty rows.
- **The columns, in order**:
  - the camp's own list, `CRS29_ROWS`, less CYL (no commodity record, so no
    receipt can carry it): B.RICE, R.R.A, SUGAR, WHEAT, T.DHALL, P.OIL,
    KEROSENE;
  - then any commodity the Commodity Master scopes to CRS 29 alone, at its
    Order.
- **Kerosene** is one column of litres, with no bags (it is kgs-only, like
  `STMT_KGS_ONLY`). Its header carries its own width; there is no new CSS
  rule, so other shops' markup is untouched.
- The bag / kgs / Pkts units and every figure are the standard sheet's own.
- **Live, read only**: September and October 2026, every section of every
  shop, before and after.
  - Only CRS 29's Receipt changed, in both months.
  - Every receipt quantity in the register prints. October: BRA 464 /
    23201, KEROSENE 1200 + 990 = 2190.
  - The gunny report under the table is identical.
  - Preview = PDF = the Excel parse. CRS 8 keeps the standard columns.

### CRS 29's Page 1: the camp's own sheet, its own allotment lines

Office, 2026-10-31 (`officeSheetFor` in `templateAmend.ts`, `c29CrsPage1`
in `26-crs29.js`; `verify:page1-card-allot`).
- **The fault**: every shop's CRS Page 1 is drawn on the office's workbook
  sheet, filled by caption (`RICE CARD :`, `1.RICE&AAY :` …). CRS 29's
  Page 1 is the camp's own markup, with different captions.
  - So nothing filled. Preview, Print and Excel showed the standard card and
    allotment lines, all blank, although Card Details (773) and the
    Allotment were saved.
- **Now** `officeSheetFor` returns null for the camp's markup
  (`class="c29-wrap"`). Preview, Print / PDF and Excel then show the camp's
  own Page 1:
  - TOTAL NUMBER OF CARDS (the camp's sheet counts cards as one total);
  - the allotment.
- **The allotment lines** are the seven the Allotment screen offers the camp
  (`crs29AllotItems`): B.RICE, R.R.A, SUGAR, WHEAT, T.DHALL, P.OIL,
  KEROSENE. CYL is gone: nothing can be allotted under it.
- **The figures** are the SAVED allotment only, every other shop's rule:
  - a saved month prints 0 for a commodity it did not allot;
  - a month with nothing saved prints the captions alone.
  - It used to fall back to the month's godown receipts.
- **Live, read only**: every section of every shop, September and October,
  before and after.
  - Only CRS 29's Page 1 changed.
  - October reads 773 cards, B.RICE 23201, R.R.A 1500, SUGAR 1048,
    WHEAT 0, T.DHALL 771, P.OIL 771, KEROSENE 2190: the Allotment screen,
    figure for figure.
  - One A4 portrait page, Preview = PDF.
  - CRS 8 is still drawn on the office's sheet.
- **It fills its page** (office, same day: "need in full page").
  - The page keeps the office's CRS PAGE1 margins: 25 mm top and sides,
    6 mm at the foot, about 266 mm to use. The sheet is a 262 mm column
    (4 mm in hand), so it never runs onto a second page.
  - The header and the signature stay at the head and foot. The allotment
    block takes the height between, its seven lines spread evenly down it.
  - Type is larger: title 22 px, lines 20 px, signature 13 px.
  - The figures and the wording are unchanged. One page, measured on the PDF.

## The 3-month PV from uploaded PDFs

Reports → 3-Month PV → Manual (office, 2026-09-22). Past months of the quarter
are **uploaded as the office's PDFs**; the current month is **read from the
system**; they are chained into one quarter PV. `npm run verify:pv-quarter`.

- **Reading.** `pvPdfLoad.ts` (pdf.js, bundled worker, browser only) turns a
  PDF into positioned text; `pvPdfParse.ts` reads CRS PAGE2, GUNNY and CRS
  POLICE from it **by position, not text order** — a text dump collapses
  empty cells and shifts Police C.B values a line. A figure belongs to the
  rightmost heading whose centre is left of its right edge (the sheets
  right-align numbers). Every row must add up or the upload is refused;
  transfer's direction is whichever sign makes the row's own TOTAL.
- Several PDFs per month, any order, any file names, or the whole workbook as
  one PDF: other sheets are stepped over. **CRS PAGE2 is the only required
  sheet**; a month is complete the moment it is read. GUNNY and CRS POLICE
  are read when uploaded (office, 2026-09-22).
- **How PAGE2 is recognised.** B6, Free Com and Cost Com share its title, so
  PAGE2 is the sheet with RATE/AMOUNT columns (B6 has none) and both a B.RICE
  and a SUGAR row (Free Com has no SUGAR, Cost Com no B.RICE). **Never by its
  adjustment columns**: CRS 1's PAGE2 has no EXCESS/SHORTAGE at all, and
  requiring SHORTAG… stepped it over silently — "still needs CRS PAGE2" with
  the file sitting right there. A file named like a PAGE2 that is not read as
  one is now an error naming it.
- **PAGE2's column headings are read by POSITION, not by count** (office,
  2026-10-02; `verify:pv-quarter` §6). CRS 20's July / August PDFs and the
  system's own September workbook were all refused on the upload:
  - "6 column headings but 5 sets of BAGS / KGS" — our own Page 2's
    EXCESS / SHORT·AGE / TRANS·FER are headings with NO BAGS / KGS leaf under
    them (the figure sits straight below), and two of them break over two
    lines. The old walker paired leaves with headings in order and ran out.
    Now a leaf belongs to the heading its span overlaps, a heading with no
    leaf is one KGS column of its own, and a heading split over two lines
    is joined (SHORT + AGE). The office's 13 known layouts and ours read by
    the same rule.
  - "the row OAP FRK is not a commodity this reader knows" — the office's
    sheet has 20 kg on that line. OAP FRK is a commodity on the master, so
    it now reads as `OAP_FRK`. Our own spellings are known too (`SUGAR AAY`,
    `ARASU SALT (CIS)`), as are the ruled-but-empty lines (`APS FRK`, `PHH
    RRA`, the five `PONGAL` lines) and the `AAY TOTAL` / `RRA TOTAL`
    subtotals, which are stepped over. **A figure on a ruled-empty line is
    refused**, never dropped.
  - Row reading stops at the sheet's foot (`BILL CLERK :`, the Sales Amount
    / TOTAL / EXCESS box), which our Page 2 prints and the office's does not.
  - The three September uploads in the screenshot were: the whole workbook
    (PAGE2 inside — reads, 21 rows), the CRS POLICE sheet printed twice, and
    the GUNNY sheet printed twice. Uploaded together the month is complete.
  - **A TOTAL shown without decimals** (office, 2026-10-03; §7). CRS 20's
    July / August PAGE2 then stopped on PHH FRK: 4411.48 + 0 printed as
    Total **4411**, 1.538 + 2500 as **2502**, and July NPHH FRK 4580.046 +
    transfer 20 as **4600**. The workbook cell holds the exact sum and only
    DISPLAYS it to the kilo: in every case exact sum − Sales is the printed
    Closing to the gram (4411.48 − 4409.942 = 1.538). `checkedFlow` takes
    the exact sum ONLY when the row proves it: a whole-number Total within
    half a kilo of the sum (± a printed transfer), AND sum − Sales = the
    printed Closing. A Total printed with decimals, rounded the wrong way,
    or whose Closing does not follow is still refused.
  - **A C.S column** (office, 2026-10-07; §2).
    - **The fault**: CRS 26's July and August PAGE2 have a C.S column
      between SALES (and RATE / AMOUNT) and CLOSING. Their P.OIL rows carry
      C.S 6 bags / 60 kg. The reader did not know C.S as a heading: its name
      has dots, and it was not in `PAGE2_PARENTS`.
    - So its BAGS / KGS pair was taken for the nearest heading, CLOSING.
      P.OIL then read as "has two figures in CLOSING BAGS" (6 and 42), and
      both months showed "No CRS PAGE2 … read".
    - **Now**: headings are matched with their dots taken out (`headWord`),
      and `CS` is a column of its own.
    - **C.S on an office PDF is stock STILL HELD** (the office's answer,
      2026-10-07):
      - CRS 26's sheets carry C.S into the next month's Opening. July
        closes P.OIL at 421 and August opens at 481 (= 421 + 60); August
        closes at 521 and the system's September opens at 581.
      - So Issues = SALES, and the PV's Closing = the printed CLOSING + C.S
        (= Total − Sales), in kgs and bags. July P.OIL: 1436 − 955 = 481 kg,
        144 − 96 = 48 bags. August: 581 kg, 58 bags.
      - Read the first way (C.S as a sale), Generate stopped on two breaks
        of 60.
      - The system's own month is unchanged: there, C.S still counts as
        sales (pvQuarter.ts).
    - **Every other office PDF reads as before**: 257 sheets in 156 files,
      read by the old and the new reader, are identical. Only CRS 26's two
      PAGE2s changed, from refused to read.
    - The reading is done in the browser from the SAVED bytes on every open,
      so saved uploads are re-read with no re-upload.
    - Localhost, live copy, the office's CRS 26 PDFs: both cards read "CRS
      PAGE2 · 20 commodities · GUNNY", 3 / 3 months ready, and Generate
      builds the PV. P.OIL reads bags 54 + 247 = 301 − 282 = 19, kgs 536 +
      2477 = 3013 − 2823 = 190.
  - **A SALES shown without decimals** (office, 2026-10-07; §2).
    - **The fault**: CRS 27's July PAGE2 prints T.DHALL Sales as **1014**,
      beside Amount **30419.40** at 30.00, which is 1013.98 kg. 1687 −
      1013.98 = the printed Closing **673.02**. The cell holds 1013.98 and
      only displays it to the kilo, like the TOTAL above. The month was
      refused: "Total 1687 − Sales 1014 = 673, but the Closing says 673.02".
    - **Now** `checkedFlow` takes Sales as Total − Closing ONLY when the row
      proves it:
      - the printed Sales is a whole number within half a kilo of it;
      - and, where the row prints a RATE, rate × that figure is the printed
        AMOUNT to the paisa.
      - A rate with no amount, an amount that disagrees, or more than half a
        kilo off is still refused. A free line (no rate, no amount) takes
        the half-kilo rule alone, as TOTAL does.
    - The row's RATE / AMOUNT are now read for that proof; they are not
      stock and print nowhere.
    - Every other office PDF reads as before (268 sheets in 166 files); only
      CRS 27's July PAGE2 changed (refused → read). July closes Toor Dal at
      673.02, where August opens.
  - **"FRK AAY"** (office, 2026-10-10; §2). CRS 5's PAGE2 prints AAY FRK
    the other way round. It was left out for review ("the row FRK AAY …
    is not a commodity this reader knows"). It is now an alias of AAY FRK
    (`PAGE2_ALIASES`).
    - It is the sheet's only AAY FRK line, and it chains: July 102 + 633 =
      735 − 560 = 175, August opens at 175 and closes at 0, and September
      holds none.
    - Every other office PDF reads as before (278 sheets in 178 files).
      Only CRS 5's May, July and August PAGE2s changed: each gained its AAY
      FRK row and lost the review note.
  - **CRS 29's camp PAGE2** (office, 2026-10-07; §2).
    - **The fault**: CRS 29's July and August sheets print **T.DHALL** with
      the Toor Dal figures AND a **CYL** line of 0s. Both are Toor Dal (the
      camp has one TOOR), and the CYL line prints its RATE 30.00. Both
      months were refused: "CRS PAGE2: CYL appears twice".
    - **Now**: a repeated commodity line with no STOCK figure is stepped
      over, whichever order the two come in. "No stock figure" means every
      quantity cell is 0 or blank; a RATE or AMOUNT does not count. Two lines
      that BOTH carry figures are still refused.
    - **KEROSENE** reads as the camp's `KERO` (CRS29_KERO). It used to be
      left out for review.
    - **Every other office PDF reads as before**: 261 sheets in 160 files
      identical, only CRS 29's two PAGE2s changed (refused → read).
    - Localhost, live copy, the office's CRS 29 PDFs: both cards read "CRS
      PAGE2 · 9 commodities · GUNNY", 3 / 3 months ready, and Generate
      builds the PV. Toor Dal reads 6 + 2310 = 2316 − 2309 = 7, Kerosene 54
      + 6554 = 6608 − 6570 = 38.
  - **This system's own statements PDF as a month** (§8). Our Page 2 prints
    Empty Card+Box / Polythene Bag as SALES ONLY (their stock is Gunny's), so
    September (CRS 20's own statements) chained as "August closes at 40,
    September opens at 0". `pdfQuarterMonth` now gives a sales-only row the
    month's GUNNY sheet figures (POLY / C.BOX), as `systemQuarterMonth` does
    for the system's month; a row with stock of its own (the office's) is
    left as printed; no GUNNY sheet uploaded → unchanged.
  - CRS 20, Q2 2026, on localhost with the screenshot's nine files: all three
    months read, Generate builds the PV — BRA 0 + 17110 − 14396.828 =
    2713.172, PHH FRK 4411.48 + 4500 − 5326.48 = 3585, NPHH FRK transfer
    +20 (July's OAP FRK moved out), Gunny SS 665 + 1260 − 1625 = 300, POLY
    and C.BOX close at 0; police and the Gunny note present. The uploaded
    September Gunny says SS Receipt 426 where the system now says 425 (the
    PDF was printed earlier) — the PV states what was uploaded.
- **A blank CLOSING cell is Total − Sales**, not 0. CRS 1 leaves C.BOX and
  P.GUNNY's Closing unprinted and opens the next month at exactly Total −
  Sales (July C.BOX 398 → August opens 398). A printed Closing, 0 included,
  is still read and checked.
- The same file picked again (name + size) is not read twice; the same sheet
  twice with identical figures counts once. A wrong shop or month refuses it.
- **A reading problem never refuses a PDF** (office, 2026-10-06,
  `verify:pv-quarter` §2 / §6).
  - **The fault**: CRS 19's own September statement was refused with "the
    row 'PACKER : RAHAMATHULLAKHAN' is not a commodity". Our Page 2 for a
    Packer-only shop ends "PACKER : …", and the reader stopped only at
    "BILL CLERK :".
  - **Where a table ends** (`FOOT`, Page 2 and Police): BILL CLERK, PACKER,
    P.K.R, B.C, NAME OF THE…, AREA SUPERVISOR, CONTACT, MOBILE, PHONE,
    SIGNATURE, DATE, NOTE, CERTIFIED, PAGE n, the summary box.
  - **A line that is not a commodity**: without figures it is text and is
    stepped over. With figures it is left out and listed in
    `PdfMonth.review`, so a real figure is never dropped without a word. A
    figure on a ruled-empty line (APS FRK, PONGAL …) is treated the same.
    Neither refuses the sheet any more.
  - **Two PDFs with different figures for the same sheet**: the LATEST
    upload is used (pages are read oldest first), and the difference is
    listed for review. It used to be refused.
  - Only `PdfReadError.code` 'wrong-shop' / 'wrong-month' refuse a file.
- **CRS 11's July / August PDFs** (office, 2026-10-06, `verify:pv-quarter`
  §2). Both read in full now: 19 commodities each, GUNNY, POLICE, nothing
  for review.
  - **"B.RICE: does not add up — Opening 6400 + Receipt 0 … Total
    17943.42"**. This was never bags against kgs. The PDF's text layer holds
    B.RICE's Receipt as ONE piece, "230 11543.42" (bags and kgs together),
    so it was not read as a number, and Receipt came out 0.
    - `splitRuns` (in `lines()`, so every sheet) splits a run of figures
      back into one item per figure, each placed where its characters sit.
    - Bags then land in BAGS and kgs in KGS: 128 + 230 = 358 − 185 = 173
      bags, and 6400 + 11543.42 = 17943.42 − 9267 = 8676.42 kg. Bags and
      kgs were always checked separately (`checkedFlow`, each unit on its
      own).
  - **"T.DHALL/CYL … not a commodity"**: labels are matched without minding
    case, spaces or punctuation (`page2Label` / `policeLabel`):
    - the app's own names and codes (`DSS_A` / `DSS_B`: "Toor Dal",
      "BRA Rice", "Sugar (AAY)") and a short alias list;
    - "A/B" when both parts name the SAME commodity ("T.DHALL/CYL").
    - "SUGAR/WHEAT" is not guessed: it goes to review.
  - Every office PDF on this machine was read before and after (200
    sheets):
    - 194 identical, 1 fixed (CRS 11 AUG), none broken.
    - CRS 11 JULY and CRS 30 MAY / JUNE now read T.DHALL/CYL.
    - CRS 7's "NPHH RRA" is now NPHH FRK RRA. Its OCT'25 sheet carries
      1250 + 0 − 1155 = 95 kg, which used to be dropped.
- **"Missing" means nothing to read** (`ManualPvUpload.tsx`). A month with a
  saved PDF is never "Missing". If its figures cannot all be read it is
  listed as "PDF saved — figures need review: …", and Generate says the PDF
  is saved but its PAGE2 could not be read.
- Localhost, CRS 11 Jul–Sep, the office's six PDFs one by one:
  - August with only its GUNNY → "needs review", not Missing.
  - All six → 3 / 3 ready. It held after a refresh, with no false error.
  - Generate then stops on a REAL difference: B.RICE closes August at
    8676.42 (the PDF), but CRS 11's Initial Opening on 01-09-2026 was typed
    8676. That is the office's to correct (`tools/correct-opening.mjs`), not
    the reader's.
- **Uploads are SAVED per shop and month** — see "The Manual PV's uploads are
  saved", below. (They used to live in this tab's sessionStorage only.)
- **Police only where `__crsMaster[].police`** says so — the system month
  drops its (zero) police rows otherwise, and a police sheet uploaded for a
  shop without it is left out, so no empty police section prints. Police and
  gunny each chain over the months that have them: the first month with the
  sheet opens the section, a month without it is stepped over (the carry is
  still checked across it).
- **The current month** is `systemQuarterMonth`: the Monthly Entry roll-up
  (`rebuildMonthlyFromDaily`) and the Gunny Stock screen's own rule
  (`gunnyRowFor`, now shared with `GunnyTable.tsx`), from the stores at that
  moment — no copy is kept. Stored transfer is outward-positive; a chain flow
  is signed (in +). C.S counts as sales.
- **The chain** (`chainQuarter`): opening = first month's; each later month
  must open at the previous Closing, and each month must add up, or Generate is
  refused listing every difference. Gunny carries the same way. Opening +
  Receipt + Transfer + Excess − Sales − Shortage = Balance.
- **Empty Polythene Bag / Empty Card+Box in the current month are the Gunny
  rows** (office, 2026-09-30). Since 2026-09-26/27 those two are SALES ONLY on
  the grid — their stock is Gunny Stock Management's POLY / C.BOX — so the
  grid row opens at 0 and closes at −sales. The chain compared the uploaded
  PAGE2's P.GUNNY Closing with that empty row: CRS 1, "Empty Polythene Bag:
  August 2026 closes at 15, but September 2026 opens at 0" while the Gunny
  screen opened POLY at 15 — not stale data, the wrong row.
  `systemQuarterMonth` now gives EMPTY_BAG / EMPTY_BOX the Gunny row's
  Opening, Receipt, Issues (= those sales unless typed) and Closing; uploaded
  months and every other commodity are unchanged. A genuine break still
  refuses (September POLY opening 0 → both the commodity and the Gunny line).
  Localhost, CRS 1 with the office's July + latest August PAGE2 (`… (2).pdf`)
  and September from a live copy: the PV generates, P.GUNNY Balance 31 =
  POLYTHENE 31, C.BOX 36 = C.BOX 36.
- **Gunny notes** ("WHEAT CONSIDER AS GUNNY") are lines containing CONSIDER
  below the Gunny table. They print in the PV's bottom **NOTE** row, once
  (office, 2026-10-06): the Gunny section ends at C.BOX. The note comes first,
  then whatever was typed in the PV screen's NOTE box; a line typed the same
  as a Gunny note is printed once. They change no figure.
- **Printing an area hides the rest of the screen with `display:none`**
  (`print.css`), not just `visibility`. Content hidden by `visibility` still
  takes up its space, so in Manual mode the upload cards pushed out a second,
  blank Legal page (office, 2026-10-06). Now it is one page in both modes.
- The generated quarter is tagged with its shop and period, and an answer
  still on its way when the shop changes is dropped, so one shop's figures
  can never print under another's name.
- **CRS 1, Q2 2026 (dry run, 2026-09-22):** July and August read in full and
  carry July → August exactly, but Generate refuses on six commodities because
  the Initial Openings typed on 01-09-2026 ("admin (office instruction)")
  differ from the August PDF's closings: PHH FRK 1995 vs 495 + PHH BRA 0 vs
  1500, AAY FRK 350 vs 50 + AAY 0 vs 300 (each pair sums the same), TAN 0 vs
  150, Empty Polythene Bag 15 vs 0. That is the office's to settle — not
  worked around in code. Still so on 2026-09-28.

### PV download: a PDF file per shop, A4 or Legal

Office, 2026-10-06 (`/api/pv/pdf`, `lib/pvPdf.ts`, `npm run verify:pv-pdf`).
Beside 🖨️ Print PV Statement:
- **📥 Download PDF**: the PV on screen (Automatic or Manual) as a file, on
  the chosen paper, e.g. `PV_CRS-20_July-2026-to-September-2026_A4.pdf`.
  Shop users have it for their own shop.
- **📥 Download All Shops (N)**: administrators, Automatic PV. It covers
  every shop with a published month or a Gunny record in the period, after
  a confirm that names the count, period and paper. The result is one ZIP,
  `PV_All-Shops_<period>_<paper>.zip`, holding one PDF per shop.
  - The typed NOTE is not put on them: it belongs to the shop on screen.
  - A shop whose PDF fails is listed afterwards; the rest are still zipped.
- **How**: the browser builds each sheet with the SAME function as the screen
  (`autoPvHtml` in reports/page.tsx). `/api/pv/pdf` draws it in headless
  Chrome (`pvSheetToPdf`, statements/pdfServer.ts) and fits it with
  `fitPvSheet.toString()`. That is why pvFit.ts is self-contained, and why
  preview = print = download.
  - **One shop per request**: a PV PDF is ~250 KB, and thirty in one
    answer would pass Vercel's 4.5 MB response limit. The browser zips them
    (fflate) and shows progress ("Making PDFs… 12 / 22 (CRS 14)").
- **The markup comes from the browser**, so the route:
  - draws only the builder's own wrapper, for the shop (exact number) and
    paper asked;
  - refuses a tag or style rule that could run or fetch anything (script,
    img, link, iframe, `on…=`, `src` / `href`, `url(`, `@import`). Typed
    text — a NOTE that says "onwards=" — is just words;
  - draws in a page whose every request is aborted.
  - Signed in; a shop user only for their own shop. Each download is an
    activity-log row (Reports · exported).
- **Deploy**: `/api/pv/pdf` is in `outputFileTracingIncludes` (Chrome
  shipped), `maxDuration = 60`. Like the statement PDF, the first deploy is
  the test on Vercel.

### The Manual PV's uploads are saved

Office, 2026-10-06 (`src/lib/pvUploads/`, `/api/pv-uploads`, `npm run
verify:pv-uploads`). **No migration to run.**
- **The problem**: the uploaded PDFs lived only in the browser tab
  (sessionStorage). A new tab, another computer or signing in again showed
  every month as "Browse PDF", and the office uploaded the same files again.
- **Where they are saved** (`storageStore.ts`):
  - **The PDF files** go to a PRIVATE Supabase Storage bucket, `pv-uploads`,
    at `<crs>/<year>-<month>/<id>.pdf`. The server creates the bucket itself
    the first time it is needed (a Storage API call, not SQL).
  - **The details** — CRS, month, FY (`2026-27`), each file's name, size,
    sha256, path, who and when — are ONE small record per shop-month in the
    existing `crs_state` table. It uses its own scope `pv_upload`, key
    `pvupload:<crs>_<month>_<year>`, is written under `version` (two uploads
    at once both land) and is audited like every store.
  - Every other crs_state reader filters on `scope = 'global'`, so these
    records never reach /api/state, live sync, clears or the backfill.
  - **Why not a table**: the first version used `pv_upload_files`
    (migration 0009). Migrations are not run on deploy, so on the live site
    every upload failed with "the PV uploads table does not exist". 0009 was
    dropped; the files never go through crs_state's audit, so no PDF is
    stored twice.
  - **Errors**: the person is told "Unable to save the PDF. Please try
    again." (or read / remove / open). The technical detail goes to the
    server log (`[api/pv-uploads] … failed:`), never to the screen.
- **What a month holds: any number of PDFs, each on its own** (office,
  2026-10-06, CRS 7's video: a second September PDF replaced the first,
  because the system-month card's only button was a month-wide Replace).
  - **+ Add PDF** is on every card, system months included, and always
    APPENDS.
  - Each saved file has its own line: "✓ PDF n Saved", its name, when / who,
    its pages, and what was read from it (`readFileSummary`: "Read: CRS
    PAGE2 · GUNNY", or amber "needs review").
  - Each line has its own **Replace** and **Remove**:
    - Replace = POST `mode=replace&replace=<id>`. The new file is saved,
      THEN that one file is removed.
    - Remove = `DELETE /api/pv-uploads/<id>`. The month's other files stay.
  - A Replace that names no file removes nothing (a tab from before this).
    A file id that is no longer saved answers 404, and nothing changes.
  - The same file twice in a month (sha256) is stored once, and the card
    names the saved copy.
  - **One file that cannot be read never stops the others**:
    `readMonthPages` leaves it out and lists it for review. The month is
    read from the rest.
  - Generate reads every saved file together. The same sheet in two files
    counts once.
  - Checked in a browser on a copy of live data, CRS 7, with July and
    August as PAGE2 + GUNNY (two PDFs each). September was run twice: as
    the system month (the video's card) and as a PDF month. Upload A, then
    B, refresh (both there), add C, remove B (A and C stay), replace A
    (only A goes), then Generate.
- **A month the system has figures for is never asked for** (office,
  2026-10-06; `ManualPvUpload.tsx` `kindOf`).
  - **The problem**: every month before the current one HAD to be
    uploaded, so in October CRS 20's September — fully keyed in the
    system — still showed Browse PDF.
  - **Now each month takes its best source on its own**:
    1. The shop's figures in the SYSTEM (`systemQuarterMonth`: Monthly /
       Daily Sales, Receipts, Inspection, Gunny, Police) when it has any
       non-zero figure for that month; the current month always comes
       from here. The card says "✓ Data available — automatically
       fetched".
    2. Otherwise a saved uploaded PDF.
    3. Otherwise "⚠ Manual upload required" and Browse PDF.
  - The counter reads "N / 3 months ready · September from the system".
  - **The system comes first**: worked out again on every saved change
    (live sync too), so a correction saved on Monthly Sales or Gunny is in
    the next Generate.
  - An official PDF may still be uploaded beside system data (Upload /
    Replace PDF / Remove). It is kept as the source document and never
    overrides the system's figures.
  - **Localhost, live copy**:
    - CRS 20: September fetched, July / August manual; CRS 2: all three
      manual.
    - July and August uploaded, plus an official September PDF: PV built.
    - September Gunny SS Issues +5, saved elsewhere: PV SS balance
      300 → 295.
    - BRA Sales bags +1: PV Issues 288 → 289, Balance 54 → 53.
    - The status held after the Dashboard and back, and after a refresh.
- **The screen asks the server**, on opening and on every change of shop or
  quarter. It downloads the saved PDFs and reads them; it never uploads by
  itself.
  - A saved month says "✓ September PDF Uploaded", with its files and when /
    who.
  - The counter is the months whose saved files hold a PAGE2, with
    "Missing: …" under it.
  - Generate is on only when all are saved.
- **Saving: storage first, reading second** (office, 2026-10-06).
  - **Refused before sending, and only these**: not a PDF, a file that will
    not open, or another shop's or month's statement.
  - **Everything else is saved**, each file on its own: one POST per file,
    raw, ≤ 4 MB (a Vercel body is at most 4.5 MB; the office's PDFs run
    24 KB – 1 MB). One failing never undoes another. Replace removes the
    month's older files only once the first new file is saved.
  - **The card**: a saved month says "✓ September PDF Saved" with its files
    and when / who. Then the reading: the sheets read, or amber "⚠ Data
    extraction needs review" with what was left out — never red, never
    "PDF not saved".
  - The ✓ tick (`saveSuccess`) follows the server's answer. "PDF not saved"
    appears only for a file actually refused or failed, and names the
    others that were saved.
  - **Localhost, CRS 19 September as a manual month** (its system data
    taken out of the test's copy), the office's five statement PDFs added
    one by one, including the one that failed live:
    - each saved: 1 → 5 on the server, no error dialog;
    - (2).pdf read (21 commodities), the differing Page 2s up for review;
    - after a refresh, 5 still there;
    - with CRS 19's July / August, the PV built;
    - CRS 20's PDF refused, the five untouched;
    - Replace → 1, Remove → none.
- **Generate asks the server again** and reads any file that changed since,
  so a PDF replaced in another tab or by another person is what the PV is
  built from. A month left without a PAGE2 refuses with "has no saved CRS
  PAGE2 now".
- **Isolated by CRS**: every record is keyed by shop. A shop user reaches
  their own shop only (403); another shop's file id answers 404. The
  administrator reaches any shop. Each save, replace and remove is an
  activity-log row (Reports).
- **Live, 2026-10-06** (the real handlers on `storagePvStore`, CRS 20's
  nine office PDFs):
  - saved Jul / Aug / Sep, and every file read back byte for byte;
  - the record held no bytes, and the bucket is private;
  - Replace removed the old files from the bucket, and their ids answer 404;
  - two saves at the same moment were both kept;
  - CRS 23 was isolated (403 / 404);
  - then everything was removed again. Left on live: the bucket, empty
    `pvupload:*` records and their audit rows.
- **Localhost** (`npm run dev`), with the real handlers on the LIVE storage
  store (2026-10-06; the test's uploads removed afterwards) and the office's
  CRS 20 PDFs:
  - Upload July / August / September → 1, 2, 3 / 3.
  - The months stayed saved through a refresh, Dashboard and back, and a new
    browser profile, with no upload on opening.
  - Replace September → one row; it stayed after a refresh. Generate built
    the PV.
  - Replaced elsewhere without a PAGE2 → this page's Generate re-read it and
    refused; Add fixed it and Generate worked.
  - A DB failure gave no tick and left the month unchanged. July's PAGE2 for
    August was refused unsent.
  - CRS 23 (admin and its BC) sees none of CRS 20's; CRS 20's BC sees them.

### PV: no Empty Card+Box / Polythene Bag rows; a real NOTE row

Office, 2026-10-06 (`pvStatement.ts`, `verify:pv-quarter` §10).
- **The two Empty rows are gone from the PV's commodity table**
  (`PV_NOT_COMMODITY`, both the Automatic and the 3-Month PV).
  - Numbering runs on with no gap: CRS 20 has commodities 1–19, then Gunny
    20–22 and Police 23–27.
  - Their stock still prints in the Gunny section as POLYTHENE / C.BOX.
    Nothing in Gunny Stock, Monthly Sales or the money changes.
- **The NOTE row**: one ruled cell across all 38 columns, "NOTE:" in bold,
  then the text. It sits at the top of the cell, wraps, and has room for
  about four lines (15 mm), growing with a longer note. It comes before the
  certificates and signatures.
  - The text is typed in a NOTE box under 🖨️ Print PV Statement. It is
    printed, never stored. Left blank, the space is for a hand-written note.
- **Localhost, CRS 20 Jul–Sep**: with a four-line note, the PV prints on 1
  Legal landscape page (356 × 216 mm). NOTE at 155 mm, then the
  certificates at 173 mm and the signatures at 185 mm. Nothing is clipped.
- **Not done (asked)**: the CRS statements (Page 2's C.BOX / P.GUNNY rows,
  Free Com, Cost Com) and Monthly Entry still show those rows. On Page 2
  they carry money (₹0.60 / ₹2.50 a piece) into TOTAL, the remittance
  reconciliation and EXCESS. On Monthly Entry they are where those sales are
  keyed. Removing them there is the office's call.

### The PV names the shop's own Bill Clerk and Packer

Office, 2026-10-06 (`verify:pv-quarter` §11).
- **The bug**: the PV header printed **the signed-in person's name** as the
  Bill Clerk (`user.fullName`). An administrator's preview read "NAME OF THE
  BILL CLERK : Administrator" for every shop.
- **Now** `shopStaffNames(users, crsId)` (staffAssignment.ts) chooses, by
  the same rule as the statements (`getUsersForCRS`, 06-users.js):
  - only the selected shop's active `BC` and `Packer`, by `users.crs_id` and
    `users.role`;
  - BILL CLERK first, then P.K.R, in the same header cell;
  - a vacant post is left out;
  - a shop with neither keeps "NAME OF THE BILL CLERK : ____________" for a
    hand-written name;
  - a Packer-only shop signs "SIGNATURE OF P.K.R WITH SEAL".
- The Reports page re-reads the roster (`crsData.reloadUsers`) whenever a PV
  is opened or the shop changes. A post changed on the Users screen, in this
  tab or another, is what the next preview and print say.
- The statements already did this on the server: `loadStatementEngine` reads
  the users table on every render (43-staff-posts.js). They are unchanged.
- **Live roster, read only, all 30 shops**: each PV names only that shop's
  active staff, never the administrator. For example CRS 23 BC Saravanan
  (no Packer on the roster), CRS 7 Mathavi / Balaji, CRS 5 P.K.R
  Ramamoorthy, CRS 2 the ruled blank.
- **Localhost**: Automatic PV as the administrator for CRS 23, 7, 20, 5, 19
  and 2. CRS 7 printed on one Legal page with both names. Its posts were
  then swapped in the roster, and after a change of shop the PV followed.

### Each quarter's PV has its own officers

Office, 2026-12-30 (`pvOfficer.ts`, `npm run verify:pv-officer`).
- **The fault**: `__pvOfficers` held ONE list for every PV, so keying a new
  quarter's order would have renamed the officer on PVs already made.
- **Now** a quarter ending December 2026 or later keeps its officers and
  dates under `quarters['2026-12']` (its last month). The original list still
  serves every earlier PV and the yearly PV, unchanged. PV Officers has a
  year and quarter choice; Reports picks the PV's own (`officersFor`).
- A quarter not keyed yet has the same shop groups and a blank officer line,
  never last quarter's name.
- October – December 2026 was keyed from the office's order. Its visit dates
  are blank (the order gives none). The order's AADS I / II are not CRS shops
  and are not in the app.

### The PV's bag columns are carried bags, never kgs ÷ pack

Office, 2026-10-06 (`pvQuarter.ts` `periodBags` / `pvPeriodBags`,
`verify:pv-quarter` §9).
- **The bug**: CRS 20's PV printed its bag columns as kgs ÷ pack, so its
  Balance said 71 where Page 2 says 72 (PHH FRK 3585 kg). AAY FRK 12 vs
  13, AAY 0 vs 1, Wheat 11 vs 12 and CYL 11 vs 12 were wrong the same way.
- **Now** each month brings its own bag counts:
  - an uploaded PAGE2: the BAGS it prints (`Flow.bags`; a blank bag cell is
    0, a blank Closing is Total − Sales, pieces rows are their counts);
  - the system's month and the automatic PV: Monthly Sales' own
    (`bagChain.monthBags`, carried from last month).
- **The period**: Opening = the first month's; Receipt added up; Closing =
  the LAST month's, which is what Page 2 shows now; Total = Opening +
  Receipt; Issues = Total − Closing.
  - Issues is the one derived figure. When the months chain, it equals the
    Sales bags added up. When they don't (an Opening bag typed over the
    carry), the difference lands there and nowhere else: never in Receipt,
    and **never in the kgs**.
- The C.Box / Poly rows of an uploaded month that take the GUNNY sheet
  (§8) carry those pieces as their bags. Police lines print no bags, as
  before.
- **Read only, 2026-10-06, 20 shops, 300 rows**: the automatic PV's
  Closing bags equal Page 2 as the server prints it, and every row
  balances.
  - Every Gunny Receipt (SS / POLY / C.BOX) equals an independent sum of
    Monthly Sales' Sales bags by pack, with the Receipt-page switch (CRS 5
    is now 230 / 28 / 62 from its current sales).
  - Police BRA counts into SS. Police sugar / wheat / dhall / palm have no
    bag box on Monthly Sales (`NO_GUNNY`, 2026-09-30) and are not counted;
    no live police sale fills a pack.
- **Localhost** (CRS 20):
  - The Manual PV from the office's nine PDFs and the Automatic PV both
    show Balance bags = Page 2 on all 12 rows, with the kgs untouched.
  - BRA Sales bags 100 → 101 on Monthly Sales, saved, gave: Closing 54 → 53
    at once; Gunny SS Receipt 426 → 427; the PV's BRA Balance 53 and Gunny
    SS 874 + 427 = 1301 − 1000 = 301.

### PV-only corrections (Gunny rows, commodity bags)

Office, 2026-10-06 (`src/lib/engine/pvCorrections.ts`, `npm run
verify:pv-gunny` §7).
- **What**: figures the office sets for ONE shop's ONE PV, printed on that
  PV and nowhere else.
  - Keyed by the shop and the PV's first and last month.
  - `PV_GUNNY_CORRECTIONS` covers Gunny rows. `PV_BAG_CORRECTIONS` covers a
    commodity's BAG columns only; its kgs are never touched.
  - A row is corrected in one of two ways:
    - **SET** the PERIOD's Receipt / Issues / C.B as that PV prints them;
      Opening = C.B − Receipt + Issues.
    - **ADD** bags to what the PV shows (a police line shows 0); Opening is
      kept.
  - Either way TOTAL = OPENING + RECEIPT and CB = TOTAL − SALES hold.
  - A third kind, **SHORTAGE BAGS** (`{ shortageBags }`), sets only the
    "Shortage during the period" bag cell (otherwise the shortage kgs ÷
    pack, `PvCommRow.shortageBags`). Every other bag cell and every kgs
    cell, the shortage kgs included, is kept.
  - A police line prints bags only when a correction set them
    (`bagsFixed`, pvStatement.ts). Every other police line prints 0, as
    always.
- **Which PV**: each correction says `applies: 'manual' | 'both'`.
  - `'manual'` — the Manual 3-Month PV only: figures read off that PV,
    where the Opening is the first uploaded month's and Receipt / Issues add
    up three months. The Automatic PV of the same period holds only the
    months keyed in the system, so they would contradict its own (CRS 7
    Wheat would print bags 16 / 73 beside September-only kgs 715 / 1391).
  - `'both'` — the Manual and the Automatic PV.
  - Applied on Reports for both PVs (`pvCommMapWithCorrection`,
    `pvGunnyWithCorrection`, each told which PV it is), so Preview, Print
    and Download PDF (one markup) carry them.
- **What it never touches**:
  - Monthly / Daily Sales, Gunny Stock Management, the Receipt Register,
    the DSS and the statements;
  - the 3-Month PV's month-to-month chain check (pvQuarter.ts);
  - the database: nothing is written.
- **CRS 23, October – December 2026 PV, Manual and Automatic** (office,
  2027-01-02): Wheat bags 8 + 82 = 90 − 79 = 11 → 8 + 81 = 89 − 78 = 11. Kgs
  and the Gunny section (50 KG SS Receipt 792) unchanged.
- **CRS 10, October – December 2026 PV, Manual and Automatic** (office,
  2027-01-02): AAY Rice bags 0 + 68 = 68 − 49 = 19 → 0 + 49 = 49 − 30 = 19. Kgs
  and Gunny unchanged. The cause is in the data, left as it is: November's AAY
  Receipt bags are typed 30 on Monthly Sales for 541 kg (11 bags).
- **CRS 12, October – December 2026 PV, Manual and Automatic** (office,
  2027-01-02): Wheat bags 21 + 72 = 93 − 60 = 33 → 21 + 73 = 94 − 61 = 33. Kgs
  and Gunny unchanged.
- **CRS 20, October – December 2026 PV, Manual and Automatic** (office,
  2027-01-02): AAY Sugar bags 0 + 2 = 2 − 2 = 0 → 0 + 3 = 3 − 3 = 0. Kgs and
  Gunny unchanged.
- **The other corrections, all on the July – September 2026 PV**:

  | Shop | PV | Row | Was | On the PV |
  | --- | --- | --- | --- | --- |
  | CRS 9 | Manual | POLYTHENE (R / I / CB) | 46 / 35 / 11 | 49 / 38 / 11 (Opening 0) |
  | CRS 9 | Manual | C.BOX (R / I / CB) | 144 / 144 / 0 | 145 / 145 / 0 |
  | CRS 9 | Manual | 50 KG SS | | unchanged |
  | CRS 7 | Manual | Wheat BAGS (O + R = T − I = CB) | 16 + 74 = 90 − 69 = 21 | 16 + 73 = 89 − 68 = 21 |
  | CRS 11 | Manual + Automatic | BRA Rice (Police) BAGS | 0 + 0 = 0 − 0 = 0 | 0 + 1 = 1 − 1 = 0 |
  | CRS 14 | Manual | Wheat BAGS (O + R = T − I = CB) | 47 + 52 = 99 − 57 = 42 | 47 + 78 = 125 − 83 = 42 (Receipt / Issues +26) |
  | CRS 30 | Manual + Automatic | BRA Rice (Police) BAGS | 0 + 0 = 0 − 0 = 0 | 0 + 1 = 1 − 1 = 0 |
  | CRS 10 | Manual | BRA Rice (Police) BAGS | 0 + 2 = 2 − 2 = 0 (Monthly Sales' own) | 0 + 5 = 5 − 5 = 0 (SET to 5 — "only 5", not 2 + 5) |
  | CRS 10 | Manual | BRA Rice BAGS | 0 + 251 = 251 − 251 = 0 | 0 + 259 = 259 − 259 = 0 (kgs 0 + 12557 − 12557 = 0 unchanged) |
  | CRS 10 | Manual | POLYTHENE (O + R = T − I = CB) | 3 + 68 = 71 − 71 = 0 | 3 + 73 = 76 − 76 = 0 |
  | CRS 10 | Manual | C.BOX (O + R = T − I = CB) | 0 + 219 = 219 − 219 = 0 | 0 + 221 = 221 − 221 = 0 (50 KG SS unchanged) |
  | CRS 15 | Manual | PHH BRA Rice BAGS (O + R = T − I = CB) | 0 + 186 = 186 − 173 = 13 | 0 + 178 = 178 − 165 = 13 (kgs 0 + 9305 − 8689.970 = 615.030 unchanged) |
  | CRS 15 | Manual | Palm Oil BAGS (O + R = T − I = CB) | 54 + 189 = 243 − 213 = 30 | 54 + 190 = 244 − 214 = 30 (kgs unchanged) |
  | CRS 16 | Manual | BRA Rice BAGS (O + R = T − I = CB) | 15 + 193 = 208 − 174 = 34 | 15 + 191 = 206 − 172 = 34 (kgs 750 + 9665 = 10415 − 8681 = 1734 unchanged) |
  | CRS 24 | Manual | BRA Rice BAGS (O + R = T − I = CB) | 0 + 156 = 156 − 123 = 33 | 0 + 155 = 155 − 122 = 33 (kgs 0 + 7844 = 7844 − 6188.586 = 1655.414 unchanged) |
  | CRS 17 | Manual | BRA Rice (Police) BAGS | 0 + 0 = 0 − 0 = 0 | 0 + 3 = 3 − 2 = 1 (kgs 21.590 + 287 = 308.590 − 264.016 = 44.574 unchanged) |
  | CRS 17 | Manual | C.BOX (O + R = T − I = CB) | 0 + 256 = 256 − 256 = 0 | 0 + 257 = 257 − 257 = 0 (office: first 127, then 257 the same day; 50 KG SS, POLYTHENE unchanged) |
  | CRS 25 | Manual | Palm Oil "Shortage during the period" BAGS | 1 (10 L ÷ 10) | 0 — shortage kgs 10 and every other cell unchanged |
  | CRS 27 | Manual | BRA Rice (Police) BAGS | 0 + 0 = 0 − 0 = 0 | 0 + 2 = 2 − 1 = 1 (kgs 26 + 144 = 170 − 126 = 44 unchanged; other police lines unchanged) |
  | CRS 23 | Manual | PHH BRA Rice BAGS (O + R = T − I = CB) | 0 + 86.3 = 86.3 − 83.3 = 3 (the July PDF prints 38.3 = 1915 kg ÷ 50) | 0 + 86 = 86 − 83 = 3 (kgs 0 + 4361 − 4185 = 176 unchanged) |
  | CRS 5 | Manual | Palm Oil "Shortage during the period" BAGS | 1 (13 L ÷ 10) | 0 — shortage kgs 13 and every other cell unchanged |
  | CRS 10 | — | OAP FRK KGS | 0 + 2 = 2 − 0 = 2 | a PV-only override at first, then the real 2 kg sale recorded (below) — no override now |

  - CRS 7's Wheat kgs (816 / 3716 / 4532 / 3465 / 1067) are unchanged.
  - CRS 14's Wheat kgs (2344 / 3887 / 6231 / 4141 / 2090) are unchanged, and so is BRA Rice (65 / 529 / 594 / 553 / 41 bags). The office first asked for BRA and corrected that to Wheat the same day.
  - CRS 11's police BRA kgs are unchanged: 2 / 54 / 56 / 54 / 2 on the
    Manual PV. On the Automatic PV they are September's alone, 2 / 18 / 20
    / 18 / 2, beside the same 1 bag (the office chose both PVs).
- **A Gunny note reworded on one PV** (`PV_NOTE_CORRECTIONS`,
  `pvNotesWithCorrection`; office, 2026-10-07).
  - CRS 10's July and August GUNNY PDFs say "POLICE BRA 3 CONSIDER AS POLY".
    With Police BRA SET to 5 bags on that PV, the office asked for the note
    to say 5.
  - So CRS 10's July – September 2026 Manual PV prints "POLICE BRA 5
    CONSIDER AS POLY" in its NOTE row, on Preview, Print and Download PDF.
  - The match is the whole note, ignoring case and spacing. Any other note
    prints as read.
  - The uploaded PDFs, the Automatic PV, other periods and other shops are
    unchanged.
- **A police line printing its OWN bags** (`PV_POLICE_OWN_BAGS`,
  `pvPoliceOwnBags`; office, 2026-10-07).
  - A police line prints 0 bags on every PV. For a shop named in this
    list, the listed lines print the bag counts Monthly Sales shows for
    them (`pvPeriodBags(…, 'b')`) on every PV of that shop, Manual and
    Automatic.
  - Not a correction: the figures are the stored ones, and a PV correction
    still adds on top.
  - **CRS 10 Police BRA**: September Receipt 2 bags of 143 kg, Sales 2 of
    142.5, so the PV prints 0 / 2 / 2 / 2 / 0 bags.
  - **CRS 17 Police BRA** (office, 2027-01-02), only on a PV that starts in
    October 2026 or later (`from`): October – December prints 1 + 4 = 5 − 5 =
    0 bags. Its earlier PVs and the year 2026-27 are unchanged.
  - **CRS 27 Police BRA** (office, 2027-01-02), the same way from October 2026:
    October – December prints 1 + 2 = 3 − 2 = 1 bag.
  - On the Manual PV the bags are the system months' only: the office's
    police PDFs carry no bags, so July / August add none.
  - The statements print police lines in kgs only (CRS Police, RBI, COLL),
    so nothing there changes.
  - The other police lines and every other shop print 0, as before.
- **Checked on localhost, fresh read-only copy of live data**:
  - CRS 7, with the office's July / August PDFs (`Downloads/PV`) and
    September from the system: the Manual PV generates, and Preview and the
    Download PDF markup print Wheat as above. The Automatic PV still prints
    September's 14 / 27 / 41 / 20 / 21.
  - CRS 14, with the office's July / August PDFs and September from the system: the Manual PV generates, and Preview and the Download PDF markup print Wheat 47 / 78 / 125 / 83 / 42. The Automatic PV prints September's own 48 / 26 / 74 / 32 / 42.
  - CRS 30, with the office's July / August PAGE2, GUNNY and POLICE PDFs: the Manual PV and its Download PDF markup print BRA Rice (Police) 0 / 1 / 1 / 1 / 0 bags beside kgs 25 / 110 / 135 / 96.500 / 38.500. The Automatic PV prints the same bags beside September's 25 / 45 / 70 / 31.500 / 38.500. The other police lines print 0 (office, 2026-10-07).
  - CRS 11 Automatic PV: BRA Rice (Police) 0 / 1 / 1 / 1 / 0 bags, and the
    Download PDF markup is the same. The four other police lines print 0
    bags, as does CRS 10's police BRA.
  - CRS 11's Manual PV does not generate until its 0.42 kg B.RICE Opening is
    settled (see "CRS 11's July / August PDFs"); the Manual path is covered
    by §7.
  - Monthly Sales is unchanged, and 0 writes.


### The automatic PV prints Shortage, Excess and Transfer

Sweep of live data, 2026-12-25 (`pvAggregatePeriod`, `verify:pv-quarter` §12).
- **The fault**: the Automatic PV left the inspection figures out, so its
  Balance stated a shortage as stock still held. CRS 8 Oct–Dec BRA printed 35
  where Monthly Sales closes at 0; CRS 5 Sugar printed 763.644 for 755.644.
  Its Balance also disagreed with the next quarter's Opening (12 rows). The
  Manual PV was right.
- **Now** it follows the Manual PV's arithmetic: TOTAL = Opening + Receipt +
  Transfer + Excess; Balance = TOTAL − Issues − Shortage, each in its own
  column. A row with no adjustment leaves those cells blank, as before.
- **Only for periods ending October 2026 or later** (`PV_ADJUSTMENTS_FROM`).
  The office's instruction, 2026-12-25: no value of a PV already made may
  change, Manual or Automatic. So Jul–Sep 2026 still prints without the
  shortage (CRS 5, 10, 14, 23, 25, 27). The year 2026-27 states it.
- A month keyed by month after one keyed by day keeps its own sales: the
  "are there day sheets?" test is per month.
- **Printing**: a commodity outside the shop's list prints by its master name
  (CRS 20's OAP FRK printed `OAP_FRK`), and not at all when it holds nothing.
  Whole numbers never print as `713.000`. Officer and shop names are escaped.
- **Live, read only**, Oct–Dec and the year, every shop: every
  Balance equals Monthly Sales and carries into the next quarter, except CRS 9
  Police BRA (closes September at 0, opens October at 1 by an administrator's
  Opening correction).

### The automatic PV's Gunny is Gunny Stock Management's

Office, 2026-10-01 (`pvQuarter.ts` `pvPeriodGunny`, `npm run
verify:pv-gunny`).
- **The bug**: the Quarterly / Yearly PV (Automatic) printed the RAW stored
  `meGunnyStore` record of the period's FIRST month. July–September has no
  July record, so every Gunny figure printed 0, for every shop, while Gunny
  Stock Management showed September's (CRS 1: SS 569 + 206 = 775 − 525 =
  250).
- **Now**: each month of the period is worked out as the Gunny Stock screen
  works it, by `gunnyRowFor` on the month's Monthly Sales bag counts,
  exactly as the 3-Month PV's current month always was. The code lives in
  one function, `gunnyOfMonth`, used by both PVs. It is read from the stores
  when the PV is built, never from a stored copy as such.
- **The period is put together like the commodity rows**:
  - Opening is the first month that has data (a published month or a
    Gunny record), so empty leading months don't zero it.
  - Receipt and Issues are added up over the months.
  - Total = Opening + Receipt; Closing = Total − Issues.
  - For one month that is the screen's row exactly. Over two, it is the
    first month's Opening and the last month's Closing (CB → OB holds).
- **Read only, 2026-10-01**: all 21 shops with Gunny figures, 63 non-zero
  rows. The July–September PV equals the Gunny Stock screen and the stored
  record, figure for figure, printed on the sheet. The full-year PV equals
  them too.
  - CRS 12's September POLY (−2) and C.BOX (−1) close below 0 on the screen
    too: more issued than held.
- **Localhost, live copy**: Reports → Quarterly PV → Jul – Aug – Sep for CRS
  1, 5 and 23 matched the Gunny screen on all three items.
  - Then CRS 1's SS Opening was typed 569 → 570 on Gunny Stock Management
    and saved (tick after the database).
  - The PV then read 570 + 206 = 776 − 525 = 251, and Print printed that
    area.
- The layout and the commodity rows are unchanged.

### The PV sheet: Annexure-I on A4 or Legal paper

`buildPVTable` (`pvStatement.ts`), for both the automatic and the 3-month PV
(office, 2026-09-28). `npm run verify:pv-quarter` §5.

- **The format is the office's own**: `CRS 19 PV STATEMENT.xlsx`, sheet
  "30.09.23" (Annexure-I) — **38 columns** (B:AM), headed as rows 9–12 there,
  the number row one number per heading (1–18; TRANSFER and TOTAL carry
  none). The old sheet had 36 columns under title rows spanning 39 and a
  number row running to 38, so the numbers and section rows stuck out past
  the commodity rows — it had lost "Shortage during the year" and the PV
  result's Excess / Shortage pair.
- **A4 or Legal landscape, one page, filled** (office, 2026-10-06; it was
  Legal only — the workbook's `paperSize="5"`, 12 / 18 mm margins). An A4
  printer shrank that Legal sheet onto A4: 5.3 pt type with wide margins and
  blank space round it.
  - **Choosing the paper**: a Paper choice (A4 default, Legal) beside 🖨️
    Print PV Statement, remembered in this browser. `@page{size:A4
    landscape|legal landscape;margin:6mm}` — the printer's safe minimum.
  - **Filling it** (`pvFit.ts` `fitPvSheet`): the table is laid out narrower
    and the sheet zoomed back out to the full printable width. Type, padding,
    rows and borders all grow by one factor — the largest that keeps it
    inside the page height with no cell cut — with 2 % in hand, because paper
    sets text a hair wider than the screen.
    - Height still left goes into the commodity rows (≤ 6 px each side).
    - It runs after every render, on a paper change, on Print and on
      `beforeprint`.
    - Cell side padding is 0.5 px; the figures are centred.
  - Measured, CRS 20 (preview = print, the same DOM):

    | | Scale | Title | Figures / commodity | Margins |
    | --- | --- | --- | --- | --- |
    | A4 | ×1.01 | 11.4 pt | 6.5 pt | text 7 → 289 mm of 297, signatures at 196 of 210 mm |
    | Legal | ×1.16 | 13.1 pt | 7.4 pt | |

    A4 is bound by width as much as height: 38 columns of 9-figure kilos in
    285 mm.
  - The title reads **TAMIL NADU CIVIL SUPPLIES CORPORATION – MADURAI REGION**
    at 15 px (before the fit).
  - **NOTE is as tall as its notes**: no fixed height. One note stays on the
    NOTE line; several are numbered, one a line.
- **ONE SHEET, ALWAYS** (office, 2026-10-06, `verify:pv-quarter` §5,
  `verify:pv-pdf` §3).
  - **The fault**: the office's Chrome print AND the downloaded PDF (Vercel's
    Linux Chrome) put the NOTE, certificate and signatures on a SECOND sheet
    under a repeated heading — with room left on the first. It never
    happened in Chrome here, at any screen scaling.
  - **The cause**: the sheet was enlarged with CSS `zoom`, which a print
    lays out afresh, and Chrome versions paginate a zoomed table (and its
    repeating `<thead>` / `<tfoot>`) differently.
  - **The fix**:
    - **The scale is a `transform`** (`pvFit.ts`), never `zoom`. A transform
      is painted, not laid out again, so the paper is exactly the screen.
    - **In print the page is ONE box** of the printable size (1 mm spare)
      that clips. The heading and footer print as ordinary rows
      (`display:table-row-group`), so nothing can repeat or be carried
      over, and no row breaks.
    - **The server** (`pvSheetToPdf`) fits the sheet in PRINT media and
      counts the PDF's pages (`pdfPageCount`). If it is ever more than one,
      it shrinks the sheet 4 % and draws again (up to 6 times). It embeds
      Liberation Sans as Arial (pdf.js's standard font, OFL, same widths),
      so Vercel measures text as an office PC does; the font is shipped with
      the route (`outputFileTracingIncludes`).
  - **Checked**:
    - a print laid out ~20 % taller than the screen measured is still one
      sheet (A4 and Legal);
    - a 40-line NOTE downloads as one page with every line and both
      signatures;
    - the page counter agrees with pdf.js.
  - **Tamil on the server's PDFs** (office, 2026-10-06, `pdfFonts.ts`).
    - Vercel's Chrome has no Tamil font: the downloaded PV read "NAME OF
      THE CRS : 20 —" with no shop name, and CRS 29's Tamil commodity names
      were missing from statement PDFs.
    - **Noto Sans Tamil** (`@fontsource/noto-sans-tamil`, SIL OFL,
      regular / bold woff2, ~15 KB each) now travels with every server PDF —
      the PV (`pvSheetToPdf`) and the statements (`htmlToPdf`) — as data.
      It is registered for Tamil characters only (`unicode-range`) under
      every family the sheets name: Arial, Calibri, Carlito, Latha, Nirmala
      UI and Arial Unicode MS.
    - English letters keep the machine's own faces under the same names:
      `local()` by full and PostScript name, regular / bold / italic. The PV
      is the exception: its Arial is Liberation Sans (the same widths).
    - Shipped with both PDF routes (`outputFileTracingIncludes`).
    - **The proof is the embedded font** (`verify:pv-pdf`), since this PC
      has its own Tamil fonts. The PV's Tamil name and a statement's
      "புழுங்கல் அரிசி / சீனி / மொத்தம்" are drawn in NotoSansTamil, never
      Nirmala UI or Latha, and English stays Calibri / Calibri-Bold /
      Calibri-Italic.
    - A PDF's text layer splits Tamil syllables, so the text is compared by
      its consonants.
- **Laid out in millimetres, never against the window**: on screen the sheet
  is the chosen page (its scroller scrolls on a narrow window); in print the
  same table at the same width. The old one was a `min-width:1400px` screen
  table, squeezed onto A4. Columns keep fixed shares (`PV_COL_MM`): kgs
  columns hold a 9-figure quantity; the columns the officer fills by hand
  are narrower. Every commodity there is, at the widest figures, fits one
  page on both papers with no cell cut (`verify:pv-quarter` §5 prints both).
- **Where each figure prints** (as the office's PDFs place them): Opening →
  8 "Physical"; Receipt 10; TRANSFER (net, in +); TOTAL = Opening + Receipt +
  Transfer + Excess; Issues 11 (sales); **Shortage → 12 "Shortage during the
  period", red**; Balance 14 = TOTAL − Issues − Shortage (the Closing);
  **Excess → 17 "Excess" (Physical Verification), green**. The form has no
  Excess column before TOTAL, so 17 is the only Excess on it — an assumption
  to confirm with the office. Colour only when the printed figure is not zero
  (15 kg is 0 bags: that 0 stays black). By Counting / By 100 % stay blank
  for the officer.
- Checked on live data (read only), 2026-09-28: CRS 1's July and August PDFs
  add up for all 24 commodities and carry July → August; September adds up
  for all 30 shops; the printed cells read back as OB + Rec + Tr + Ex = TOTAL
  and TOTAL − Issues − Short = Balance on every row.

## Tools

```
npm run dev                 regenerates the statement modules, then next dev
npm run build:stmt          regenerate src/generated/*-legacy.js from src/legacy
npm run verify:statements    306 golden statements, byte-for-byte
npm run verify:rollup        roll-up at dev vs working tree, every live month + two-mode rules
npm run verify:crs29-rice    CRS 29 Free/Cost Rice: entry rules, server guard, C RICE mapping
npm run verify:crs29-sales   CRS 29 Sales Report against the office's own PDF: figures, headings, geometry
npm run verify:save-success  save-success tick: wording, one press one popup, and that it waits for the database
npm run verify:remittance-admin  remittance: what a shop user may change, what an admin may, and that a correction never duplicates
npm run verify:month-close   month-close needs Card Details and Allotment SAVED for that month (not merely filled)
npm run verify:statement-export  PDF sheets and one-worksheet-per-statement Excel, over all 306 goldens
npm run verify:receipt-rows  Receipt statement: a row per receipt, none reserved, none dropped
npm run verify:gunny-rows    Gunny statement: three rows, no spare line, every figure in one column
npm run verify:page1-card-allot  CRS Page 1: saved card counts by id + total, saved allotment only (never receipts), per shop and month
npm run verify:pv-gunny        the automatic PV's Gunny = Gunny Stock Management (gunnyRowFor) per month; first-month Opening, Receipt / Issues added; latest saved data
npm run verify:pv-quarter      3-month PV: office PDFs read by position, July → August → September chain, police/notes, dev parity
npm run verify:pv-pdf          PV download: what /api/pv/pdf draws (refusals), file names, server PDFs on A4 and Legal (one page, filled, no network)
npm run verify:pv-uploads      Manual PV uploads saved per CRS + month: save / list / read back, Replace = one active set, duplicates, refusals, shop isolation, screen wiring
npm run verify:coll-advance    COLL: an Advance receipt stays out of the closing balance and prints in the ADVANCE table
npm run verify:dss-rates       DSS prices sales at the saved Commodity Master rate, in the preview, the print and the .xlsx
npm run verify:dss-totals      DSS TOTAL row carries the money alone; the C A/C line is the money banked
npm run verify:dss-sales-only  DSS C.Box / Poly print Sales only: no sale → blank, 5 → 5 and its amount, 0 / receipt / inspection / negative → blank, other rows unchanged
npm run verify:payment-mgmt     Payment Management: rupee parsing, one per shop-month, partial payments 350 → 200 → 150 → 0, corrections / voids kept, reminders to that shop only, OK changes no money, shop isolation, UPI links, media sniffing and byte ranges, the Payments-screen wiring
npm run verify:gunny-sales     C.Box/Poly sales are the Gunny Issues; the gunny figures are admin-only, server-enforced
npm run verify:gunny-save      Gunny Stock Save: same write as the month-close, passes rule 5 as a shop user, validation, tick after the database
npm run verify:remittance-save  Monthly Remittance Save: Daily Entry's rule per hand-keyed row, one record per day, statement reads it, tick after the database
npm run verify:date-format      dates on screen are DD-MM-YYYY: DateField for every date box, day-first parsing, stored dates untouched
npm run verify:opening-correction  Daily Entry asks an administrator before saving an Opening that differs from the carry
npm run verify:remit-total       every statement's remittance (Page 2, Cost Com, Sale Tax, CRS 29) = the Remittance sheet TOTAL, never a total
npm run verify:reconcile        Expected (POS + TEA/SALT + Police + C.Box/Poly) vs remittance: one Excess on Page 2 / Cost Com / Sale Tax, the mismatch popup
npm run verify:gunny-sync       Gunny Save → Monthly Sales + last-day Daily Entry: created / updated / waiting / projection, no duplicates, next month's OB
npm run verify:daily-bags       a "from Daily" row's typed bag counts: saved, kept by every republish and by Gunny Save, logged
npm run verify:oap-statement    Reports OAP / APS / ANP: shops with an entry only, Monthly Sales figures, family from the master, one A4 landscape page per shop
npm run verify:pdf-parts        a PDF fetched in 40 KB pieces over a line that stops big answers: one file, only the failed piece again, its owner only, Storage failing
npm run verify:admin-clear      the real save and clear routes: an administrator's clear asks nobody, staff still need approval, only changed records are written, with and without 0009; the notification test's way back
npm run verify:carry-forward    previous month Closing → this month Opening on Monthly Entry, for administrators too; chain, then last month published
npm run verify:reminders        entry reminder agent: what is pending, holidays, once per person per time, retries, admin switches, delivered vs read, keys
npm run verify:commodity-scope  Commodity Master scope: All Shops / one shop, Order position, server read filter, admin-only master, keying guard, a shop's own commodity on its statements / PV / Receipt
npm run verify:page2-fill       CRS Page 2 and B6 fill their A4 landscape page: one page, larger type, nothing clipped (worst case), CRS 29 too, builders untouched
npm run verify:receipt-edit     Receipt Register Edit (admin): shop, date, type, Receipt No., every line; in place with history; stock / months / COLL / statements follow; shop staff refused
npm run verify:receipt-date     Receipt Register Edit Date (admin): in place, both dates republished, chain / months / DSS / statements follow, activity row, shop staff refused
npm run verify:bag-carry        bags carry: last month's Closing bags = this month's Opening, typed Opening wins, first month unchanged, statements via ctx.bagOpening
npm run verify:bag-counts       Page 2 / Free Com / Cost Com / B6 print Monthly Sales' bag counts: saved counts, 52→53→54→52, OB + RC = TOT, TOT − SAL = CB
npm run verify:gunny-receipt    Gunny Receipt = Monthly Sales' bag counts (never typed): each commodity's pack and size, CRS 5's 227 / 28, the Receipt-page switch, day vs month once, refresh, next month's OB, rule 5, statement parity
npm run verify:print-layout    a screen that prints, prints one area — not the sidebar, the topbar and a clipped page
npm run verify:print-pdf       prints the real document with headless Chrome and reads the PAGE SIZES out of the PDF
npm run verify:sign-in         an accepted sign-in opens the app or says why (cookie not kept); --base=… runs it in Chrome
npm run verify:entry-dates      Daily Entry Last Entry Date | Total Entry Dates: the rule, saved-not-typed, live data vs an independent count
npm run verify:card-jump        Dashboard → Card Details & Allotment: the jump hand-off and its wiring
npm run verify:card-inputs      Card Details & Allotment boxes: typed value kept, no wheel stepping, Enter down the column
node tools/render-section.mjs <sectionId> <outDir>   render one section for every shop, to diff a builder change
node tools/dump-golden-stores.mjs   refresh public/golden-stores.json first
node tools/import-monthly-xlsx.mjs <folder> [--skip=29] [--write]
node tools/seed-masters.mjs
node tools/backup-crs-state.mjs
```

`verify:statements` needs `public/golden-stores.json`, which is gitignored live
data — run `dump-golden-stores.mjs` (needs `.env.local`) or it dies with ENOENT.

The Excel importer maps columns **by header name, never by position**. Not a
style preference: the 22 monthly workbooks have **13 distinct column layouts**,
differing in how many adjustment columns (`EXCESS` / `SHORTAGE` / `TRANSFER` /
`C.S`) sit between RECEIPT and TOTAL. A positional importer silently shifted 13
of 22 shops' figures. Sheet names vary too (`CRS PAGE2`, `CRS PAGE2 `,
`CRS PAGE2 - 2`), so sheets are matched by normalised prefix.

## Gotchas that have already bitten

- **Write to `meManualStore`, not just `monthlyStore`.**
  `rebuildMonthlyFromDaily()` regenerates `monthlyStore` from the daily rollup
  plus `meManualStore` whenever Monthly Entry opens. Data written only to
  `monthlyStore` disappears on first view.
- **Never verify using the assumption under test.** An import was once
  "verified" by re-reading the sheets with the same hardcoded column indices —
  it proved the code agreed with itself while 13 shops were wrong. Verify by an
  independent route, and check arithmetic that does not depend on your mapping:
  `open + receipt ± adjustments = total`, `total − sales − cs = close`.
- **Test from a signed-out state.** A leftover session cookie once made a broken
  two-step login look fine.
- **Adjustment signs**: `inspNet()` computes `excess − shortage +
  transferDelta(transfer)`, and `TRANSFER_IS_OUTWARD = true`, so a positive
  transfer subtracts. Store shortages as positive magnitudes. Shortage does not
  apply to Section B (police) commodities.
- **`src/generated/*-legacy.js` are build output.** Their header says DO NOT
  EDIT and means it — `predev`/`prebuild` overwrite them. Edit `src/legacy/`.
- Statement layout arrays in `12-statement-builders.js` are **form templates, not
  data**. Leave them in code — a bad database row there produces malformed
  statutory paperwork with no diff and no review.

## Deploy checklist

- Set all four env vars in Vercel (`.env.local` is local only)
- Vercel → Functions region **Mumbai (`bom1`)** — users are in Tamil Nadu, and
  the default `iad1` round-trips every request through Virginia. Now pinned in
  `vercel.json` (`"regions": ["bom1"]`) — it was never set in the dashboard: on
  2026-09-22 the live site's `X-Vercel-Id` read `bom1::iad1`, every function in
  Virginia, and a CRS 17 sign-in on a phone sat on "Connecting…" until the clerk
  closed the tab
- Run any new migration against the live database as an explicit step —
  `0004_payments.sql` included, or the Payments screen 503s and every download
  silently stays free
- `0009_fast_saves.sql`: without it saves work but stay slow
- `0005_notifications.sql`, then `0007_notification_dedupe.sql`, too. Unlike 0004 nothing breaks without it — every
  approval proceeds and notifications are silently skipped — which is exactly
  why it is easy to forget: the bell just stays at zero forever
- Entry reminders: install the schedule once from the live Reminder Agent page,
  or none is ever sent (the page says so in red)
- Supabase free tier **pauses after 7 days idle and has no backups** — upgrade
  before real users depend on it

Backups live in `backups/`, gitignored because they contain staff names and
phone numbers.

## Which shops have police ration

`__crsMaster[].police` (live) — CRS 1, 5, 9, 10, 11, **12**, 15, 17, 19, 20, 23, 24,
27, 28, 30 as of 2026-09-22, when the office assigned CRS 12 police ration. It
is read by the CRS Master screen, the dashboard shop card ("Had Police") and
the COLL statement's POLICE block (`d.hasPolice`); Daily and Monthly Entry show
Section B and the CRS Police statement is offered for every shop regardless.

The CRS Master screen shows the flag but cannot change it. Use
`node tools/set-crs-police.mjs --crs=N --on|--off` (dry run) then `--write`:
one field of one shop, the row backed up to `backups/` first, written under
its version. The compiled default in `23-crs-master.js` is the seed only —
keep it in step so a re-seed cannot undo the office's change.

## Open items

- Five staff are `bc:` in `CRS_MASTER` but `Packer` in the users table
  (CRS 5, 8, 19, 28, 29). Statements now follow the users table and print them
  as P.K.R (2026-09-21); the master's column itself is unchanged.
- Everyone shares the password `pds123`; the audit trail's `updated_by` proves
  little until that changes.
