// What `flare-billing stripe setup` and `stripe check` do, apart from
// reading files and printing: billing.json's prices made real on Stripe.
// Safe to run again: it only makes what's missing or changed.
//
// Plain JS on purpose (Node won't strip types inside node_modules), so the
// few constants shared with src/stripe.ts are repeated here and a test
// holds the two together.

export const STRIPE_API_VERSION = "2025-03-31.basil";
export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
];
const INTERVALS = ["day", "week", "month", "year"];

export const isLiveKey = (key) => /^(sk|rk)_live_/.test(key);
export const isStripeKey = (key) => /^(sk|rk)_(live|test)_/.test(key);

function form(params, prefix = "") {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        if (typeof v === "object") parts.push(form(v, `${name}[${i}]`));
        else parts.push(`${encodeURIComponent(`${name}[${i}]`)}=${encodeURIComponent(v)}`);
      });
    } else if (typeof value === "object") parts.push(form(value, name));
    else parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
  }
  return parts.filter(Boolean).join("&");
}

function client(key, doFetch) {
  return async (method, path, params, idempotencyKey) => {
    const query = params ? form(params) : "";
    const res = await doFetch(`https://api.stripe.com/v1${path}${method === "GET" && query ? `?${query}` : ""}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "stripe-version": STRIPE_API_VERSION,
        ...(method === "POST" && { "content-type": "application/x-www-form-urlencoded" }),
        ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
      },
      ...(method === "POST" && { body: query }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Stripe ${method} ${path}: ${body?.error?.message ?? res.status}`);
    return body;
  };
}

/** Problems with billing.json's Stripe part, or none. */
export function checkStripeConfig(file) {
  const problems = [];
  const entitlements = file?.entitlements;
  if (!entitlements || typeof entitlements !== "object") return ['billing.json needs an "entitlements" object'];
  const prices = file?.stripe?.prices;
  if (!prices || typeof prices !== "object" || Object.keys(prices).length === 0) {
    return ['billing.json needs "stripe": { "prices": { "<product id>": { "amount": 999, "currency": "usd", "every": "month" } } }'];
  }
  const sold = new Set(Object.values(entitlements).flatMap((e) => e?.products ?? []));
  for (const [id, p] of Object.entries(prices)) {
    if (!sold.has(id)) problems.push(`stripe price "${id}" isn't a product of any entitlement`);
    if (!Number.isInteger(p?.amount) || p.amount <= 0) problems.push(`stripe price "${id}": amount is a whole number of cents`);
    if (typeof p?.currency !== "string" || !/^[a-z]{3}$/.test(p.currency)) problems.push(`stripe price "${id}": currency is three lower-case letters`);
    if (!INTERVALS.includes(p?.every)) problems.push(`stripe price "${id}": every is ${INTERVALS.join(", ")}`);
  }
  return problems;
}

const titled = (key) => key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** "9.99 USD a month". */
const cost = (p) => `${(p.amount / 100).toFixed(2)} ${p.currency.toUpperCase()} a ${p.every}`;

const samePrice = (price, want) =>
  price.unit_amount === want.amount &&
  price.currency === want.currency &&
  price.recurring?.interval === want.every &&
  (price.recurring?.interval_count ?? 1) === 1;

/** The entitlements that sell something on Stripe, each with its priced products. */
function sellable(file) {
  const out = [];
  for (const [key, e] of Object.entries(file.entitlements)) {
    const ids = e.products.filter((id) => file.stripe.prices[id]);
    if (ids.length) out.push({ key, name: e.name ?? titled(key), ids });
  }
  return out;
}

/** The Stripe prices that hold our product ids as lookup keys, by product id. */
async function existingPrices(api, ids) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 10) {
    const page = await api("GET", "/prices", { lookup_keys: ids.slice(i, i + 10), active: true, limit: 100 });
    for (const price of page.data) if (price.lookup_key) found.set(price.lookup_key, price);
  }
  return found;
}

