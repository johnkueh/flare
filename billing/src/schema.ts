// billing.json: which store products unlock which entitlement, whether one
// payer unlocks it for their whole space (household), and what each
// product costs on the web (Stripe).
//
//   {
//     "entitlements": { "care": { "name": "Care", "products": ["com.example.care.yearly"], "household": true } },
//     "stripe": { "prices": { "com.example.care.yearly": { "amount": 4999, "currency": "usd", "every": "year" } } }
//   }

export interface Entitlement {
  /** What it's called on Stripe's Checkout page and invoices. Defaults to the key. */
  name?: string;
  /** App Store and Play product ids (subscription ids on Play). The same
   *  ids name the Stripe prices. */
  products: string[];
  /** One paying member unlocks it for everyone in each space they're in. */
  household?: boolean;
}

export interface StripePriceConfig {
  /** In the currency's smallest unit: 999 is US$9.99. */
  amount: number;
  /** Three-letter code, lower case: "usd". */
  currency: string;
  /** How often it renews. */
  every: string;
}

export interface StripeConfig {
  /** What each product id costs on the web. `flare-billing stripe setup` makes these on Stripe. */
  prices: Record<string, StripePriceConfig>;
  /** Let Stripe Tax work out and add tax at Checkout. Default false. */
  tax?: boolean;
  /** Show Checkout's promotion code box. Default false. */
  promotionCodes?: boolean;
}

export interface BillingFile {
  entitlements: Record<string, Entitlement>;
  stripe?: StripeConfig;
}

export const STRIPE_INTERVALS = ["day", "week", "month", "year"];

export type EntitlementKey<F extends BillingFile> = Extract<keyof F["entitlements"], string>;

/** Problems with a billing.json, or none. */
export function checkBilling(file: unknown): string[] {
  const problems: string[] = [];
  const entitlements = (file as BillingFile | null)?.entitlements;
  if (!entitlements || typeof entitlements !== "object" || Array.isArray(entitlements)) return ['needs an "entitlements" object'];
  if (Object.keys(entitlements).length === 0) problems.push("has no entitlements");
  for (const [key, e] of Object.entries(entitlements)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) problems.push(`entitlement "${key}" should be snake_case`);
    if (!Array.isArray(e?.products) || e.products.length === 0) problems.push(`entitlement "${key}" needs products`);
    else if (e.products.some((p) => typeof p !== "string" || p.length === 0)) problems.push(`entitlement "${key}" has a product that isn't an id`);
    if (e?.household !== undefined && typeof e.household !== "boolean") problems.push(`entitlement "${key}": household is true or false`);
    if (e?.name !== undefined && (typeof e.name !== "string" || e.name.length === 0)) problems.push(`entitlement "${key}": name is text`);
  }
  const stripe = (file as BillingFile).stripe;
  if (stripe !== undefined) {
    const prices = stripe?.prices;
    if (!prices || typeof prices !== "object" || Array.isArray(prices)) problems.push('stripe needs a "prices" object');
    else {
      const sold = new Set(Object.values(entitlements).flatMap((e) => (Array.isArray(e?.products) ? e.products : [])));
      for (const [id, p] of Object.entries(prices)) {
        if (!sold.has(id)) problems.push(`stripe price "${id}" isn't a product of any entitlement`);
        if (!Number.isInteger(p?.amount) || p.amount <= 0) problems.push(`stripe price "${id}": amount is a whole number of cents`);
        if (typeof p?.currency !== "string" || !/^[a-z]{3}$/.test(p.currency)) problems.push(`stripe price "${id}": currency is three lower-case letters`);
        if (!STRIPE_INTERVALS.includes(p?.every)) problems.push(`stripe price "${id}": every is ${STRIPE_INTERVALS.join(", ")}`);
      }
    }
  }
  return problems;
}

/** The entitlements a product unlocks. */
export function entitlementsOf(file: BillingFile, productId: string): string[] {
  return Object.entries(file.entitlements)
    .filter(([, e]) => e.products.includes(productId))
    .map(([key]) => key);
}
