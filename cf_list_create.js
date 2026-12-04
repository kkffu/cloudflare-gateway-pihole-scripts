import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { applyZeroTrustListPlan, planZeroTrustListSync, synchronizeZeroTrustLists } from "./lib/api.js";
import {
  ACCOUNT_ID,
  API_HOST,
  API_TOKEN,
  DEBUG,
  DRY_RUN,
  LIST_ITEM_LIMIT,
  LIST_ITEM_SIZE,
  PROCESSING_FILENAME,
} from "./lib/constants.js";
import { normalizeDomain } from "./lib/helpers.js";
import { buildSnapshot, readSnapshot, writeSnapshot } from "./lib/recovery.js";
import {
  extractDomain,
  isComment,
  isValidDomain,
  memoize,
  notifyWebhook,
  readFile,
} from "./lib/utils.js";

const flags = process.argv.slice(2);
const preview = flags.includes("--preview");
const details = flags.includes("--details");
const destinations = flags.filter(flag => flag.startsWith("--snapshot="));
const baselineFlags = flags.filter(flag => flag.startsWith("--apply-after-snapshot="));
const snapshotPath = destinations[0]?.slice("--snapshot=".length);
const baselinePath = baselineFlags[0]?.slice("--apply-after-snapshot=".length);
if (flags.some(flag => !["--preview", "--details"].includes(flag) &&
    !flag.startsWith("--snapshot=") && !flag.startsWith("--apply-after-snapshot=")) ||
    destinations.length > 1 || baselineFlags.length > 1 ||
    (destinations.length && !snapshotPath) || (baselineFlags.length && !baselinePath) ||
    ((details || snapshotPath) && !preview) || (baselinePath && (preview || DRY_RUN))) {
  throw new Error("Usage: node cf_list_create.js [--preview [--details] [--snapshot=FILE] | --apply-after-snapshot=FILE]");
}

const allowlistFilename = existsSync(PROCESSING_FILENAME.OLD_ALLOWLIST)
  ? PROCESSING_FILENAME.OLD_ALLOWLIST
  : PROCESSING_FILENAME.ALLOWLIST;
const blocklistFilename = existsSync(PROCESSING_FILENAME.OLD_BLOCKLIST)
  ? PROCESSING_FILENAME.OLD_BLOCKLIST
  : PROCESSING_FILENAME.BLOCKLIST;
const allowlist = new Map();
const blocklist = new Map();
const domains = [];
let processedDomainCount = 0;
let unnecessaryDomainCount = 0;
let duplicateDomainCount = 0;
let allowedDomainCount = 0;
const memoizedNormalizeDomain = memoize(normalizeDomain);

// Check if the blocklist.txt and allowlist.txt files exist
for (const filename of [allowlistFilename, blocklistFilename]) {
  if (!existsSync(filename)) {
    console.error(`File not found: ${filename}. Please create a block/allowlist first, or run download_lists.js to download the recommended lists.`);
    process.exit(1);
  }
}

// Read allowlist
console.log(`Processing ${allowlistFilename}`);
await readFile(resolve(`./${allowlistFilename}`), (line) => {
  const _line = line.trim();

  if (!_line) return;

  if (isComment(_line)) return;

  const domain = memoizedNormalizeDomain(_line, true);

  if (!isValidDomain(domain)) return;

  allowlist.set(domain, 1);
});

// Read blocklist
console.log(`Processing ${blocklistFilename}`);
await readFile(resolve(`./${blocklistFilename}`), (line, rl) => {
  if (domains.length === LIST_ITEM_LIMIT) {
    return;
  }

  const _line = line.trim();

  if (!_line) return;

  // Check if the current line is a comment in any format
  if (isComment(_line)) return;

  // Remove prefixes and suffixes in hosts, wildcard or adblock format
  const domain = memoizedNormalizeDomain(_line);

  // Check if it is a valid domain which is not a URL or does not contain
  // characters like * in the middle of the domain
  if (!isValidDomain(domain)) return;

  processedDomainCount++;

  if (allowlist.has(domain)) {
    if (DEBUG) console.log(`Found ${domain} in allowlist - Skipping`);
    allowedDomainCount++;
    return;
  }

  if (blocklist.has(domain)) {
    if (DEBUG) console.log(`Found ${domain} in blocklist already - Skipping`);
    duplicateDomainCount++;
    return;
  }

  // Get all the levels of the domain and check from the highest
  // because we are blocking all subdomains
  // Example: fourth.third.example.com => ["example.com", "third.example.com", "fourth.third.example.com"]
  for (const item of extractDomain(domain).slice(1)) {
    // Check for any higher level domain matches in the allowlist
    if (allowlist.has(item)) {
      if (DEBUG) console.log(`Found parent domain ${item} in allowlist - Skipping ${domain}`);
      allowedDomainCount++;
      return;
    }

    if (!blocklist.has(item)) continue;

    // The higher-level domain is already blocked
    // so it's not necessary to block this domain
    if (DEBUG) console.log(`Found ${item} in blocklist already - Skipping ${domain}`);
    unnecessaryDomainCount++;
    return;
  }

  blocklist.set(domain, 1);
  domains.push(domain);

  if (domains.length === LIST_ITEM_LIMIT) {
    console.log(
      "Maximum number of blocked domains reached - Stopping processing blocklist..."
    );
    rl.close();
  }
});

