# Store billing

App Store, Google Play and (on the web) Stripe subscriptions for apps on
Flare, with no service in between. The app keeps its own paywall and
store code; the app's Worker checks what the store signed, keeps the
subscription's current state in its D1, and answers "does this person
have Pro?" the same way wherever they paid. With
`household: true`, one paying member unlocks an entitlement for everyone
in each space (family, household) they're in.

```
phone ──buy──▶ App Store / Play
phone ──POST /v1/billing/apple (signed transaction) | /google (purchase token)──▶ Worker ──re-read──▶ store API ──▶ D1
App Store Server Notifications ──▶ /v1/billing/apple/notifications ──┘
Play RTDN (Pub/Sub push) ──▶ /v1/billing/google/rtdn ──────────────────┤
browser ──POST /v1/billing/stripe/checkout──▶ Stripe Checkout ──back with the session──▶ /v1/billing/stripe ──┤
Stripe webhook ──▶ /v1/billing/stripe/webhook ─────────────────────────┘
daily cron: reconcile() re-reads everything not finished, retries Play acknowledgements
```

Every report and every notification re-reads the subscription's status
from the store (App Store Server API "Get All Subscription Statuses", Play
`purchases.subscriptionsv2.get`, Stripe's subscription) instead of trusting what the message says
or the order messages arrive in. The Worker acknowledges Play purchases
itself: Play refunds a purchase nobody acknowledged within three days.

## billing.json

Which products unlock what, next to `flags.json`:

```json
{
  "entitlements": {
    "care": { "products": ["com.me.app.care.yearly", "com.me.app.care.monthly"], "household": true },
    "pro": { "products": ["com.me.app.pro"] }
  }
}
```

Product ids are the App Store product ids and the Play subscription ids
(use the same ids on both stores, or list both). To sell on the web too,
say what each one costs there (see [Web](#web-stripe)):

```json
{
  "entitlements": {
    "care": { "name": "Care", "products": ["com.me.app.care.yearly", "com.me.app.care.monthly"], "household": true }
  },
  "stripe": {
    "prices": {
      "com.me.app.care.monthly": { "amount": 999, "currency": "usd", "every": "month" },
      "com.me.app.care.yearly": { "amount": 4999, "currency": "usd", "every": "year" }
    }
  }
}
```

## The Worker

```sh
pnpm add "@flare/billing@github:johnkueh/flare#0.8.0&path:/billing"
```

Add `node_modules/@flare/billing/migrations/billing.sql` next to your
migrations and apply it as usual. Household entitlements read
`space_members` from `@sync/server`'s migrations.

```ts
import { billing } from "@flare/billing";
import billingJson from "./billing.json";

const bill = billing(env, { billing: billingJson, identify });

// in fetch():
const res = bill.http(request); // POST /v1/billing/apple, /google, /stripe…, the notification URLs; GET /v1/billing/status
if (res) return res;

// gate a paid route
if (!(await bill.has(userId, "care", { space: spaceId }))) return Response.json({ code: "CARE_REQUIRED" }, { status: 402 });

// daily
export default {
  fetch,
  scheduled: (_e, env, ctx) => ctx.waitUntil(billing(env, { billing: billingJson }).reconcile()),
};
```

`identify(request)` returns `{ member }` (the user id from `@flare/auth`,
or before accounts the device id) or a `Response` refusing the request.
Add `email` when you know it and Stripe fills it in at Checkout. The
notification routes don't use it: Apple's and Stripe's are checked by
signature, Google's by the Pub/Sub token.

| Call | What it does |
| --- | --- |
| `has(user, key, { space? })` | Their own subscription, a grant, or (household) a paying member of `space` they're in |
| `status(user, key, { space? })` | The same, with `own`, `store` (`apple`, `google` or `stripe`: where their own subscription is managed), `paidBy`, `granted` and `expiresAt`, for the paywall and Settings |
| `entitlement(spaceId)` | Each household entitlement of a space and who pays for it |
| `grant({ entitlement, user \| space, until, note })` / `revokeGrant(id)` | Access by hand: support comps, reviewers |
| `forget(user)` | An account is being deleted: deletes their Stripe customer (which ends what they pay by card at once), then removes their subscriptions, grants and customer rows. Throws before removing anything when Stripe can't be reached. Returns `stillBilling`, their App Store and Play subscriptions that will renew: only the buyer can cancel those, so tell them to before the account goes |
| `reconcile({ limit })` | Re-reads up to `limit` (200) unfinished subscriptions; returns `ackOverdue` |
| `onChange({ userId, spaces })` (option) | After a payer's subscription changes: write the new state into each space so caregivers' phones get it through sync |

`@flare/billing/spaces` adds `spaceBilling(env, bill, spaceId, member)`,
which checks the caller is in the space and returns the payers' names, for
"Included with Sam's subscription".

### Households

| Option | Default | Alternative |
| --- | --- | --- |
| `household.payerLeaves` | `"stop"`: the space loses access when the payer leaves | `"period-end"`: it keeps access to the end of the period already paid for |
| `household.payerCovers` | `"every-space"`: a payer covers every space they're in | `"one-space"`: only the space the app sent with the purchase (`space` in the POST body) |
| `household.maxMembers` | no cap | a space with more members than this isn't covered |

### States

`active`, `grace` (a renewal failed, the store is retrying; access stays
on) and `canceled` (auto-renew off; access to the end of the period) give
access. `hold`, `paused`, `pending`, `expired`, `revoked` (refunded) and
`superseded` (a Play upgrade or resubscribe replaced the token) don't. A
state Play adds later reads as `pending` and is logged as
`billing_google_unknown_state`, so it shows up before anyone complains
(`billing_stripe_unknown_status` for Stripe).

On Stripe: `active` and `trialing` are `active`; set to end, `canceled`;
`past_due` is `grace` while Stripe retries the card; `unpaid` is `hold`;
`incomplete` is `pending`; `canceled` and `incomplete_expired` are
`expired`. A dispute, or a full refund of the latest invoice, ends the
subscription on Stripe and reads `revoked`, as an App Store refund does;
a partial refund, or a refund of an older invoice, changes nothing.

### Who paid

The app passes `accountToken` (from `GET /v1/billing/status`, a UUID made
from the user id) as StoreKit's `appAccountToken` and Play's obfuscated
account id. Purchases the store tells the Worker about before the app does
are matched to the payer by it. A purchase reported by a different member
(a restore on a new account) moves to that member and logs
`billing_account_mismatch`; with `strictAccounts: true` it's refused.
On Stripe the Worker makes the Checkout session itself, so the payer is
always the signed-in member, and a session reported by anyone else is
refused.

## Setup, once per app

### App Store

1. In App Store Connect, Users and Access → Integrations → In-App Purchase,
   create a key and download the `.p8`.
2. App Information → App Store Server Notifications: set the production
   and sandbox URLs to `https://<your worker>/v1/billing/apple/notifications`,
   version 2.
3. Secrets: `APPLE_IAP_KEY_P8` (the `.p8` file's contents), `APPLE_IAP_KEY_ID`,
   `APPLE_ISSUER_ID` (on the same page). Var: `APPLE_BUNDLE_IDS`
   (comma-separated, e.g. `com.me.app,com.me.app.dev`).

Without the key, reports and notifications still work from Apple's signed
data, but nothing re-reads the status and `reconcile()` skips App Store
rows.

### Google Play

1. A Google Cloud project with the Google Play Android Developer API on.
2. A service account in it with a JSON key. In Play Console → Users and
   permissions, invite its email with "View financial data" and "Manage
   orders and subscriptions".
3. A Pub/Sub topic. Grant `google-play-developer-notifications@system.gserviceaccount.com`
   the Pub/Sub Publisher role on it, and set it in Play Console →
   Monetization setup → Real-time developer notifications.
4. A push subscription on the topic to `https://<your worker>/v1/billing/google/rtdn`,
   with authentication on: pick a service account to sign as, and an
   audience (the URL itself is fine).
5. Secret: `GOOGLE_PLAY_SERVICE_ACCOUNT` (the JSON key). Vars:
   `GOOGLE_PLAY_PACKAGES` (comma-separated package names),
   `GOOGLE_RTDN_AUDIENCE` and `GOOGLE_RTDN_SERVICE_ACCOUNT` (the
   subscription's audience and signing account).

Send a test notification from Play Console's RTDN page: the Worker logs
`billing_rtdn_test`.

### Secrets

The Worker reads them as ordinary Worker secrets (`wrangler secret put`,
or `.dev.vars` under `wrangler dev`). Keep the `.p8` and the JSON key
wherever you keep secrets, and list them in `secrets.required`.

## Web (Stripe)

One file, one command, two secrets.

1. Put the prices in `billing.json` (above), under the same product ids
   the stores use.
2. With a Stripe key in the environment (start with a test key,
   `sk_test_…`):

   ```sh
   STRIPE_SECRET_KEY=sk_test_… npx flare-billing stripe setup \
     --webhook https://<your worker>/v1/billing/stripe/webhook
   ```

   ```
   Stripe, test mode
   + made product "Care"
   + made price com.me.app.care.monthly, 9.99 USD a month
   + made price com.me.app.care.yearly, 49.99 USD a year
   + made the customer portal settings
   + made webhook https://app.example.com/v1/billing/stripe/webhook

   The webhook's signing secret is in ./STRIPE_WEBHOOK_SECRET (Stripe shows it once).
   ```

3. Secrets: `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (the file's
   contents; delete the file after). Apply `migrations/billing.sql`
   again as a new migration if you set billing up before Stripe: it only
   adds what's missing.

Run setup again whenever `billing.json` changes, and after upgrading
this package (a newer version may listen for more webhook events); it only makes what's
missing or different, and `--dry-run` says what that would be. A changed
amount becomes a new Stripe price under the same id, and people already
subscribed keep paying what they agreed to. `flare-billing stripe check`
compares Stripe with the file and changes nothing. A live key needs
`--live`, so a test run never makes real products. The portal lets
people change their card, see invoices, switch between an entitlement's
prices, and cancel at the end of the period.

Several apps can share one Stripe account: each Worker ignores
subscriptions to products that aren't in its `billing.json`.

### In the page

No SDK. Ask the Worker for a URL and go there:

```js
// buy
const { url } = await post("/v1/billing/stripe/checkout", { product: "com.me.app.care.yearly" });
location.href = url;

// back from Checkout at /?billing=success&session_id=cs_…: turn access on now,
// without waiting for Stripe's webhook
const session = new URLSearchParams(location.search).get("session_id");
if (session) await post("/v1/billing/stripe", { session });

// manage (card, invoices, switch plan, cancel)
location.href = (await post("/v1/billing/stripe/portal", {})).url;
```

| Route | Answers |
| --- | --- |
| `POST /v1/billing/stripe/checkout` `{ product, space? }` | `{ url }`, or `409 ALREADY_SUBSCRIBED` when they already pay for it in any store, `503 NOT_SET_UP` before setup has run |
| `POST /v1/billing/stripe` `{ session }` | `{ ok, entitlements }`, as the `/apple` and `/google` reports do |
| `POST /v1/billing/stripe/portal` | `{ url }`, or `404 NO_CUSTOMER` for someone who has never been to Checkout |
| `POST /v1/billing/stripe/webhook` | Stripe's own; checked by signature |

Someone who subscribed in the phone app has `store: "apple"` or
`"google"` in `GET /v1/billing/status`: send them to the store's
subscription settings instead of the portal.

Where Stripe sends the browser back to is `billing(env, { stripe: {
success, cancel, portalReturn } })`, paths on the Worker's own origin
(defaults `/?billing=success`, `/?billing=cancelled` and `/`).
`"tax": true` in `billing.json`'s `stripe` turns on Stripe Tax at
Checkout, and `"promotionCodes": true` shows the promotion code box.

Locally, `stripe listen --forward-to localhost:8787/v1/billing/stripe/webhook`
(the Stripe CLI) forwards test events and prints its own signing secret
for `.dev.vars`.

## iOS

StoreKit stays in the app. Buy with the account token, and send Apple's
signed transaction after a purchase, a restore and every update:

```swift
import StoreKit

let result = try await product.purchase(options: [.appAccountToken(UUID(uuidString: billing.accountToken)!)])
if case .success(let verification) = result, case .verified(let transaction) = verification {
    await report(verification.jwsRepresentation)
    await transaction.finish()
}

// at launch, for renewals and purchases made elsewhere
Task {
    for await update in Transaction.updates {
        await report(update.jwsRepresentation)
        if case .verified(let t) = update { await t.finish() }
    }
}

func report(_ jws: String) async {
    var request = URLRequest(url: api.appending(path: "v1/billing/apple"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    request.httpBody = try? JSONSerialization.data(withJSONObject: ["transaction": jws])
    _ = try? await session.data(for: request) // your authenticated session
}
```

Keep checking `Transaction.currentEntitlements` locally too, so the payer
never loses access while offline.

## Android

Play Billing Library 8 or later (Play requires 8 for app updates from
2026-08-31). Don't acknowledge on the phone: the Worker does it.

```kotlin
// app/build.gradle.kts
implementation("com.android.billingclient:billing-ktx:8.0.0")
```

```kotlin
val client = BillingClient.newBuilder(context)
    .setListener { result, purchases ->
        if (result.responseCode == BillingClient.BillingResponseCode.OK) purchases?.forEach { report(it) }
    }
    .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
    .build()

fun buy(activity: Activity, details: ProductDetails, offerToken: String, accountToken: String) {
    val params = BillingFlowParams.newBuilder()
        .setProductDetailsParamsList(listOf(
            BillingFlowParams.ProductDetailsParams.newBuilder()
                .setProductDetails(details)
                .setOfferToken(offerToken)
                .build()))
        .setObfuscatedAccountId(accountToken)
        .build()
    client.launchBillingFlow(activity, params)
}

// at launch: anything bought elsewhere, or not reported yet
suspend fun restore() {
    val owned = client.queryPurchasesAsync(
        QueryPurchasesParams.newBuilder().setProductType(BillingClient.ProductType.SUBS).build())
    owned.purchasesList.forEach { report(it) }
}

fun report(purchase: Purchase) {
    if (purchase.purchaseState != Purchase.PurchaseState.PURCHASED) return
    // POST /v1/billing/google {"purchaseToken": purchase.purchaseToken, "productId": purchase.products.first()}
}
```

## Testing

`pnpm test` in `billing/` runs Apple transactions and notifications signed
by a fake Apple chain made in the test, Play against a fake Developer API,
RTDNs signed by a fake Google key, and Stripe (setup, Checkout, webhooks)
against a fake Stripe API. For the real loop: a sandbox purchase (iOS), a
license tester's purchase (Play), or a test-mode key and card
`4242 4242 4242 4242` (Stripe) against a preview Worker.

## Not included yet

- One-time purchases (non-consumables, consumables). Subscriptions only.
- Offer codes, promotional offers and win-back offers that need a signature
  from the server.
- A setup CLI for the App Store and Play halves, and `flare-billing grant`.
- On Stripe: free trials and one-time payments.
- Revenue numbers. Proceeds, MRR and churn stay in App Store Connect and
  Play Console.
