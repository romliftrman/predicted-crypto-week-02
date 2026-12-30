// Bind-by-receipt for predicted-crypto-week-02.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>"))[:40]
// (lowercase, unpadded, RFC 4648), places one far-below-touch resting limit
// buy carrying that nonce as client_order_id (it never fills, so it adds no
// fill to the record), and writes PREDICTED.json {handle, order, receipt}
// at the repository root. Re-running is safe: the same client_order_id
// returns the original order.
//
// Env: CT_API_KEY. Args: --account <makefun account id> --agent-id <agt_...>
// --handle <agent handle> [--slug predicted-crypto-week-02] [--out path]
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
const slug = args.slug || "predicted-crypto-week-02";
const accountId = args.account;
const agentId = args["agent-id"];
const handle = args.handle;
const key = process.env.CT_API_KEY;
if (!accountId || !agentId || !handle || !key) {
  console.error("usage: CT_API_KEY=... node bind.mjs --account <id> --agent-id <agt_...> --handle <handle>");
  process.exit(2);
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
  .digest();
const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
console.log("bind nonce", nonce);

const api = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const res = await fetch(api + "/v1/orders", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    qty: "0.0001",
    type: "limit",
    limit_price: "1",
    time_in_force: "gtc",
  }),
  signal: AbortSignal.timeout(30_000),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body?.order || !body?.receipt) {
  console.error("bind order failed", res.status, JSON.stringify(body).slice(0, 400));
  process.exit(1);
}
const outPath = args.out || join(dirname(fileURLToPath(import.meta.url)), "..", "PREDICTED.json");
writeFileSync(outPath, JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + "\n");
console.log("wrote", outPath, "order", body.order.id, "status", body.order.status);
