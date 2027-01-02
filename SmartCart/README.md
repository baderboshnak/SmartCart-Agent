# SmartCart

SmartCart is an AI grocery shopping agent for Israeli supermarkets. A customer describes a shopping list or a meal in English, Hebrew, Arabic or Russian. SmartCart finds real products in a MongoDB Atlas catalog, checks each product against the customer's mandatory requirements, works out whole-package quantities and prices, compares the basket in up to four stores, and saves the cart. The customer can then change the cart through chat ("make it cheaper", "only Tnuva milk", "remove eggs") or through the cart controls, by typing or by speaking: SmartCart listens and answers out loud, and every spoken exchange also appears as text.

Ten stores are offered: Shufersal, Rami Levy, Carrefour, Keshet Teamim, Victory, Tiv Taam, Mahsanei HaShuk, Politzer, H. Cohen and Quik, one branch of each (`src/lib/catalog/production-stores.ts`). Prices come from the price files the chains publish. Payment happens on the store's own website.

## Quick start

Requirements: Node.js 22.6 or later and a MongoDB Atlas cluster with the catalog imported (see [MongoDB setup](#mongodb-setup)). In PowerShell, use `npm.cmd` if script execution blocks `npm`.

```powershell
npm ci
copy .env.example .env          # then fill in MONGODB_URI and GEMINI_API_KEY
npm run db:indexes              # idempotent
npm run dev                     # http://localhost:3000
```

For a production build:

```powershell
npm run build
npm start
```

`GET /api/health` reports the database connection, the product count, the stores and whether Gemini is configured. It never returns credentials.

### Follow background work in the terminal

Keep `npm run dev` open while you use SmartCart. The terminal shows timed Gemini turns and replies, tool calls and results, catalog searches, product checks, pricing, and basket verification. Each line has a request ID so you can follow a request while other work runs.

For voice, look for `[smartcart live …]` lines. They show microphone and connection setup, the handoff to the shopping agent, when Gemini Live starts speaking, what it heard and said at the end of each exchange, and speech it ignored because it was not meant for SmartCart. The browser sends these diagnostics through an authenticated SmartCart endpoint. The shopping agent prints the Live voice ID when it receives the request. Audio still travels directly between the browser and Gemini Live.

Set `SMARTCART_DEBUG` in `.env` and restart the server to choose the detail level:

- `0` shows short summaries with major steps, outcomes, and durations. This is the production default.
- `1` shows readable detail blocks with timings, including customer text, model replies, tool inputs and results, and provider errors. Long terminal blocks are previewed, and the recorded content is saved to `logs/smartcart.log`. This is the development default.
- `full` shows the full detail blocks, low-level events such as matcher queues and batch progress, and the instructions sent to Gemini on the first turn.

An example of the handoff from Live to the shopping agent:

```text
[smartcart live 6a99ad9f-8bf] +242 ms Gemini Live asked the shopping agent: Request: Add milk
[smartcart agent 840a2f7e-03c] +5 ms Voice request received · via=voice · message Chars=8 · voice Id=6a99ad9f-8bf
[smartcart agent 840a2f7e-03c] +11 ms Planning with Gemini · turn=1
[smartcart agent 840a2f7e-03c] +2.4 s Answered in 2.4 s · 1 cart item · verified basket · kind=text
[smartcart live 6a99ad9f-8bf] +3.1 s exchange finished
    │ Heard: Add milk
    │ Said: I added milk to your cart.
```

`npm run dev` and `npm start` automatically append the summary history to `logs/smartcart-summary.log` and the event-level server trace to `logs/smartcart.log` under `SmartCart`. The server trace includes Gemini attempts and retries, tool activity, catalog search and matching progress, pricing, verification, and database saves. Git ignores both files.

From `SmartCart`, follow either file in a separate PowerShell window:

```powershell
Get-Content .\logs\smartcart-summary.log -Encoding UTF8 -Tail 30 -Wait
Get-Content .\logs\smartcart.log -Encoding UTF8 -Tail 50 -Wait
```

In the trace file, `+Nms` is time since the request or voice session started and `durationMs` is the time spent on a specific step. The `agent.timing` event breaks down the total into Gemini turns, tools, and other work such as database calls. Gemini product checks count toward the tool that ran them.

## Configuration

All variables are read on the server. None reach the browser.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | yes | Atlas connection string. |
| `MONGODB_DB_NAME` | no (`smartcart`) | Application database. |
| `GEMINI_API_KEY` | yes, for Gemini calls | Google Gemini API key. |
| `GEMINI_MODEL` | no (`gemini-3.5-flash-lite`) | One `generateContent` model with function calling for the shopping agent, product checks, and file-based CLI. |
| `SMARTCART_MATCH_CONCURRENCY` | no (`32`) | Most product-checking calls to Gemini running at the same time across the whole server process (1 to 64). Each cart is also limited to 32. |
| `GEMINI_LIVE_MODEL` | no (`gemini-3.8-live`) | Gemini Live model for real-time voice. |
| `SMARTCART_DEBUG` | no (`1` in development, `0` in production) | `0` shows short summaries. `1` shows timed agent and Live details with previews of long blocks. `full` includes whole blocks, low-level events, and Gemini instructions. |

## MongoDB setup

1. In Atlas, create a database user with `readWrite` on the `smartcart` database. A narrowly scoped user is safer than an admin user, especially when the cluster hosts other projects.
2. Add your machine's IP address (or your deployment's egress addresses) under **Network Access**.
3. Put the connection string in `MONGODB_URI` and run `npm run db:indexes`.
4. Fill the catalog with `npm run catalog:refresh`. It reads the published lists of all ten stores, which takes 10 to 15 minutes the first time.

```powershell
npm run catalog:refresh                                                  # every store; safe to rerun
npm run catalog:refresh -- --store carrefour:7290055700007:001:530       # one store
npm run db:verify                                                        # consistency checks
npm run catalog:audit -- --as-of 2027-01-02                              # data-quality audit
```

A catalog can also come from a JSON file. The original one is backed up outside the project at `C:\Users\UPDATE\SmartCart-backups\catalog\smartcart_products_DB(2).json` with a SHA-256 manifest.

```powershell
$catalog = 'C:\Users\UPDATE\SmartCart-backups\catalog\smartcart_products_DB(2).json'
npm run db:migrate -- --source $catalog --dry-run     # validate only
npm run db:migrate -- --source $catalog               # upsert; safe to rerun
npm run db:verify -- --source $catalog                # field-by-field and search-equivalence checks
```

The migration validates every record, enforces the offer identity `retailer:chainId:subChainId:storeId:productCode`, and rejects conflicting duplicates instead of guessing. It skips unchanged offers by content hash, so a rerun writes nothing. Each run saves a report in `reports/`. `--prune` removes offers of the imported stores that the source no longer lists. Scripts refuse database names that do not start with `smartcart`.

### Products, prices and sales

Every Israeli chain has to publish its prices and sales. On a persistent server SmartCart reads the lists of its ten stores at startup and every 15 minutes:

- **Products.** New products are added. Products that are no longer on the store's newest full list are hidden until they return. When a list leaves out more than 20% of a store's products, nothing is hidden until another day's list agrees, and a warning is logged.
- **Details.** Prices, names, makers and sizes follow the list. Coupons, deposits, fees and donations on it are not products. A price below 20% of what the other stores ask is held back until it is believable.
- **Sales.** Sales that every customer gets count in the basket: a lower price for one pack, and "2 for ₪20". Sales for club members, with a coupon or with a minimum purchase are left out.

The chains describe the same barcode in different ways. Five of them cut the name at 20 to 24 letters, and some leave out the maker or the size. So after each update `src/lib/catalog/link-products.ts` reads the lists side by side and gives the product one name, maker and size, and the same search words in every store. The store's own text stays in the record.

Shufersal and Rami Levy also show prices on their websites. SmartCart reads them while it calculates a basket, together with the stock. Where the website asks another price than the list, the website's price counts for 24 hours.

Every reading is saved on the store in `stores.refresh`, a failed one with its reason. `GET /api/health` tells for each store when its prices were read and whether that is more than 24 hours ago, and the cart shows the date of each store's prices.

On Vercel there is no permanent timer. Cart and agent requests trigger a check after the response when 15 minutes have passed, and `vercel.json` calls `GET /api/cron/catalog-prices` once a day at 05:00 UTC, also when nobody shops. Set `CRON_SECRET` in the Vercel project; without it the route answers 404. The free plan allows one run a day ([Vercel Cron usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)), and Vercel moves cron jobs to Schedules after 30 June 2027 ([notice](https://vercel.com/changelog/vercel-cron-jobs-will-migrate-to-schedules)).

To load another branch by hand, download its `PriceFull` file from the chain's price portal and keep the filename. `npm run catalog:price-full -- --retailer <retailer-id> --source <PriceFull.gz> --output <catalog.json>` converts it for `npm run db:migrate`. Supported IDs are `carrefour`, `bitan`, `quik`, `victory`, `tiv_taam`, `mahsanei_hashuk`, `shuk_hayir`, `super_sapir`, `super_yuda`, `politzer`, `het_cohen`, `fresh_market`, and `keshet_teamim`. Carrefour, Bitan and Quik are files 471, 472 and 473 on the [Carrefour Group price portal](https://prices.carrefour.co.il/).

### Moving a basket to the store

One click moves a basket to the retailer’s site. SmartCart checks live stock first. If something is unavailable, nothing is sent and the customer picks a substitute or removes the product. A product that Rami Levy’s site leaves out of an answer listing other products counts as out of stock. Suggested substitutes use the matcher decisions saved when the cart was priced, so opening the list makes no Gemini call.

Set `SMARTCART_WIZSTORE_CART_LINK_KEY` on the SmartCart web server to a WizStore API key licensed for SmartCart, then redeploy. Existing deployments can use their `SMARTCART_KESHET_CART_LINK_KEY`. SmartCart uses the retailers’ online catalogs to check stock and leaves reported stock issues out of the WizStore link. Shufersal opens a review list, and Rami Levy replaces the retailer’s existing cart when the shopper opens the link. SmartCart cannot read the cart on a retailer’s site, so the browser remembers what was last moved to each one. On Rami Levy, SmartCart then asks whether to add the next basket to that cart or replace it, and “add” sends the products of the earlier basket again together with the new one. Shufersal’s list only adds: a product already in the cart there keeps its quantity and cannot be added again, and no link removes one. SmartCart therefore sends the whole basket every time, and if products were removed or quantities changed since the last move it first names what the shopper has to change in the Shufersal cart. The other stores’ links add the whole basket once more, so SmartCart warns before moving it again. Recording a purchase clears the memory of the move. SmartCart can check stock only at Shufersal and Rami Levy, so the other eight stores offer a basket-review option instead. A new link reflects the current SmartCart basket. Shoppers can edit items already added to a retailer cart on the retailer’s site. [WizStore cart link documentation](https://wizstore.co.il/api) · [API terms](https://wizstore.co.il/api-terms).

At runtime the application reads products only from MongoDB. If the database is unreachable, requests fail with `DATABASE_UNAVAILABLE`; there is no fallback to a local file.

### Product photos

Run `npm run catalog:photos` from a host that can reach the retailer sites to save verified photo URLs for the ten stores. SmartCart uses saved photos when a retailer lookup is unavailable. The stores without photos of their own reuse one only for a packaged product with the same valid global barcode. A missing photo leaves the usual placeholder. This backfill does not change catalog prices, availability, or checkout stock records.

For a smaller run, use `npm run catalog:photos -- --retailer shufersal --limit 100`. To continue from the reported `last` product ID, pass `--after <product-id>` with the same `--retailer`. Omitting `--retailer` processes all stores, and omitting `--limit` scans the entire selected catalog.

For recurring background runs, use `npm run catalog:photos -- --resume --minutes 25` on a host that can reach the retailers. The worker checks for an active run, saves its progress after each batch in MongoDB, and upserts only verified photos. An interrupted run picks up from the last saved batch. Completed stores are scanned again after seven days. The Windows runner `scripts/run-product-photo-worker.ps1` runs the same command and logs to `logs/catalog-photos.log`.

To run without opening a console window on Windows, use `wscript.exe //B //NoLogo scripts/run-product-photo-worker-hidden.vbs "C:\Program Files\nodejs\node.exe"`, with the path to Node on the host.

### Collections and indexes

| Collection | Contents | Indexes |
| --- | --- | --- |
| `products` | What the store's list says, plus `storeKey`, `searchTokens`, `barcode`, `linked` (name, maker and size that all lists agree on), `deals`, `website` (price on the store's site), `pricing.listedPriceCents`, `catalog`, `dataQuality`, `importedAt` and `updatedAt`. `_id` is the offer identity. | `offer_identity_unique` (unique), `search_tokens_store`, `store_product_code`, `product_code`, `barcode`, `waiting_for_linking` |
| `stores` | One document per exact store: identifiers, a display name derived from the retailer and store ID, counts, price dates and `refresh` (the last reading of its lists). No invented addresses. | `retailer_store` |
| `shopping_sessions` | Anonymous session, SHA-256 hash of its secret token, the last 200 chat messages, pending clarification and run lock. Expires 30 days after the last activity. | `session_expiry_ttl`, `session_updated` |
| `carts` | The authoritative cart: requested items with requirements, preferences and source wording, mode, budget, recipe plans, selected store, the verified calculation, `revision` and `itemsVersion`. | `cart_session_unique` (unique), `cart_expiry_ttl`, `cart_updated` |
| `agent_runs` | Per run: status, model, duration, model turns, tool summaries, matcher calls, token usage and errors. No prompts, reasoning or secrets. Kept 30 days. | `run_session_started`, `run_expiry_ttl` |
| `store_sessions` | A customer's linked Shufersal or Rami Levy login: the encrypted browser session (never a password), the account name they typed, and dates. Expires 30 days after last use. | `store_session_owner`, `store_session_ttl` |
| `match_cache` | Validated matcher decisions keyed by item constraints, a fingerprint of the product's name, manufacturer and package, and the model. Equal products of several stores share one decision. Gemini's readings of the requests are kept here too. Kept 14 days. | `match_cache_ttl` |

`match_cache` is the only collection beyond the suggested set. It exists because product matching dominates cost and latency. Cached decisions are revalidated deterministically before reuse. A change to the requirements, the model, the product's name, manufacturer or package, or the matcher itself produces a new key. The key includes `MATCHER_FINGERPRINT`, a hash of the matcher's instructions, answer format and validation version, so decisions made under older matching rules are never reused. Saved decisions without the current answer fields also fail revalidation and are checked again. Price and date changes keep the key, so a catalog refresh does not repeat the checks; prices always come from the current record.

## How it works

```
Browser (Next.js UI) ──POST /api/agent (SSE)──▶ Agent loop (Gemini function calling)
        ▲                                         │  allowlisted tools, Zod-validated arguments
        │ cart.updated / tool events               ▼
        └──────────── Cart (MongoDB) ◀── Shopping pipeline (TypeScript adapters + engine/)
                                              search → match → quantity & price → optimize → verify
                                                 │
                                                 └── products, stores, match_cache (MongoDB Atlas)
```

### The agent

`src/lib/agent/` runs a bounded plan → act → observe loop with Gemini function calling. Gemini 3.5 Flash-Lite handles both the shopping agent and product matching in the default setup. Each customer message starts one run. Gemini chooses tools, the backend executes them, and Gemini sees the actual results before deciding what to do next. After a tool changes the cart, the backend starts checking its products while Gemini plans the next step, so `optimizeBasket` joins checks that are already under way. If the agent asks a question instead, those checks still finish and are saved for the next message.

| Tool | What the backend does |
| --- | --- |
| `getCurrentCart` | Reads the authoritative cart from MongoDB. |
| `updateCart` | Adds direct items or recipe ingredients, removes items, changes quantities, requirements, preferences, search terms, mode, budget or store, or clears the cart. Every change is validated and saved with a revision check. |
| `searchProducts` | MongoDB retrieval for cart items, the likeliest products first, or bounded catalog exploration ("do you have oat milk?"). |
| `matchProducts` | The original matcher: Gemini reads the request once, then judges in batches what each candidate is and each mandatory requirement; deterministic code checks the answers and verifies the evidence against catalog data. Results are MATCH, NO_MATCH or UNCERTAIN. |
| `calculatePurchaseOptions` | Whole-package counts, unit conversion, sales, totals and extra quantity per store. Weighted offers are estimates only. |
| `optimizeBasket` | Complete single-store baskets in cheapest (default) and preferences-first modes, independently verified and saved. Each item uses one product; different products are combined only when no single product fits the requested quantity range. Runs missing earlier stages automatically. |
| `compareStores` | Verified totals per store and the reasons a store is incomplete. |
| `offerBasketTransfer` | Answers "move it to Rami Levy" with the one-click button that opens the verified basket on the store's site. |
| `explainRecommendation` | Verified facts for "why": requirement evidence, preferences, package math and the mode rule. |
| `offerShoppingChoices` | Offers preparations or products to pick from, next to the last choice when there is one. The same message asks which remembered ingredients of the picked option are at home and, if needed, where the new items go. A product the customer still has to buy is no longer remembered as being at home. |
| `requestClarification` | Asks for every missing detail in one message and ends the run. |
| `answerShoppingQuestions` | Offered only while a combined question is open. Records a free-form or spoken answer about products at home, the picked option and the cart. |

Safeguards:

- **Allowlist and validation.** Unknown tools and invalid arguments are rejected and reported back to the model, which can correct itself. Gemini never sees raw database access, shell commands or code execution.
- **Limits.** Each run allows 10 model turns, 24 tool calls, and 8 tool calls per turn. Each agent model attempt has a 30-second limit, and each product-check attempt has a 40-second limit. Transient failures retry with the same model. The run has a 270-second deadline. When a limit is reached, the model must answer in text. Each session allows one active run and at most 20 runs per 10 minutes. Product checks run at most 32 at a time per cart, and a single large item can use all 32. The server allows at most `SMARTCART_MATCH_CONCURRENCY` (32) at a time. A cancelled request leaves the queue immediately. For vague requests such as "something tasty with chocolate," the agent adds any specific items and asks which product the customer means.
- **Product identity.** A shared word is not a match: "חלב" (milk) must not buy condensed milk, a s'mores milk drink or milk chocolate just because they are cheaper. Before checking any candidate, Gemini reads the request once: what a reasonable shopper means and which related products do not count. Every batch of 12 candidates uses that same reading, because a batch with no real match otherwise tends to accept the closest product. For each candidate Gemini states what it is, quotes those words from its name, and gives its relation to the request (`SAME_PRODUCT`, `SPECIAL_VARIANT`, `FLAVORED_WITH`, `CONTAINS_IT`, `DERIVED`, `RELATED_DIFFERENT`, `ACCESSORY` or `UNCLEAR`) before the verdict. The backend accepts a MATCH only when the verdict agrees with the relation (MATCH only for `SAME_PRODUCT`) and the quoted words are on the label. Anything else becomes UNCERTAIN and is never priced. A quote shows Gemini read the label; it never proves a match by itself. The identity rules name no products: a request that names the specific product ("חלב מרוכז", "יוגורט תות") gets exactly that product.
- **Everyday amounts.** Shoppers ask for "a loaf", "3 cans", "a jar", "a six-pack" or "רבע קילו", while the price lists rarely name the container. The backend reads the amount from the customer's own words, corrects the unit when Gemini picks another one, and accepts a loaf, bottle, can, bag or carton of a product whose name doesn't mention one. It stays strict where the container changes the product or price: small beer and cola cans, milk bags, toilet paper rolls and packs of an unknown size.
- **Search wording.** Searching finds the singular and plural of Hebrew words, spelling variants, short forms ("תפו״א"), words with and without an apostrophe ("צ'ילי", "צילי"), and products the price lists call something else ("סבון כלים" is listed as "נוזל כלים"). It also finds the maker, and the words that other stores use for the same barcode. Plain products come before flavoured and processed ones, then the cheapest per kilogram or litre. Matching still judges every product that is checked.
- **Second search.** A store where nothing fitted is searched once more, with single words of the request and with what the websites of Shufersal and Rami Levy find for it.
- **Quantity offers.** Each offer to buy more for less is shown once per conversation. The cart's offers button shows them again.
- **Grounded extraction.** New items must be copied verbatim from the customer's message and pass the engine's request-coverage validator, which rejects a dropped "3%" or quantity. Wording left next to the extracted span that holds a number, qualifier, "preferably" or "only" is rejected. New requirements and preferences must appear in the customer's words, and a mandatory requirement can be relaxed only when the customer names it.
- **Independent verification.** Before a basket is shown, `src/lib/shopping/validation.ts` reloads every product from MongoDB and recomputes the following: store identity, prices in integer cents, package interpretation (for example, a "1 unit" listing of a 12-egg carton), requirement proof, quantity coverage, preferences, totals, and the mode and budget rules. A failed check marks the cart `VERIFICATION_FAILED`, and no total is shown.
- **Final validation.** If the cart changed after the agent's last calculation, the backend recalculates and verifies it before the final answer, and the model answers from the verified result.
- **Recipes.** Gemini plans ingredients and quantities for meal requests. There is no hard-coded recipe library. Plans are validated (servings, quantities, Hebrew search terms, grounded constraints), and optional extras are listed but not added. Prices always come from the catalog.

### Comparing stores

The customer picks up to four of the ten stores, in the cart or by asking ("compare with Victory too"). Shufersal and Rami Levy are chosen at first. Every store is priced for the same list:

- A store that has everything gets a complete basket, and the cart recommends one of those. When no store has everything, the cart shows the basket that misses the least.
- Products that only some of the stores have are listed with the stores that lack them.
- In that case each store also shows the price of only the products that all of them have. Without it, a store that lacks the expensive products would look cheap.
- The customer can choose a substitute for a missing product or continue without it.

All ten stores list fruit and vegetables by weight. They are priced with a typical weight and marked as an estimate.

### Voice

Gemini 3.8 Live handles speech and sends shopping requests to the same agent used for typed messages.

1. The customer taps the microphone. The browser asks `POST /api/voice/token` for a short-lived Gemini Live token. The token works once, must be used within 60 seconds, expires after 30 minutes, and locks every Live setting (instructions, tool, transcription), so the browser cannot repurpose it. The real API key never leaves the server.
2. The browser connects to Gemini Live directly, streams microphone audio (16 kHz PCM) and plays the spoken reply (24 kHz PCM). Speaking while SmartCart talks interrupts it.
3. Live transcribes the customer's words and calls its only tool, `shopping_agent`, with the request (untranslated) and the language it heard. The browser passes both to `POST /api/agent` with `via: "voice"`, the same agent and checks as typed messages. Spoken numbers are converted first ("three percent" becomes "3%"), and the chat shows the exact text the agent used.
4. The verified answer goes back to Live, which reads it out loud without changing numbers. The chat shows the request, the answer, live captions and the same progress steps as for typing.

A greeting or thanks is answered by Live directly and shown in the chat for that page only. Voice needs microphone permission and a secure page (HTTPS or `localhost`).

**Background speech.** The microphone stays open, so Live also hears people talking to each other, phone calls and television. Its instructions say which speech is meant for SmartCart (shopping, an answer to its last question, its name, or a greeting at the start) and to stay silent for everything else, including small talk such as "how are you?". When only part of a sentence was for SmartCart, the request holds only that part. The browser waits for Live to react: words that get no reaction within two seconds never reach the agent, the chat or the captions. In debug mode they are logged as `ignored speech that was not for SmartCart`. This is the voice model's judgement, so it can be wrong; the listening screen tells customers to start with "SmartCart" when they get no answer. Someone who talks while SmartCart is speaking still stops the spoken answer, and the whole answer stays in the chat.

Replies use the customer's language (English, Hebrew, Arabic or Russian). The backend picks it, not the model: the language Live heard for speech, otherwise the script of most of the message's words, otherwise the customer's previous message. The English suggestion buttons ("Make it cheaper") keep the conversation's language. Live may answer only in those four languages. When it cannot tell which one it heard, it uses the language of the earlier chat, or Hebrew if there is none.

### Streaming

`POST /api/agent` returns Server-Sent Events that report real backend activity only: `agent.started`, `tool.started`, `tool.progress` (for example "Checked 40 of 59 products for milk"), `tool.completed`, `cart.updated`, `clarification.required`, `agent.completed` and `agent.failed`. Closing the page cancels the run.

### Ordering on the store's website, from any device

Once a verified basket is shown, the cart panel offers two ways to order it at the basket's chain. Both work on phones, tablets and computers, and nothing needs to be installed on the customer's device.

1. **Fill my cart.** The customer links their own store account in SmartCart: Shufersal with email and password, Rami Levy with email or phone and an SMS code. SmartCart's server then fills that account's cart with a hidden Chromium (Playwright, `src/lib/checkout/`), and the customer taps **Open my {store} cart**, signs in there with the same account, and pays on the store's website or app. Both stores keep the cart on the account, so it appears on every device.
2. **Add the products yourself.** A link to every basket product on the store's website: the product page when the store sells it online, otherwise a search. This needs no account and no browser on the server, so it also works on hosts that cannot run Chromium.

How filling works:

- **Logins.** The password is used once, on the server, and never stored or logged. Only the resulting browser session (cookies and storage) is kept, AES-256-GCM encrypted with `SMARTCART_STORE_SESSION_KEY` and bound to the shopping session, in `store_sessions` for 30 days after last use. **Unlink** deletes it. Each fill runs in a fresh, isolated browser context loaded with that customer's session; customers never share cookies. At most 10 login attempts per session per 10 minutes.
- **Lines.** Each basket product gets exactly the basket's quantity in the store cart (filling again never doubles it), other products already in the store cart stay, and every line is confirmed against the store before SmartCart reports it as added.
  - Shufersal: the online code is `P_<barcode>` or, for many Israeli barcodes, the barcode without `729` and leading zeros (`7290000042015` → `P_42015`); the product page decides which (196 of 200 sampled products resolved; the rest are not sold online). New lines go through `cart/add`, existing ones through `cart/update`, and the cart is read back from `cart/load`. Shufersal answers 200 even when nothing was added, so only the read-back counts.
  - Rami Levy: one `/api/catalog` lookup by barcode in the customer's online store gives Rami Levy's item ids, and items are added through the site's own cart (`cart/updateItem` in its Vuex store), which saves them to the account with `/api/v2/cart`; the server's answer confirms each line. The catalog's Rami Levy prices come from store 039, and the online store usually sells fewer products, so some lines come back as not sold online. If the customer's device already holds a different Rami Levy cart, the site asks which basket to keep.
- **Limits.** One hidden Chromium per server process, at most `SMARTCART_STORE_BROWSERS` (3) fills at once. Self-hosted Rami Levy SMS login keeps the original browser open in memory, so use one server instance or sticky sessions. On Vercel, a short-lived MongoDB challenge passes the encrypted code to the original browser and deletes it when it is read.

#### Deploying

On Vercel, set `SMARTCART_CHECKOUT_ENABLED=true` and the existing `SMARTCART_STORE_SESSION_KEY`. Keep Vercel system variables exposed. The checkout functions bundle Chromium, and the Rami Levy login function keeps the store browser open while the customer enters their SMS code in SmartCart. The login function uses a 300-second duration to accommodate the verification window.

The `Dockerfile` builds on Playwright's image, which includes Chromium and its system libraries (keep its tag equal to the `playwright` version in `package.json`). It runs on any container host (Render, Railway, Fly.io, a VPS):

```bash
docker build -t smartcart .
docker run -p 3000:3000 --env-file .env smartcart
```

Set `MONGODB_URI`, `GEMINI_API_KEY` and `SMARTCART_STORE_SESSION_KEY` on the host, run `npm run db:indexes` once, and serve over HTTPS. Give the container at least 1 GB of memory.

### API

| Route | Purpose |
| --- | --- |
| `POST /api/sessions` | Start an anonymous session. Sets an HttpOnly, SameSite=Lax cookie holding the session ID and a 256-bit token; only its hash is stored. |
| `GET /api/sessions` | The current conversation and cart. |
| `GET /api/cart` | The cart view. |
| `PATCH /api/cart` | One UI edit, `{ expectedRevision, operation }`. Returns 409 when the cart changed in the meantime. Edits are recalculated and verified on the server. With `deferPrices: true` the answer comes as soon as the edit is saved; the app shows edits at once this way and then asks for the prices with the `recalculate` operation. |
| `POST /api/agent` | `{ message }` and an SSE stream. |
| `POST /api/voice/token` | A single-use, locked Gemini Live token for the browser's voice session. Requires a session; at most 20 per session per 10 minutes. |
| `GET /api/checkout` | Whether this server can fill store carts, and which store accounts the session has linked. |
| `POST /api/checkout/login` | Link a store account: `{ retailer: "shufersal", username, password }`, or for Rami Levy `{ username }` (sends an SMS code) and then `{ code }`. |
| `DELETE /api/checkout/login?retailer=` | Unlink a store account and delete its saved session. |
| `POST /api/checkout/transfer` | Fill the linked account's store cart with the shown basket; returns each line's status and the cart URL to open on any device. |
| `GET /api/checkout/links` | Links to every basket product on the store's website. No login needed. |
| `GET /api/health` | Database and catalog status. |

Mutating routes reject cross-site `Origin` headers. Errors use `{ error: { code, message } }` with secrets redacted.

## Tests

| Command | Scope | Network |
| --- | --- | --- |
| `npm test` | Legacy engine suite (283) plus unit, agent, voice, language, logging, limit, model-pool and semantic-matching tests (345) | none |
| `npm run test:db` | Database and integration tests (70) on a disposable `smartcart_test_*` database that is dropped afterwards | Atlas |
| `npm run test:e2e` | HTTP tests against `next start` (10); run `npm run build` first | Atlas |
| `npm run typecheck` | TypeScript across the app, scripts and tests | none |
| `npm run benchmark` | MongoDB search and pipeline timing with a local matcher stand-in | Atlas |

Ordinary tests use deterministic fixtures: `tests/fixtures/catalog-sample.json` holds every catalog offer that matches the tested search terms (1,037 offers), so searches return the same candidates as the full catalog. Model responses come from scripted fakes. Database tests never touch the application database.

Real Gemini calls run only on request and spend API credits:

```powershell
npx tsx scripts/live-agent-smoke.ts "I want 2 liters of 3% milk, preferably Tnuva, and 12 eggs" --allow-live --cleanup
npx tsx scripts/live-voice-smoke.ts "I want two liters of three percent milk and twelve eggs" --allow-live --cleanup
npx tsx scripts/live-voice-audio.ts first.wav second.wav --language he --allow-live --cleanup    # recorded speech (mono 16-bit WAV), one file per turn
npm run test:live -- --allow-live    # legacy CLI scenarios with GEMINI_MODEL
npm run test:live:matching -- --allow-live    # semantic matching: labelled cases plus the 392 "חלב" offers
```

Mocked answers can only test the plumbing, so semantic accuracy is measured live. `test:live:matching` sends the labelled cases in `tests/fixtures/semantic-match-cases.ts` through the app's matcher: the task's examples, English and Arabic requests, categories the instructions never mention, explicit constraints and missing information. It then matches every catalog-sample offer found for "חלב" and checks that the basket buys plain milk. Pass `--matcher <module>` to run another engine matcher (such as the previous version) on the same cases. On 2026-11-26 with `gemini-3.5-flash-lite`, two runs each scored 100/100 labelled decisions, with no wrong match among the 392 offers. The previous matcher scored 94/100 and accepted 33 wrong milk offers; its basket bought a banana milk drink.

## Project structure

```
src/app/              Next.js pages and API routes (sessions, cart, agent, health)
src/components/       Chat, cart, store comparison and shadcn/ui primitives
src/lib/agent/        Agent loop, tools, prompts, schemas, Gemini client, events
src/lib/shopping/     Pipeline, MongoDB search, cached matching, pricing, optimizer, verification, cart operations
src/lib/db/           MongoDB connection, indexes and repositories
src/lib/catalog/      Catalog normalization, import and verification
engine/               The original deterministic engines (.mjs) with TypeScript declarations, plus the legacy CLI
scripts/              Indexes, migration, verification, backup, audit, benchmark, live smoke test
tests/                engine/ (legacy), unit/, agent/, database/, integration/, e2e/, fixtures/, helpers/
```

The engines in `engine/` hold the matching, package-interpretation and basket-optimization logic, and keep their own 247 regression tests ([QA report](SMARTCART-QA.md)). The web application calls them through typed adapters instead of reimplementing them.

### Legacy CLI

The file-based pipeline uses `GEMINI_MODEL` through `generateContent` for request parsing and product checks. It needs an explicit catalog file because the web app's catalog lives in MongoDB.

```powershell
$catalog = 'C:\Users\UPDATE\SmartCart-backups\catalog\smartcart_products_DB(2).json'
node engine/smartcart-llm.mjs 'I want 2 liters of 3% milk, preferably Tnuva, and 12 eggs'
node engine/smartcart-matcher.mjs search shopping-request.json $catalog 0
node engine/smartcart-matcher.mjs match shopping-request.json search-results.json 0
node engine/smartcart-quantity-price.mjs match-results.json shopping-options-0.json
node engine/smartcart-basket-optimizer.mjs --request shopping-request.json shopping-options-0.json
```

Repeat the search, match and quantity steps for each item index. The CLI writes its intermediate JSON files to the current folder.

## Limitations

- Prices come from the published lists and, for Shufersal and Rami Levy, from their websites. The store's checkout decides the final price. Club, coupon and minimum-purchase sales are never counted. Payment happens on the store's site.
- One branch of each chain is loaded, its online store where the chain publishes one. Prices and assortment can differ in other branches.
- Only Shufersal and Rami Levy let SmartCart read their websites, so stock and website prices are unknown for the other eight stores.
- Matching quality depends on catalog wording. Many names are abbreviated, and some offers have no manufacturer in any list, so brand requirements can remain unverified (UNCERTAIN) and those offers are excluded.
- The app checks at most 50 products per item and store, the likeliest first: proven preferences, plain products, then the lowest price per kilogram or litre. In 500 past store searches the cheapest right product was among them in 99 of 100.
- The first match of a new item costs one reading call plus Gemini calls in proportion to the candidates (12 per call). Repeats are served from `match_cache`.
- Semantic matching is a model judgment, so results can vary between runs. Some decisions are debatable and are reported, not scored: plain "milk" accepts goat and lactose-free milk; "breadcrumbs" usually rejects gluten-free breadcrumbs; "tomatoes" may or may not accept cherry tomatoes. When the customer states a requirement such as "lactose-free", the label is still checked deterministically.
- The server-wide limit on checking calls counts calls within one server process. Several server instances each have their own limit.
- Fruit and vegetables by weight enter a basket as an estimate. Other goods by weight, such as meat and cheese from the counter, stay out of automatic baskets.
- Recipe quantities are model estimates and are labelled as such.
- The deterministic validator is strict: unusual phrasing can make the agent retry or ask the customer to rephrase.
- Voice was tested end to end with real Gemini models (Live, the agent and MongoDB), but without a real microphone and speakers; test it in each browser you support. Gemini's ephemeral tokens are marked experimental in the SDK, and the voice token limit is kept in server memory.
- A spoken answer starts after the agent finishes, typically about 10 seconds for a new request.
- When the microphone starts, the voice model gets up to 12 recent saved chat messages so it understands follow-ups such as "yes, do it". A spoken greeting or thanks is shown in the chat but not saved on the server.

## Before production

- Use a least-privilege Atlas user, restrict network access, and enable backups and alerts. Keep SmartCart in its own project or cluster.
- Serve over HTTPS; the session cookie becomes `Secure` automatically.
- Add accounts or another identity layer if carts must follow users across devices, and add per-IP rate limiting at the edge.
- Monitor Gemini cost and latency through `agent_runs`, and set provider quotas. Set `SMARTCART_MATCH_CONCURRENCY` to fit your Gemini rate limits.
- Set `CRON_SECRET` so the prices are also updated when nobody shops, and alert when `GET /api/health` reports `pricesOld` or a `failure` for a store.
- Run the live agent and voice smoke scripts with representative requests in each language, and test voice on real devices, before every release.
