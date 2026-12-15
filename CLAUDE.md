# Primos Maternos Store — Claude Notes

## What this is
E-commerce site for Saxon Enterprises (dba Primos Maternos) selling
Our Lady of Guadalupe canvas products. Next.js 16 + Postgres + Stripe
Checkout, deployed to primosmaternos.com behind Caddy.

## Stack mirrors trading-signals
Same Docker Compose pattern as `/Users/saxon/trading-signals`:
- Postgres 16 in a container, port `127.0.0.1:5434` (5433 is taken by trading-signals)
- Next.js app exposed on `3001` (3000 is taken by trading-signals)
- Deploy via `deploy.sh` → `pm-update` on the server (parallel to `trading-update`)

## Deploy split — the important part

The `deploy.sh` at repo root provisions a fresh host once. Ongoing deploys
run through `pm-update` on the server, which is a **thin wrapper** that
`exec`s `/opt/primos-store/scripts/pm-update.sh`. The real steps travel
with a `git pull`.

This split exists because the previous helper was written once at
provisioning time and silently went stale — a catalog re-seed step added
in `92bc993` never ran on production for weeks. Any new deploy step goes
in `scripts/pm-update.sh` in-repo.

## `app/src/lib/site.ts` is the single source of truth

Anything a machine reads about this business — organization JSON-LD,
return-policy schema, handling times, allowed AI crawlers, canonical
site URL — comes from `site.ts`. Do not hardcode any of that in
individual pages; import from there. Reasons:

- Site URL is used by Stripe return URLs, sitemap, canonicals, and OG
  image absolute paths. One place to change per environment.
- `RETURN_POLICY` and `HANDLING_DAYS` are embedded in every product's
  Offer JSON-LD and stated in prose at `/shipping-and-returns`. If they
  drift, Google flags it. Both read from `site.ts`.
- `AI_CRAWLERS` names OAI, GPT, Perplexity, Claude, Google-Extended
  explicitly in `robots.ts` so a broader later `Disallow` can't lock
  them out by accident.

## Catalog

Eight SKUs, seeded in `db/init.sql`, ranging $57–$324. The authoritative
list with prices is the table in `README.md`. Product descriptions in
the seed are the long form that appears on product pages and in the
Product JSON-LD — they're front-loaded because the first sentence is
what a search snippet shows.

**Changing a price, description, or adding a SKU:** edit the seed block
in `db/init.sql` and push. On the server, `pm-update` reseeds after the
build — the reseed is `psql -v ON_ERROR_STOP=1` so a broken seed fails
loud instead of half-applying.

Locally:
```bash
docker compose exec -T postgres psql -U primos -d primos_store < db/init.sql
```

`docker compose down && up -d` does **not** apply seed changes.
`postgres_data` is a named volume, plain `down` does not remove it, and
Postgres runs `init.sql` only when the data directory is empty. The
reseed silently never happens and the old copy stays live on the store.

The seed uses `ON CONFLICT DO UPDATE` for products and marks any SKU
absent from the list `active = FALSE`, so order history survives a
catalog change.

## Authenticity — do not improvise

Every claim about the image traces back to
[`docs/primos-maternos-image-fidelity.md`](docs/primos-maternos-image-fidelity.md).
The two things the documents actually establish:

1. A Dec 12, 1998 certification signed by Cardinal Norberto Rivera
   Carrera, Archbishop Primate of Mexico, calls a print a *"faithful
   reproduction of the digital archive of the Sacred Original."*
   The digital capture and reproduction were done by DIGITAL COLOR
   S.A. DE C.V.
2. The image (Virgen Peregrina) was blessed by Pope John Paul II on
   Jan 25, 1999.

The site never claims:
- That every canvas is individually certified by the archdiocese today
  (only the 1998 print run was documented)
- That the canvas is manufactured in Mexico (the physical print happens
  in the USA, or occasionally India; see below)