const numberOfLists = Math.ceil(domains.length / LIST_ITEM_SIZE);

console.log("\n\n");
console.log(`Number of processed domains: ${processedDomainCount}`);
console.log(`Number of duplicate domains: ${duplicateDomainCount}`);
console.log(`Number of unnecessary domains: ${unnecessaryDomainCount}`);
console.log(`Number of allowed domains: ${allowedDomainCount}`);
console.log(`Number of blocked domains: ${domains.length}`);
console.log(`Number of lists needed for these domains: ${numberOfLists}`);
console.log("\n\n");

if (preview || baselinePath) {
  if (!API_TOKEN || !ACCOUNT_ID) {
    throw new Error("Snapshot and preview require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  }
  // Use a dedicated GET-only transport: no Cloudflare writes, webhook callbacks or redirects.
  const fetchedItems = new Map();
  const readList = async (path) => {
    const response = await fetch(`${API_HOST}/accounts/${encodeURIComponent(ACCOUNT_ID)}/gateway${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Unable to read Cloudflare Gateway (HTTP ${response.status})`);
    const result = await response.json();
    if (!result.success || !Array.isArray(result.result)) {
      throw new Error("Cloudflare Gateway did not return a complete list response");
    }
    if (path === "/lists" && result.result_info?.total_count != null &&
        result.result_info.total_count !== result.result.length) {
      throw new Error("Cloudflare Gateway did not return all lists");
    }
    if ((snapshotPath || baselinePath) && path !== "/lists") {
      const match = /^\/lists\/([^/]+)\/items\?/.exec(path);
      if (!match) throw new Error("Unexpected list path in preview");
      fetchedItems.set(decodeURIComponent(match[1]), result.result);
    }
    return result;
  };
  const plan = await planZeroTrustListSync(domains, readList);
  const capture = () => buildSnapshot(ACCOUNT_ID, plan.cgpsLists.map(({ id, name }) => ({
    id, name, items: fetchedItems.get(id),
  })));
  if (baselinePath) {
    const baseline = await readSnapshot(resolve(baselinePath));
    if (baseline.checksum !== capture().checksum) {
      throw new Error("Gateway lists changed after the backup; no changes were applied. Re-run the workflow.");
    }
    await applyZeroTrustListPlan(plan);
  } else {
    if (snapshotPath) {
      const snapshot = capture();
      await writeSnapshot(resolve(snapshotPath), snapshot);
      console.log(`Saved a private snapshot of ${snapshot.lists.length} managed lists (local only).`);
    }
    console.log("Gateway list preview (read only; no changes applied)");
    console.log(`Total: +${plan.additionCount} / -${plan.removalCount}`);
    if (plan.blockedReason) console.log(`Apply blocked: ${plan.blockedReason}`);
    const report = (name, add, remove, state) => {
      console.log(`[${state}] ${name}: +${add.length} / -${remove.length}`);
      if (details) {
        for (const domain of add) console.log(`  + ${JSON.stringify(domain)}`);
        for (const domain of remove) console.log(`  - ${JSON.stringify(domain)}`);
      }
    };
    for (const list of plan.cgpsLists) {
      const patch = plan.patches[list.id];
      if (patch) report(list.name, (patch.append ?? []).map(item => item.value), patch.remove ?? [], "update");
    }
    for (let i = 0; i < plan.newItems.length; i += LIST_ITEM_SIZE) {
      report(`CGPS List - Chunk ${plan.nextListNumber + i / LIST_ITEM_SIZE}`,
        plan.newItems.slice(i, i + LIST_ITEM_SIZE), [], "new");
    }
    if (!plan.additionCount && !plan.removalCount) console.log("No list changes needed.");
  }
} else if (DRY_RUN) {
  console.log(
    "Dry run complete - no lists were created. If this was not intended, please remove the DRY_RUN environment variable and try again."
  );
} else {
  console.log(
    `Creating ${numberOfLists} lists for ${domains.length} domains...`
  );

  await synchronizeZeroTrustLists(domains);
  await notifyWebhook(
    `CF List Create script finished running (${domains.length} domains, ${numberOfLists} lists)`
  );
}
