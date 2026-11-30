// Stripe against a fake Stripe API kept in memory: `flare-billing stripe
// setup` makes the products, prices, portal settings and webhook, then the
// Worker sells them through Checkout, reads the subscription back, and
// follows it through the webhook.
//
//   pnpm test   (node --test, no Worker needed)

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import * as cli from "../bin/stripe.mjs";
import { fakeD1 } from "./fixtures.ts";
import { billing, type BillingEnv, type BillingOptions, resetStripePrices } from "./index.ts";
import { checkBilling } from "./schema.ts";
import { checkWebhook, form, signWebhook, STRIPE_API_VERSION, summarize, WEBHOOK_EVENTS } from "./stripe.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-30T00:00:00Z");
const SPACE = "b".repeat(64);
const MONTHLY = "com.example.plus.monthly";
const YEARLY = "com.example.plus.yearly";
const KEY = "sk_test_fake";
const WEBHOOK = "https://app.example/v1/billing/stripe/webhook";

const billingFile = {
  entitlements: {
    plus: { name: "Example Plus", products: [MONTHLY, YEARLY], household: true },
    pro: { products: ["com.example.pro"] },
  },
  stripe: {
    prices: {
      [MONTHLY]: { amount: 999, currency: "usd", every: "month" },
      [YEARLY]: { amount: 4999, currency: "usd", every: "year" },
    },
  },
};

type Obj = Record<string, any>;

/** a[b][0]=1 back into { a: { b: ["1"] } }. */
function parseForm(body: string): Obj {
  const out: Obj = {};
  for (const [name, value] of new URLSearchParams(body)) {
    const path = name.replace(/\]/g, "").split("[");
    let at: Obj = out;
    path.forEach((part, i) => {
      if (i === path.length - 1) at[part] = value;
      else {
        at[part] ??= /^\d+$/.test(path[i + 1]) ? [] : {};
        at = at[part];
      }
    });
  }
  return out;
}