- That *every* canvas is printed in the USA. When the US print partner
  can't meet the handling window, a partner in India prints and ships
  the order direct, without asking the buyer first. So every printing
  claim says "usually", and the full statement (`PRINT_ORIGIN` in
  `site.ts`) is on `/shipping-and-returns` and `/about`
- A blessing by Pope Francis (that was on the earlier site's copy but
  is not documented in the source materials)

The `/authenticity` page states the chain in the language of the
documents. Any page or email that mentions authenticity uses the same
three-part sentence: *image created in Mexico from a scan of the
original tilma · canvas usually printed in the USA · two Mexican certificates
included.*

## SEO / AEO scaffolding

- `sitemap.ts` and `robots.ts` are code, not static files (Next 16 App
  Router route handlers).
- `/llms.txt` (`app/llms.txt/route.ts`) is also code: org facts, policy,
  and handling time from `site.ts`, canvases from the DB, articles from
  `lib/blog.ts`. Only its `PAGES` list is hand-kept — add a new page there
  and in `sitemap.ts` together.
- `pm-update` runs `scripts/indexnow.mjs --all` (in the node:20-alpine image;
  the host has no Node) whenever the pull changed `app/` or `db/`, so Bing
  and other IndexNow engines recrawl. A failure there only warns. By hand:
  `node scripts/indexnow.mjs /path ...` (`--dry-run` to check). Google needs
  Search Console instead.
- `JsonLd.tsx` renders structured data as inline `<script type="application/ld+json">`.
- Layout carries Organization + WebSite schema.
- Every page has an `alternates: { canonical }` in metadata.
- Product pages `generateMetadata` from the DB row (title, description,
  OG image), and render Product + Offer JSON-LD with the shared
  `RETURN_POLICY` and `HANDLING_DAYS` from `site.ts`.
- Blog posts render Article JSON-LD, but deliberately **omit
  `datePublished`** — `post.date` is the date of the events described
  (December 12, 1531 for the apparition), not the publish date. Inventing
  one would be worse than leaving it out.
- `/checkout/success` and `/checkout/cancel` are `robots: { index: false, follow: false }` — they are transaction states, not landing pages.

## Stripe flow
1. Click "Buy now" on a product page → `POST /api/checkout`
2. Server creates a Checkout Session with `price_data` (no Stripe
   Product needed; we are the source of truth)
3. Redirect to Stripe-hosted checkout
4. On success: redirect to `/checkout/success`
5. Stripe fires `checkout.session.completed` → `/api/webhooks/stripe` →
   inserts into `orders` + `order_items`, logs raw event to
   `stripe_events`
6. On a newly inserted order, `lib/mailer.ts` emails an order alert to
   `ORDER_NOTIFY_TO` via the Workspace SMTP relay (IP-allowlisted). Skipped if
   `SMTP_HOST` is unset; a mail failure never fails the webhook.

## Order manager (`/admin/orders`)
PM and eBay orders in one list, with tracking, costs, and who ships each.
Same sign-in as the mailer; every page and action calls `requireAdmin()`.

- Both sources share `orders` (`source` = `pm` | `ebay`); packages are in
  `shipments`. Statuses, fulfillers, and defaults live in `lib/orders.ts`. The
  added columns are idempotent `ALTER`s in `db/init.sql`, applied by the reseed.
- eBay orders are typed in or imported from Seller Hub's orders report
  (`lib/ebayCsv.ts`). They're keyed by eBay order number and re-imports skip existing ones.
  eBay buyers never go on the mailer list; eBay sends their shipping notices.
- Default carrier: USPS for a 24x36 rolled sold on PM, FedEx for everything else.
  Ship-by defaults to order date + `HANDLING_DAYS.max` weekdays.
- Tracking belongs to the order. "Write email" copies it to the buyer's contact
  (`@carrier`, `@tracking`) and opens the `shipped-1` template, so a repeat
  buyer's contact only ever holds the latest package.
- Costs: NULL means not entered, 0 means none. Profit needs all three.
- The ship-to address comes from `collected_information.shipping_details`
  (`shippingOf()`). Stripe moved it in API 2025-03-31, and the webhook saved
  blank addresses until December 2026. The Orders page refills those from Stripe.

