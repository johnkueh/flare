// Types for stripe.mjs, for the tests and anyone scripting the setup.
export const STRIPE_API_VERSION: string;
export const WEBHOOK_EVENTS: string[];
export function isLiveKey(key: string): boolean;
export function isStripeKey(key: string): boolean;
export function checkStripeConfig(file: unknown): string[];

export interface SetupOptions {
  file: unknown;
  key: string;
  webhookUrl?: string;
  rotate?: boolean;
  dryRun?: boolean;
  fetch?: typeof fetch;
}
export function setup(options: SetupOptions): Promise<{
  live: boolean;
  done: { kind: "same" | "product" | "price" | "portal" | "webhook"; text: string }[];
  webhookSecret: string | null;
}>;
export function check(options: Omit<SetupOptions, "rotate" | "dryRun">): Promise<{ live: boolean; lines: { ok: boolean; text: string }[] }>;