/** Enough of Stripe to set up, sell and follow a subscription. */
function fakeStripe() {
  let n = 0;
  const id = (prefix: string) => `${prefix}_${++n}`;
  const products = new Map<string, Obj>();
  const prices = new Map<string, Obj>();
  const portals = new Map<string, Obj>();
  const endpoints = new Map<string, Obj>();
  const customers = new Map<string, Obj>();
  const sessions = new Map<string, Obj>();
  const subscriptions = new Map<string, Obj>();
  /** invoice id -> { subscription, payment_intent } */
  const invoices = new Map<string, Obj>();
  const calls: { method: string; path: string; body: Obj; headers: Record<string, string> }[] = [];
  const idempotent = new Map<string, Obj>();
  const list = (items: Iterable<Obj>) => Response.json({ object: "list", data: [...items] });
  const missing = () => Response.json({ error: { code: "resource_missing", message: "No such thing" } }, { status: 404 });

  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    const headers = init.headers as Record<string, string>;
    const body = method === "POST" ? parseForm(String(init.body ?? "")) : parseForm(url.search.slice(1));
    calls.push({ method, path, body, headers });
    if (headers.authorization !== `Bearer ${KEY}`) return Response.json({ error: { message: "Invalid API Key" } }, { status: 401 });
    assert.equal(headers["stripe-version"], STRIPE_API_VERSION);
    const [, resource, a, b] = path.split("/");
    const one = `${resource}${a && resource === "billing_portal" ? `/${a}` : ""}`;
    const key = resource === "billing_portal" ? b : a;

    if (one === "prices" && method === "GET") {
      return list([...prices.values()].filter((p) => p.active && (body.lookup_keys ?? []).includes(p.lookup_key)));
    }
    if (one === "prices" && method === "POST" && !key) {
      if (body.transfer_lookup_key === "true") for (const p of prices.values()) if (p.lookup_key === body.lookup_key) p.lookup_key = null;
      const price = {
        id: id("price"),
        active: true,
        product: body.product,
        unit_amount: Number(body.unit_amount),
        currency: body.currency,
        recurring: { interval: body.recurring.interval, interval_count: 1 },
        lookup_key: body.lookup_key,
        metadata: body.metadata ?? {},
      };
      prices.set(price.id, price);
      return Response.json(price);
    }
    if (one === "prices" && method === "POST") {
      const price = prices.get(key);
      if (!price) return missing();
      Object.assign(price.metadata, body.metadata ?? {});
      return Response.json(price);
    }
    if (one === "products" && method === "POST" && !key) {
      const again = headers["idempotency-key"] && idempotent.get(headers["idempotency-key"]);
      if (again) return Response.json(again);
      const product = { id: id("prod"), name: body.name, metadata: body.metadata ?? {} };
      products.set(product.id, product);
      if (headers["idempotency-key"]) idempotent.set(headers["idempotency-key"], product);
      return Response.json(product);
    }
    if (one === "products") {
      const product = products.get(key);
      if (!product) return missing();
      if (method === "POST") Object.assign(product, body);
      return Response.json(product);
    }
    if (one === "billing_portal/configurations" && method === "GET") return list([...portals.values()].filter((p) => p.active));
    if (one === "billing_portal/configurations" && method === "POST") {
      const config = key ? portals.get(key) : { id: id("bpc"), active: true };
      if (!config) return missing();
      Object.assign(config, { features: body.features, metadata: body.metadata ?? {} });
      portals.set(config.id, config);
      return Response.json(config);
    }
    if (one === "billing_portal/sessions" && method === "POST") {
      if (!customers.has(body.customer)) return missing();
      return Response.json({ id: id("bps"), url: `https://billing.stripe.test/p/${body.customer}?config=${body.configuration ?? "default"}&back=${encodeURIComponent(body.return_url)}` });
    }
    if (one === "webhook_endpoints" && method === "GET") return list(endpoints.values());
    if (one === "webhook_endpoints" && method === "DELETE") {
      endpoints.delete(key);
      return Response.json({ id: key, deleted: true });
    }
    if (one === "webhook_endpoints" && method === "POST") {
      if (key) {
        const endpoint = endpoints.get(key);
        if (!endpoint) return missing();
        endpoint.enabled_events = body.enabled_events;
        return Response.json(endpoint);
      }
      const endpoint = { id: id("we"), url: body.url, enabled_events: body.enabled_events, api_version: body.api_version, status: "enabled" };
      endpoints.set(endpoint.id, endpoint);
      return Response.json({ ...endpoint, secret: `whsec_${endpoint.id}` });
    }
    if (one === "customers" && method === "POST") {
      const again = headers["idempotency-key"] && idempotent.get(headers["idempotency-key"]);
      if (again) return Response.json(again);
      const customer = { id: id("cus"), email: body.email ?? null, metadata: body.metadata ?? {} };
      customers.set(customer.id, customer);
      if (headers["idempotency-key"]) idempotent.set(headers["idempotency-key"], customer);
      return Response.json(customer);
    }
    if (one === "checkout" && a === "sessions" && method === "POST") {
      const session = { id: id("cs"), mode: body.mode, status: "open", url: "", subscription: null as string | null, ...body };
      session.url = `https://checkout.stripe.test/c/${session.id}`;
      sessions.set(session.id, session);
      return Response.json(session);
    }
    if (one === "checkout" && a === "sessions" && method === "GET") {
      const session = sessions.get(b);
      if (!session) return missing();
      const expand = (body.expand ?? []).includes("subscription") && session.subscription;
      return Response.json({ ...session, subscription: expand ? subscriptions.get(session.subscription) : session.subscription });
    }
    if (one === "subscriptions" && (method === "GET" || method === "DELETE")) {
      const sub = subscriptions.get(key);
      if (!sub) return missing();
      if (method === "DELETE") Object.assign(sub, { status: "canceled", ended_at: 1 });
      return Response.json(sub);
    }
    if (one === "customers" && method === "DELETE") {
      if (!customers.delete(key)) return missing();
      for (const sub of subscriptions.values()) if (sub.customer === key) Object.assign(sub, { status: "canceled", ended_at: 1 });
      return Response.json({ id: key, deleted: true });
    }
    if (one === "invoice_payments" && method === "GET") {
      assert.equal(body.payment.type, "payment_intent");
      return list([...invoices.entries()].filter(([, i]) => i.payment_intent === body.payment.payment_intent).map(([invoice]) => ({ invoice })));
    }
    if (one === "invoices" && method === "GET") {
      const invoice = invoices.get(key);
      return invoice ? Response.json({ id: key, parent: { subscription_details: { subscription: invoice.subscription } } }) : missing();
    }
    return Response.json({ error: { message: `not faked: ${method} ${path}` } }, { status: 599 });
  }) as typeof fetch;

  /** The customer pays on Stripe's page: the session completes and a subscription starts. */
  function pay(sessionId: string, at: number, days = 30) {
    const session = sessions.get(sessionId);
    assert.ok(session, "no such session");
    const sub: Obj = {
      id: id("sub"),
      status: "active",
      customer: session.customer,
      livemode: false,
      metadata: session.subscription_data?.metadata ?? {},
      start_date: Math.floor(at / 1000),
      cancel_at_period_end: false,
      cancel_at: null,
      ended_at: null,
      items: { data: [{ price: prices.get(session.line_items[0].price), current_period_end: Math.floor((at + days * DAY) / 1000) }] },
    };
    subscriptions.set(sub.id, sub);
    renew(sub);
    session.status = "complete";
    session.subscription = sub.id;
    return sub;
  }

  /** A new invoice on the subscription, paid: returns the payment it was paid with. */
  function renew(sub: Obj): string {
    const invoice = id("in");
    const intent = id("pi");
    invoices.set(invoice, { subscription: sub.id, payment_intent: intent });
    sub.latest_invoice = invoice;
    sub.latest_payment = intent;
    return intent;
  }

  return { fn, calls, products, prices, portals, endpoints, customers, sessions, subscriptions, pay, renew };
}