## Outreach mailer (`/admin/mailer`)
One-at-a-time sends of the prewritten campaign emails, not bulk. Sign in
at `/admin/login` with `ADMIN_PASSWORD` from `.env` (12+ chars; blank
keeps /admin locked). Every page and server action calls `requireAdmin()`.

- Tables `mail_contacts` / `mail_templates` / `mail_sends` live in
  `db/init.sql`. Contact columns other than email are stored in `fields`
  (JSONB) keyed by the lowercased CSV header, and each one is a `@field`
  in templates, the same syntax as `docs/email-campaigns/*.md`.
- Templates are seeded from those .md files: `node scripts/build-mailer-seed.mjs`
  regenerates `db/mailer-seed.sql`, which `pm-update` applies with
  `ON CONFLICT DO NOTHING`. New emails are added; ones edited in the UI are
  never overwritten.
- Contacts come in two ways: CSV import (`/admin/mailer/import`) or one at a
  time at `/admin/mailer/add`, which always offers the `Buyer` segment (for
  buyers added after an order) and opens the new contact ready to send.
- Buyers are added automatically: on a new **live** order the Stripe webhook
  calls `addBuyer()` (`lib/outreach.ts`) — new contacts get segment `Buyer`;
  existing ones keep their segment and values, gaining only blanks,
  `@lastorder`, and an "Order #N" note. Test-mode orders are skipped. The Add
  contact page has a button that backfills buyers from earlier live orders
  (`cs_live_` sessions); it's idempotent.
- A send is refused if any `@field` has no value for that contact. When a loaded draft is missing
  some, the contact page shows inputs for just those above the draft.
- `@trackingurl` (shipping email) isn't stored; `mergeFields()` builds it from
  `@carrier` + `@tracking` using `CARRIERS` in `lib/outreach.ts` (FedEx, USPS).
  Add a carrier there. An unknown carrier leaves it blank, so the send is refused.
- Sends use the same Workspace relay as order alerts (`lib/mailer.ts`
  `transport`). Relay mail doesn't appear in Gmail's Sent folder, so
  `OUTREACH_BCC` keeps a copy; `mail_sends` stores the exact text sent.

## Customer reviews
- All reviews live in `app/src/lib/reviews.ts` (photos in `public/reviews/`,
  resized, EXIF stripped). Text is the customer's own; `pullQuotes` must be
  word-for-word excerpts or the build fails. Shown on every product page,
  `/reviews`, `/reviews/<slug>` (shared links preview as the review's card),
  and as pull quotes on /parishes, /schools, /gifts.
- Social cards: `/reviews/<slug>/card?format=feed|story|link&q=<n>&photo=<n>`
  (`lib/reviewCard.tsx`, fonts in `app/assets/fonts`). Downloads for every
  quote × size at `/admin/reviews`. No star ratings exist, so no
  Review/AggregateRating schema — don't invent one.

## Known gotchas
- The webhook route is `runtime = "nodejs"` because it needs
  `req.text()` for signature verification — do NOT switch to edge.
- Sales tax: `COLLECT_NJ_TAX` in `site.ts` turns on NJ tax through Stripe Tax and
  switches the site's tax wording with it. Stripe charges only states with a
  registration in its dashboard; NJ is the only one. If Stripe Tax errors,
  checkout retries without tax and logs it. `orders.tax_cents` is part of
  `amount_total_cents` and is kept out of sales and profit.
- Free US shipping is baked into the price.
- The 5–10 business day handling window in `HANDLING_DAYS` is the
  merchant reality (small-op fulfillment), not a target — it feeds
  the schema honestly.
- Email address across the site is `wfleonard@primosmaternos.com`
  (Google Workspace alias into the Saxon Enterprises account, SPF/DKIM
  set up in DNS).
- `NEXT_PUBLIC_GA_ID` is gated in the layout — leaving it blank in
  local `.env` keeps analytics traffic off dev.