/** The portal settings made here before, found by the product ids they were made for. */
async function existingPortal(api, ids) {
  const configs = await api("GET", "/billing_portal/configurations", { active: true, limit: 100 });
  return configs.data.find((c) => (c.metadata?.flare_products ?? "").split(",").some((id) => ids.includes(id))) ?? null;
}

/**
 * Makes billing.json's products, prices, portal settings and webhook on
 * Stripe. Returns what it did, and the webhook's signing secret when the
 * endpoint is new (Stripe shows it once).
 *
 *   webhookUrl  https://<worker>/v1/billing/stripe/webhook; left out, the webhook is skipped
 *   rotate      replace an existing webhook endpoint, for a new secret
 *   dryRun      look, and say what would change, without changing it
 */
export async function setup({ file, key, webhookUrl, rotate = false, dryRun = false, fetch: doFetch = fetch }) {
  const problems = checkStripeConfig(file);
  if (problems.length) throw new Error(problems.join("\n"));
  if (!isStripeKey(key)) throw new Error("STRIPE_SECRET_KEY should start with sk_test_, sk_live_, rk_test_ or rk_live_");
  if (webhookUrl && !/^https:\/\/[^/]+\/.+/.test(webhookUrl)) throw new Error("--webhook is the full https URL of the Worker's /billing/stripe/webhook route");
  const api = client(key, doFetch);
  const done = [];
  const say = (kind, text) => done.push({ kind, text });
  const did = (past, would) => (dryRun ? would : past);
  const made = did("made", "would make");

  const groups = sellable(file);
  const allIds = groups.flatMap((g) => g.ids);
  const prices = await existingPrices(api, allIds);
  const portalProducts = [];

  for (const group of groups) {
    // The entitlement's Stripe product: the one its prices already hang off, or a new one.
    let product = group.ids.map((id) => prices.get(id)?.product).find(Boolean) ?? null;
    if (typeof product === "object" && product) product = product.id;
    if (!product) {
      say("product", `${made} product "${group.name}"`);
      if (!dryRun) {
        const created = await api("POST", "/products", { name: group.name, metadata: { flare_entitlement: group.key } }, `flare-product-${group.ids[0]}`);
        product = created.id;
      }
    } else {
      const current = await api("GET", `/products/${encodeURIComponent(product)}`);
      if (current.name !== group.name) {
        say("product", `${did("renamed", "would rename")} product "${current.name}" to "${group.name}"`);
        if (!dryRun) await api("POST", `/products/${encodeURIComponent(product)}`, { name: group.name });
      } else say("same", `product "${group.name}"`);
    }
    const priceIds = [];
    for (const id of group.ids) {
      const want = file.stripe.prices[id];
      const have = prices.get(id);
      if (have && samePrice(have, want)) {
        if (have.metadata?.product_id !== id && !dryRun) await api("POST", `/prices/${have.id}`, { metadata: { product_id: id } });
        say("same", `price ${id}, ${cost(want)}`);
        priceIds.push(have.id);
        continue;
      }
      say(
        "price",
        have
          ? `${made} a new price for ${id}, ${cost(want)} (it was ${(have.unit_amount / 100).toFixed(2)} ${String(have.currency).toUpperCase()} a ${have.recurring?.interval}; people already subscribed keep what they pay)`
          : `${made} price ${id}, ${cost(want)}`,
      );
      if (dryRun) continue;
      const created = await api("POST", "/prices", {
        product,
        unit_amount: want.amount,
        currency: want.currency,
        recurring: { interval: want.every },
        lookup_key: id,
        // Moves the id off the old price, which keeps serving its subscribers.
        transfer_lookup_key: true,
        metadata: { product_id: id },
      });
      priceIds.push(created.id);
    }
    if (product) portalProducts.push({ product, prices: priceIds });
  }

  // The Customer Portal: cards, invoices, cancel at the period's end, and
  // switching between an entitlement's prices (monthly to yearly).
  const switchable = portalProducts.filter((p) => p.prices.length > 1);
  const features = {
    payment_method_update: { enabled: true },
    invoice_history: { enabled: true },
    subscription_cancel: { enabled: true, mode: "at_period_end" },
    ...(switchable.length && {
      subscription_update: { enabled: true, default_allowed_updates: ["price"], proration_behavior: "create_prorations", products: switchable },
    }),
  };
  const portal = await existingPortal(api, allIds);
  say("portal", `${portal ? did("updated", "would update") : did("made", "would make")} the customer portal settings`);
  if (!dryRun) {
    const params = { features, metadata: { flare_products: allIds.join(",").slice(0, 500) } };
    if (portal) await api("POST", `/billing_portal/configurations/${portal.id}`, params);
    else await api("POST", "/billing_portal/configurations", params);
  }

  let webhookSecret = null;
  if (webhookUrl) {
    const endpoints = await api("GET", "/webhook_endpoints", { limit: 100 });
    const existing = endpoints.data.find((e) => e.url === webhookUrl);
    if (existing && !rotate) {
      const missing = WEBHOOK_EVENTS.some((e) => !existing.enabled_events?.includes(e)) && !existing.enabled_events?.includes("*");
      if (missing && !dryRun) await api("POST", `/webhook_endpoints/${existing.id}`, { enabled_events: WEBHOOK_EVENTS });
      say("same", `webhook ${webhookUrl}${missing ? " (events brought up to date)" : ""}; its signing secret is the one you already have (--rotate for a new one)`);
    } else {
      say("webhook", `${existing ? did("replaced", "would replace") : did("made", "would make")} webhook ${webhookUrl}`);
      if (!dryRun) {
        if (existing) await api("DELETE", `/webhook_endpoints/${existing.id}`);
        const created = await api("POST", "/webhook_endpoints", {
          url: webhookUrl,
          enabled_events: WEBHOOK_EVENTS,
          api_version: STRIPE_API_VERSION,
          description: "Flare billing",
        });
        webhookSecret = created.secret ?? null;
      }
    }
  }
  return { live: isLiveKey(key), done, webhookSecret };
}

