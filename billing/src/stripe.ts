// Stripe, for subscriptions sold on the web: the REST API with fetch (no
// SDK), the webhook signature, and Stripe's subscription statuses in the
// package's own vocabulary (state.ts).
//
// A product id is the same id the app uses on the App Store and Play. On
// Stripe it is a Price's lookup key (`flare-billing stripe setup` makes
// them from billing.json), also written to the Price's metadata so a
// subscriber on an older price still maps to it after the price changes.

import type { State } from "./state.ts";

/** The API version every call and the webhook endpoint are pinned to, so
 *  a change to the account's default never changes what is read here. */
export const STRIPE_API_VERSION = "2025-03-31.basil";
const API = "https://api.stripe.com/v1";

export class StripeError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Params = { [key: string]: string | number | boolean | null | undefined | Params | Params[] | string[] };

/** Stripe's form encoding: a[b]=1&c[0][d]=2. */
export function form(params: Params, prefix = ""): string {
  const parts: string[] = [];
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

/** One call to the Stripe API. `idempotencyKey` makes a retried POST safe. */
export async function stripe<T>(
  key: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Params | null,
  doFetch: typeof fetch,
  idempotencyKey?: string,
): Promise<T> {
  const query = params ? form(params) : "";
  const res = await doFetch(`${API}${path}${method === "GET" && query ? `?${query}` : ""}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "stripe-version": STRIPE_API_VERSION,
      ...(method === "POST" && { "content-type": "application/x-www-form-urlencoded" }),
      ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
    },
    ...(method === "POST" && { body: query }),
  });
  const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (!res.ok) throw new StripeError(res.status, body?.error?.code ?? null, body?.error?.message ?? `Stripe answered ${res.status}`);
  return body as T;
}

/** Whether the key is a live one (sk_live_, rk_live_). */
export const isLiveKey = (key: string) => /^(sk|rk)_live_/.test(key);

// ---- Webhook signature ----

/** How old a webhook's timestamp may be, against replays. */
export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** The Stripe-Signature header for a payload, as Stripe makes it. */
export async function signWebhook(secret: string, payload: string, at: number): Promise<string> {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${hex(await hmac(secret, `${t}.${payload}`))}`;
}

/** Why a webhook isn't Stripe's, or null when it is. `payload` is the raw
 *  body, byte for byte. */
export async function checkWebhook(secret: string, payload: string, header: string | null, now: number): Promise<string | null> {
  if (!header) return "no signature";
  let t = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.trim().split("=");
    if (name === "t") t = value ?? "";
    if (name === "v1" && value) signatures.push(value);
  }
  if (!/^\d+$/.test(t) || signatures.length === 0) return "unreadable signature";
  if (Math.abs(now - Number(t) * 1000) > WEBHOOK_TOLERANCE_MS) return "too old";
  const expected = hex(await hmac(secret, `${t}.${payload}`));
  // Compared in constant time: every character is looked at, whatever differs.
  const matches = signatures.some((s) => {
    if (s.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < s.length; i++) diff |= s.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  });
  return matches ? null : "wrong signature";
}

// ---- Subscriptions ----

export type StripePrice = { id: string; lookup_key?: string | null; metadata?: Record<string, string> | null };

export type StripeSubscription = {
  id: string;
  status: string;
  customer: string | { id: string };
  livemode?: boolean;
  metadata?: Record<string, string> | null;
  start_date?: number | null;
  created?: number;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  canceled_at?: number | null;
  ended_at?: number | null;
  trial_end?: number | null;
  latest_invoice?: string | { id: string } | null;
  pause_collection?: { behavior?: string } | null;
  /** Before the 2025-03-31 API version the period sat here, not on the items. */
  current_period_end?: number | null;
  items?: { data?: { price?: StripePrice; current_period_end?: number | null }[] };
};

export type StripeSession = {
  id: string;
  mode?: string;
  status?: string;
  url?: string | null;
  client_reference_id?: string | null;
  customer?: string | { id: string } | null;
  subscription?: string | StripeSubscription | null;
};

const STATUSES = ["active", "trialing", "past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused"];
/** False for a status Stripe added after this was written. */
export const knownStatus = (s: StripeSubscription) => STATUSES.includes(s.status);

export type StripeSummary = {
  state: State;
  productId: string | null;
  customer: string;
  userId: string | null;
  accountToken: string | null;
  spaceId: string | null;
  expiresAt: number | null;
  startedAt: number | null;
  live: boolean;
};

const ms = (seconds: number | null | undefined) => (seconds ? seconds * 1000 : null);

/**
 * A Stripe subscription in the package's vocabulary.
 *
 *   active, trialing        active, or canceled once it's set to end (access to the period's end)
 *   past_due                grace: Stripe is retrying the card and access stays on
 *   unpaid                  hold: the retries ran out
 *   paused, or collection paused   paused
 *   incomplete              pending: the first payment hasn't gone through
 *   canceled, incomplete_expired   expired
 */
export function summarize(s: StripeSubscription): StripeSummary {
  const item = s.items?.data?.[0];
  const periodEnd = ms(item?.current_period_end ?? s.current_period_end);
  const ending = Boolean(s.cancel_at_period_end || s.cancel_at);
  let state: State;
  let expiresAt = periodEnd;
  switch (s.status) {
    case "active":
    case "trialing":
      if (s.pause_collection) state = "paused";
      else if (ending) {
        state = "canceled";
        expiresAt = ms(s.cancel_at) ?? periodEnd;
      } else state = "active";
      break;
    case "past_due":
      state = "grace";
      break;
    case "unpaid":
      state = "hold";
      break;
    case "paused":
      state = "paused";
      break;
    case "canceled":
    case "incomplete_expired":
      state = "expired";
      expiresAt = ms(s.ended_at) ?? periodEnd;
      break;
    default:
      state = "pending";
  }
  const meta = s.metadata ?? {};
  return {
    state,
    productId: item?.price?.metadata?.product_id || item?.price?.lookup_key || null,
    customer: typeof s.customer === "string" ? s.customer : s.customer.id,
    userId: meta.user_id || null,
    accountToken: meta.account_token || null,
    spaceId: meta.space_id || null,
    expiresAt,
    startedAt: ms(s.start_date ?? s.created),
    live: s.livemode === true,
  };
}

/** The subscription a webhook event is about, or null when it isn't about one. */
export function subscriptionOf(event: { type?: string; data?: { object?: Record<string, unknown> } }): string | null {
  const object = event.data?.object ?? {};
  const type = event.type ?? "";
  const id = (v: unknown) => (typeof v === "string" ? v : typeof (v as { id?: unknown } | null)?.id === "string" ? (v as { id: string }).id : null);
  if (type.startsWith("customer.subscription.")) return id(object.id);
  if (type.startsWith("checkout.session.")) return id(object.subscription);
  if (type.startsWith("invoice.")) {
    const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
    return id(object.subscription) ?? id(parent?.subscription_details?.subscription);
  }
  return null;
}

/** The events the webhook endpoint asks Stripe for. */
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