describe("billing.json's Stripe prices", () => {
  it("accepts the example and names problems", () => {
    assert.deepEqual(checkBilling(billingFile), []);
    const bad = { entitlements: { plus: { products: ["a"] } }, stripe: { prices: { a: { amount: 9.99, currency: "USD", every: "fortnight" }, b: { amount: 1, currency: "usd", every: "month" } } } };
    const problems = checkBilling(bad).join(";");
    assert.match(problems, /"a": amount is a whole number of cents/);
    assert.match(problems, /"a": currency is three lower-case letters/);
    assert.match(problems, /"a": every is day, week, month, year/);
    assert.match(problems, /"b" isn't a product of any entitlement/);
    assert.deepEqual(cli.checkStripeConfig(bad), checkBilling(bad));
  });

  it("the CLI and the Worker agree on the API version and the webhook's events", () => {
    assert.equal(cli.STRIPE_API_VERSION, STRIPE_API_VERSION);
    assert.deepEqual(cli.WEBHOOK_EVENTS, WEBHOOK_EVENTS);
  });
});

describe("the webhook signature", () => {
  it("accepts Stripe's own and refuses a wrong secret, a changed body and an old one", async () => {
    const payload = JSON.stringify({ type: "invoice.paid" });
    const header = await signWebhook("whsec_a", payload, T0);
    assert.equal(await checkWebhook("whsec_a", payload, header, T0 + 1000), null);
    assert.equal(await checkWebhook("whsec_b", payload, header, T0), "wrong signature");
    assert.equal(await checkWebhook("whsec_a", `${payload} `, header, T0), "wrong signature");
    assert.equal(await checkWebhook("whsec_a", payload, header, T0 + 6 * 60 * 1000), "too old");
    assert.equal(await checkWebhook("whsec_a", payload, null, T0), "no signature");
    assert.equal(await checkWebhook("whsec_a", payload, "v1=abc", T0), "unreadable signature");
  });

  it("encodes nested parameters the way Stripe reads them", () => {
    assert.equal(decodeURIComponent(form({ a: { b: 1 }, c: [{ d: "x y" }], e: ["f"], g: undefined })), "a[b]=1&c[0][d]=x y&e[0]=f");
  });
});

describe("Stripe statuses", () => {
  const sub = (extra: object) => ({ id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ price: { id: "p", lookup_key: MONTHLY }, current_period_end: 2000 }] }, ...extra });
  it("reads each in the package's own words", () => {
    assert.equal(summarize(sub({})).state, "active");
    assert.equal(summarize(sub({ status: "trialing" })).state, "active");
    assert.deepEqual([summarize(sub({ cancel_at_period_end: true })).state, summarize(sub({ cancel_at_period_end: true })).expiresAt], ["canceled", 2_000_000]);
    assert.equal(summarize(sub({ cancel_at: 1500 })).expiresAt, 1_500_000);
    assert.equal(summarize(sub({ status: "past_due" })).state, "grace");
    assert.equal(summarize(sub({ status: "unpaid" })).state, "hold");
    assert.equal(summarize(sub({ status: "paused" })).state, "paused");
    assert.equal(summarize(sub({ pause_collection: { behavior: "void" } })).state, "paused");
    assert.equal(summarize(sub({ status: "incomplete" })).state, "pending");
    assert.equal(summarize(sub({ status: "incomplete_expired" })).state, "expired");
    assert.deepEqual([summarize(sub({ status: "canceled", ended_at: 1200 })).state, summarize(sub({ status: "canceled", ended_at: 1200 })).expiresAt], ["expired", 1_200_000]);
    assert.equal(summarize(sub({ status: "something_new" })).state, "pending");
  });

  it("reads the period from the subscription itself on an older API version, and the product from the price's metadata first", () => {
    const old = { id: "sub_1", status: "active", customer: { id: "cus_9" }, current_period_end: 3000, items: { data: [{ price: { id: "p", lookup_key: null, metadata: { product_id: YEARLY } } }] } };
    const s = summarize(old);
    assert.deepEqual([s.expiresAt, s.productId, s.customer], [3_000_000, YEARLY, "cus_9"]);
  });
});