/** What's on Stripe against billing.json, changing nothing. */
export async function check({ file, key, webhookUrl, fetch: doFetch = fetch }) {
  const problems = checkStripeConfig(file);
  if (problems.length) throw new Error(problems.join("\n"));
  const api = client(key, doFetch);
  const lines = [];
  const ids = sellable(file).flatMap((g) => g.ids);
  const prices = await existingPrices(api, ids);
  for (const id of ids) {
    const want = file.stripe.prices[id];
    const have = prices.get(id);
    if (!have) lines.push({ ok: false, text: `price ${id} isn't on Stripe` });
    else if (!samePrice(have, want)) lines.push({ ok: false, text: `price ${id} is ${(have.unit_amount / 100).toFixed(2)} ${String(have.currency).toUpperCase()} a ${have.recurring?.interval} on Stripe, ${cost(want)} in billing.json` });
    else lines.push({ ok: true, text: `price ${id}, ${cost(want)}` });
  }
  lines.push((await existingPortal(api, ids)) ? { ok: true, text: "customer portal settings" } : { ok: false, text: "no customer portal settings (the account's default will be used)" });
  if (webhookUrl) {
    const endpoints = await api("GET", "/webhook_endpoints", { limit: 100 });
    const endpoint = endpoints.data.find((e) => e.url === webhookUrl);
    if (!endpoint) lines.push({ ok: false, text: `no webhook to ${webhookUrl}` });
    else if (endpoint.status !== "enabled") lines.push({ ok: false, text: `webhook ${webhookUrl} is ${endpoint.status}` });
    else if (!endpoint.enabled_events?.includes("*") && WEBHOOK_EVENTS.some((e) => !endpoint.enabled_events?.includes(e))) lines.push({ ok: false, text: `webhook ${webhookUrl} is missing events` });
    else lines.push({ ok: true, text: `webhook ${webhookUrl}` });
  }
  return { live: isLiveKey(key), lines };
}
