#!/usr/bin/env node
// flare-billing: set up and check an app's web billing on Stripe (BILLING.md).
//
//   npx flare-billing stripe setup [billing.json] --webhook https://<worker>/v1/billing/stripe/webhook
//       makes the products, prices, customer portal settings and webhook that
//       billing.json describes. Run it again after changing billing.json.
//       --dry-run   say what would change, and change nothing
//       --rotate    replace the webhook endpoint, for a new signing secret
//       --out <path>  where a new webhook secret is written (default ./STRIPE_WEBHOOK_SECRET)
//       --live      needed with a live key, so a test run never touches real money
//   npx flare-billing stripe check [billing.json] [--webhook <url>]
//       what Stripe has against billing.json
//
// The key comes from STRIPE_SECRET_KEY in the environment, never an argument.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, isLiveKey, setup } from "./stripe.mjs";

const [area, command, ...argv] = process.argv.slice(2);

const flags = {};
const rest = [];
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) {
    rest.push(argv[i]);
    continue;
  }
  const name = argv[i].slice(2);
  const next = argv[i + 1];
  flags[name] = next === undefined || next.startsWith("--") ? true : (i++, next);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

const usage = "Usage: flare-billing stripe setup|check [billing.json] [--webhook <url>] [--dry-run] [--rotate] [--out <path>] [--live]";
if (area !== "stripe" || !["setup", "check"].includes(command)) fail(usage);

const configPath = rest[0] ?? "billing.json";
let file;
try {
  file = JSON.parse(readFileSync(resolve(configPath), "utf8"));
} catch (error) {
  fail(`Couldn't read ${configPath}: ${error.message}`);
}

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key) fail("Set STRIPE_SECRET_KEY in the environment (a test key, sk_test_…, to try it).");
if (isLiveKey(key) && !flags.live && command === "setup" && !flags["dry-run"]) {
  fail("That's a live key. Add --live to make real products, prices and a webhook, or --dry-run to look first.");
}
const webhookUrl = typeof flags.webhook === "string" ? flags.webhook : undefined;
const mode = isLiveKey(key) ? "live mode" : "test mode";

try {
  if (command === "check") {
    const result = await check({ file, key, webhookUrl });
    console.log(`Stripe, ${mode}`);
    for (const line of result.lines) console.log(`${line.ok ? "✓" : "✗"} ${line.text}`);
    if (result.lines.some((l) => !l.ok)) process.exitCode = 1;
  } else {
    const dryRun = Boolean(flags["dry-run"]);
    const result = await setup({ file, key, webhookUrl, rotate: Boolean(flags.rotate), dryRun });
    console.log(`Stripe, ${mode}${dryRun ? " (dry run)" : ""}`);
    for (const step of result.done) console.log(`${step.kind === "same" ? "✓" : "+"} ${step.text}`);
    if (!webhookUrl) console.log("… no --webhook given, so no webhook was set up");
    if (result.webhookSecret) {
      const out = resolve(typeof flags.out === "string" ? flags.out : "STRIPE_WEBHOOK_SECRET");
      writeFileSync(out, result.webhookSecret, { mode: 0o600 });
      console.log(`\nThe webhook's signing secret is in ${out} (Stripe shows it once). Put it on the Worker and delete the file:`);
      console.log("  npx wrangler secret put STRIPE_WEBHOOK_SECRET < STRIPE_WEBHOOK_SECRET && rm STRIPE_WEBHOOK_SECRET");
      console.log("The Worker also needs STRIPE_SECRET_KEY, the key this ran with (or a restricted one).");
    }
  }
} catch (error) {
  fail(error.message);
}