describe("flare-billing stripe setup", () => {
  it("makes the product, prices, portal settings and webhook once, and nothing the second time", async () => {
    const api = fakeStripe();
    const first = await cli.setup({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, fetch: api.fn });
    assert.equal(first.live, false);
    assert.equal(api.products.size, 1);
    assert.equal([...api.products.values()][0].name, "Example Plus");
    assert.deepEqual(
      [...api.prices.values()].map((p) => [p.lookup_key, p.unit_amount, p.currency, p.recurring.interval, p.metadata.product_id]),
      [
        [MONTHLY, 999, "usd", "month", MONTHLY],
        [YEARLY, 4999, "usd", "year", YEARLY],
      ],
    );
    const portal = [...api.portals.values()][0];
    assert.equal(portal.features.subscription_cancel.mode, "at_period_end");
    assert.equal(portal.features.subscription_update.products[0].prices.length, 2);
    const endpoint = [...api.endpoints.values()][0];
    assert.deepEqual([endpoint.url, endpoint.api_version], [WEBHOOK, STRIPE_API_VERSION]);
    assert.deepEqual(endpoint.enabled_events, WEBHOOK_EVENTS);
    assert.equal(first.webhookSecret, `whsec_${endpoint.id}`);

    const writes = api.calls.filter((c) => c.method !== "GET").length;
    const second = await cli.setup({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, fetch: api.fn });
    assert.equal(second.webhookSecret, null, "Stripe only shows a secret when the endpoint is made");
    assert.equal(second.done.filter((d) => d.kind === "product" || d.kind === "price" || d.kind === "webhook").length, 0);
    // Only the portal settings are written again.
    assert.equal(api.calls.filter((c) => c.method !== "GET").length, writes + 1);
    assert.deepEqual([api.products.size, api.prices.size, api.portals.size, api.endpoints.size], [1, 2, 1, 1]);
    assert.ok((await cli.check({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, fetch: api.fn })).lines.every((l) => l.ok));
  });

  it("a changed price becomes a new Stripe price under the same id, and the old one keeps its subscribers", async () => {
    const api = fakeStripe();
    await cli.setup({ file: billingFile, key: KEY, fetch: api.fn });
    const old = [...api.prices.values()].find((p) => p.lookup_key === MONTHLY);
    const dearer = { ...billingFile, stripe: { prices: { ...billingFile.stripe.prices, [MONTHLY]: { amount: 1299, currency: "usd", every: "month" } } } };
    assert.equal((await cli.check({ file: dearer, key: KEY, fetch: api.fn })).lines.filter((l) => !l.ok).length, 1);

    const dry = await cli.setup({ file: dearer, key: KEY, dryRun: true, fetch: api.fn });
    assert.match(dry.done.find((d) => d.kind === "price")?.text ?? "", /would make a new price .* 12\.99 USD a month \(it was 9\.99 USD a month/);
    assert.equal(api.prices.size, 2, "a dry run changes nothing");

    await cli.setup({ file: dearer, key: KEY, fetch: api.fn });
    assert.equal(api.prices.size, 3);
    assert.equal(api.products.size, 1);
    assert.equal(old?.lookup_key, null);
    assert.equal(summarize({ id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ price: old as never }] } }).productId, MONTHLY);
    assert.equal([...api.prices.values()].find((p) => p.lookup_key === MONTHLY)?.unit_amount, 1299);
  });

  it("--rotate replaces the webhook for a new secret, and a bad key or file is refused before anything is called", async () => {
    const api = fakeStripe();
    const first = await cli.setup({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, fetch: api.fn });
    const again = await cli.setup({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, rotate: true, fetch: api.fn });
    assert.ok(again.webhookSecret && again.webhookSecret !== first.webhookSecret);
    assert.equal(api.endpoints.size, 1);
    const before = api.calls.length;
    await assert.rejects(cli.setup({ file: billingFile, key: "pk_test_x", fetch: api.fn }), /should start with sk_test_/);
    await assert.rejects(cli.setup({ file: { entitlements: billingFile.entitlements }, key: KEY, fetch: api.fn }), /needs "stripe"/);
    await assert.rejects(cli.setup({ file: billingFile, key: KEY, webhookUrl: "http://app.example/x", fetch: api.fn }), /full https URL/);
    assert.equal(api.calls.length, before);
    assert.equal(cli.isLiveKey("rk_live_x"), true);
  });
});

describe("Stripe in the Worker", () => {
  let db: ReturnType<typeof fakeD1>;
  let api: ReturnType<typeof fakeStripe>;
  let env: BillingEnv;
  let now: number;
  let logs: Record<string, unknown>[];
  let secret: string;

  const make = (extra: Partial<BillingOptions<typeof billingFile>> = {}) =>
    billing(env, {
      billing: billingFile,
      identify: async (r) => {
        const user = r.headers.get("x-user");
        return user ? { member: user, email: `${user}@example.com` } : new Response("no", { status: 401 });
      },
      fetch: api.fn,
      now: () => now,
      log: (e) => logs.push(e),
      ...extra,
    });

  const req = (path: string, body?: object, user?: string) =>
    new Request(`https://app.example${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(user && { "x-user": user }) },
      body: body ? JSON.stringify(body) : undefined,
    });

  async function webhook(bill: ReturnType<typeof make>, event: object, withSecret = secret) {
    const payload = JSON.stringify(event);
    return bill.http(
      new Request(WEBHOOK, { method: "POST", headers: { "stripe-signature": await signWebhook(withSecret, payload, now) }, body: payload }),
    ) as Promise<Response>;
  }

  /** Sam goes through Checkout and pays; returns the session and the subscription. */
  async function subscribe(bill: ReturnType<typeof make>, user = "sam", product = MONTHLY) {
    const res = (await bill.http(req("/v1/billing/stripe/checkout", { product }, user))) as Response;
    assert.equal(res.status, 200);
    const { url } = (await res.json()) as { url: string };
    const session = url.split("/").pop() ?? "";
    return { session, sub: api.pay(session, now) };
  }

  beforeEach(async () => {
    resetStripePrices();
    db = fakeD1();
    api = fakeStripe();
    now = T0;
    logs = [];
    const done = await cli.setup({ file: billingFile, key: KEY, webhookUrl: WEBHOOK, fetch: api.fn });
    secret = done.webhookSecret ?? "";
    env = { DB: db, STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: secret };
    for (const id of ["sam", "alex"]) db.sqlite.prepare("INSERT INTO space_members (member_id, space_id) VALUES (?, ?)").run(id, SPACE);
  });

  it("Checkout carries who is paying, and coming back with the session turns access on before any webhook", async () => {
    const bill = make();
    const { session } = await subscribe(bill);
    const made = api.sessions.get(session) ?? {};
    assert.equal(made.mode, "subscription");
    assert.equal(made.client_reference_id, "sam");
    assert.equal(made.subscription_data.metadata.user_id, "sam");
    assert.equal(made.success_url, "https://app.example/?billing=success&session_id={CHECKOUT_SESSION_ID}");
    assert.equal(made.cancel_url, "https://app.example/?billing=cancelled");
    assert.equal(api.customers.get(made.customer)?.email, "sam@example.com");
    assert.equal(await bill.has("sam", "plus"), false, "nothing until Stripe is read");

    const res = (await bill.http(req("/v1/billing/stripe", { session }, "sam"))) as Response;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { entitlements: { plus: { active: boolean; own: boolean; store: string; expiresAt: number } } };
    assert.deepEqual(body.entitlements.plus, { active: true, own: true, store: "stripe", paidBy: [], granted: false, expiresAt: T0 + 30 * DAY } as never);
    // A household entitlement covers the payer's space, as it does from the App Store.
    assert.equal(await bill.has("alex", "plus", { space: SPACE }), true);
    assert.equal(await bill.has("alex", "plus"), false);
  });

  it("the webhook alone is enough, and reads the subscription from Stripe rather than trusting the event", async () => {
    const bill = make();
    const { sub } = await subscribe(bill);
    // The event claims it's over; Stripe says it's active.
    const res = await webhook(bill, { type: "customer.subscription.updated", data: { object: { id: sub.id, status: "canceled" } } });
    assert.equal(res.status, 200);
    assert.equal(await bill.has("sam", "plus"), true);
    assert.equal((await webhook(bill, { type: "checkout.session.completed", data: { object: { subscription: sub.id } } })).status, 200);
    assert.equal((await webhook(bill, { type: "invoice.paid", data: { object: { parent: { subscription_details: { subscription: sub.id } } } } })).status, 200);
    assert.deepEqual(await (await webhook(bill, { type: "charge.succeeded", data: { object: { id: "ch_1" } } })).json(), { ok: true, ignored: "not a subscription" });
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM billing_subscriptions").get()?.n, 1);
  });

  it("refuses a webhook that isn't Stripe's, and one before the secret is set", async () => {
    const bill = make();
    const { sub } = await subscribe(bill);
    const event = { type: "customer.subscription.created", data: { object: { id: sub.id } } };
    assert.equal((await webhook(bill, event, "whsec_someone_else")).status, 400);
    assert.equal(await bill.has("sam", "plus"), false);
    assert.equal(logs.at(-1)?.event, "billing_stripe_webhook_rejected");
    env = { DB: db, STRIPE_SECRET_KEY: KEY };
    assert.equal((await webhook(make(), event)).status, 503);
  });

  it("follows a subscription: cancelled keeps access to the period's end, a failed card keeps it while Stripe retries, ended stops it", async () => {
    const bill = make();
    const { session, sub } = await subscribe(bill);
    await bill.reportStripe("sam", session);
    const changed = { type: "customer.subscription.updated", data: { object: { id: sub.id } } };

    sub.cancel_at_period_end = true;
    await webhook(bill, changed);
    assert.equal(db.sqlite.prepare("SELECT state FROM billing_subscriptions").get()?.state, "canceled");
    assert.equal(await bill.has("sam", "plus"), true);
    now = T0 + 31 * DAY;
    assert.equal(await bill.has("sam", "plus"), false);

    now = T0;
    sub.cancel_at_period_end = false;
    sub.status = "past_due";
    await webhook(bill, changed);
    assert.equal(await bill.has("sam", "plus"), true);
    sub.status = "unpaid";
    await webhook(bill, changed);
    assert.equal(await bill.has("sam", "plus"), false);

    sub.status = "active";
    await webhook(bill, changed);
    assert.equal(await bill.has("sam", "plus"), true);
    sub.status = "canceled";
    sub.ended_at = Math.floor(now / 1000) as never;
    await webhook(bill, { type: "customer.subscription.deleted", data: { object: { id: sub.id } } });
    assert.equal(await bill.has("sam", "plus"), false);
    assert.equal(await bill.has("alex", "plus", { space: SPACE }), false);
  });

  it("the daily reconcile catches what a missed webhook didn't say", async () => {
    const bill = make();
    const { session, sub } = await subscribe(bill);
    await bill.reportStripe("sam", session);
    sub.status = "canceled";
    const done = await bill.reconcile();
    assert.deepEqual([done.checked, done.changed], [1, 1]);
    assert.equal(await bill.has("sam", "plus"), false);
    // Finished rows aren't read again.
    assert.equal((await bill.reconcile()).checked, 0);
  });

  it("won't sell twice, sell what isn't priced, or hand one person's session to another", async () => {
    const bill = make();
    const { session } = await subscribe(bill);
    assert.deepEqual(await ((await bill.http(req("/v1/billing/stripe", { session }, "alex"))) as Response).json(), { code: "ACCOUNT_MISMATCH" });
    assert.equal(await bill.has("alex", "plus"), false);
    await bill.reportStripe("sam", session);

    const again = (await bill.http(req("/v1/billing/stripe/checkout", { product: YEARLY }, "sam"))) as Response;
    assert.deepEqual([again.status, await again.json()], [409, { code: "ALREADY_SUBSCRIBED" }]);
    const unpriced = (await bill.http(req("/v1/billing/stripe/checkout", { product: "com.example.pro" }, "sam"))) as Response;
    assert.deepEqual([unpriced.status, await unpriced.json()], [400, { code: "UNKNOWN_PRODUCT" }]);
    assert.equal(((await bill.http(req("/v1/billing/stripe/checkout", { product: MONTHLY }))) as Response).status, 401);
    assert.deepEqual(await bill.reportStripe("sam", "cs_nope"), { code: "INVALID_SESSION", status: 400 });

    const open = (await ((await bill.http(req("/v1/billing/stripe/checkout", { product: MONTHLY }, "alex"))) as Response).json()) as { url: string };
    assert.deepEqual(await bill.reportStripe("alex", open.url.split("/").pop() ?? ""), { code: "NOT_PAID", status: 409 });
  });

  it("keeps one Stripe customer per member, and opens their portal with the settings setup made", async () => {
    const bill = make({ stripe: { portalReturn: "/settings", success: "/welcome?from=checkout", cancel: "https://evil.example/" } });
    assert.deepEqual(await ((await bill.http(req("/v1/billing/stripe/portal", {}, "sam"))) as Response).json(), { code: "NO_CUSTOMER" });
    const first = (await ((await bill.http(req("/v1/billing/stripe/checkout", { product: MONTHLY }, "sam"))) as Response).json()) as { url: string };
    await bill.http(req("/v1/billing/stripe/checkout", { product: YEARLY }, "sam"));
    assert.equal(api.customers.size, 1);
    const session = api.sessions.get(first.url.split("/").pop() ?? "") ?? {};
    assert.equal(session.success_url, "https://app.example/welcome?from=checkout&session_id={CHECKOUT_SESSION_ID}");
    assert.equal(session.cancel_url, "https://app.example/?billing=cancelled", "only ever back to the Worker's own origin");

    const portal = (await ((await bill.http(req("/v1/billing/stripe/portal", {}, "sam"))) as Response).json()) as { url: string };
    const config = [...api.portals.keys()][0];
    assert.equal(portal.url, `https://billing.stripe.test/p/${session.customer}?config=${config}&back=${encodeURIComponent("https://app.example/settings")}`);
  });

  it("a full refund of the latest invoice, or any dispute, ends the subscription and takes access away", async () => {
    const bill = make();
    const { session, sub } = await subscribe(bill);
    await bill.reportStripe("sam", session);
    const first = sub.latest_payment;
    const second = api.renew(sub);

    // Part of a charge back, or an older invoice in full: nothing changes.
    assert.deepEqual(await (await webhook(bill, { type: "charge.refunded", data: { object: { refunded: false, payment_intent: second } } })).json(), { ok: true, ignored: "partial refund" });
    assert.deepEqual(await (await webhook(bill, { type: "charge.refunded", data: { object: { refunded: true, payment_intent: first } } })).json(), { ok: true, ignored: "older invoice" });
    assert.deepEqual(await (await webhook(bill, { type: "charge.refunded", data: { object: { refunded: true, payment_intent: "pi_one_off" } } })).json(), { ok: true, ignored: "not an invoice" });
    assert.equal(await bill.has("sam", "plus"), true);
    assert.equal(sub.status, "active");

    assert.deepEqual(await (await webhook(bill, { type: "charge.refunded", data: { object: { refunded: true, payment_intent: second } } })).json(), { ok: true, revoked: sub.id });
    assert.equal(sub.status, "canceled", "ended on Stripe too, so it never renews");
    assert.equal(await bill.has("sam", "plus"), false);
    assert.equal(await bill.has("alex", "plus", { space: SPACE }), false);
    // Stripe's own "it was cancelled" afterwards doesn't lose the reason.
    await webhook(bill, { type: "customer.subscription.deleted", data: { object: { id: sub.id } } });
    assert.equal(db.sqlite.prepare("SELECT state FROM billing_subscriptions").get()?.state, "revoked");

    const other = await subscribe(bill, "alex");
    await bill.reportStripe("alex", other.session);
    const old = other.sub.latest_payment;
    api.renew(other.sub);
    assert.deepEqual(await (await webhook(bill, { type: "charge.dispute.created", data: { object: { charge: "ch_1", payment_intent: old } } })).json(), { ok: true, revoked: other.sub.id });
    assert.equal(await bill.has("alex", "plus"), false);

    // Someone else's product in the same Stripe account is never ended from here.
    api.subscriptions.set("sub_other", { id: "sub_other", status: "active", customer: "cus_x", items: { data: [{ price: { id: "price_x", lookup_key: "another.app.pro" } }] } });
    const theirs = api.renew(api.subscriptions.get("sub_other") ?? {});
    assert.deepEqual(await (await webhook(bill, { type: "charge.dispute.created", data: { object: { payment_intent: theirs } } })).json(), { ok: true, ignored: "product" });
    assert.equal(api.subscriptions.get("sub_other")?.status, "active");
  });

  it("forget() ends what a deleted account pays by card, removes their rows, and says what the stores still bill", async () => {
    const bill = make();
    const { session, sub } = await subscribe(bill);
    await bill.reportStripe("sam", session);
    await bill.grant({ entitlement: "plus", user: "sam", until: now + DAY });
    db.sqlite
      .prepare("INSERT INTO billing_subscriptions (store, id, user_id, app_id, product_id, state, expires_at, updated_at) VALUES ('apple', 'a1', 'sam', 'com.example.app', ?, 'active', ?, 0), ('google', 'g1', 'sam', 'com.example.app', ?, 'canceled', ?, 0), ('apple', 'a2', 'alex', 'com.example.app', ?, 'active', ?, 0)")
      .run(YEARLY, now + DAY, MONTHLY, now + DAY, YEARLY, now + DAY);

    const done = await bill.forget("sam");
    assert.deepEqual(done, { stripeCustomers: 1, stillBilling: [{ store: "apple", productId: YEARLY, expiresAt: now + DAY }] });
    assert.equal(api.customers.size, 0);
    assert.equal(sub.status, "canceled");
    assert.equal(await bill.has("sam", "plus"), false);
    assert.equal(await bill.has("alex", "plus"), true, "nobody else's rows are touched");
    for (const table of ["billing_stripe_customers", "billing_grants"]) assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
    // Again, and for someone unknown: nothing to do, and no error.
    assert.deepEqual(await bill.forget("sam"), { stripeCustomers: 0, stillBilling: [] });
  });

  it("forget() removes nothing when Stripe can't be reached", async () => {
    const { session } = await subscribe(make());
    const broken = make({ fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "DELETE" ? new Response("{}", { status: 500 }) : api.fn(input, init))) as typeof fetch });
    await broken.reportStripe("sam", session);
    await assert.rejects(broken.forget("sam"));
    assert.equal(await broken.has("sam", "plus"), true);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM billing_stripe_customers").get()?.n, 1);
  });

  it("ignores a subscription to something else sold from the same Stripe account, and answers 503 until set up", async () => {
    const bill = make();
    api.subscriptions.set("sub_other", { id: "sub_other", status: "active", customer: "cus_x", items: { data: [{ price: { id: "price_x", lookup_key: "another.app.pro" } }] } });
    assert.equal((await webhook(bill, { type: "customer.subscription.created", data: { object: { id: "sub_other" } } })).status, 200);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM billing_subscriptions").get()?.n, 0);
    assert.equal(logs.at(-1)?.event, "billing_stripe_ignored");

    env = { DB: db };
    const res = (await make().http(req("/v1/billing/stripe/checkout", { product: MONTHLY }, "sam"))) as Response;
    assert.deepEqual([res.status, await res.json()], [503, { code: "NOT_SET_UP" }]);
    env = { DB: db, STRIPE_SECRET_KEY: KEY };
    for (const p of api.prices.values()) p.active = false;
    resetStripePrices();
    assert.equal(((await make().http(req("/v1/billing/stripe/checkout", { product: MONTHLY }, "sam"))) as Response).status, 503);
    assert.equal(logs.at(-1)?.event, "billing_stripe_no_price");
  });
});
