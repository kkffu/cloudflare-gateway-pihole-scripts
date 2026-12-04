import { planRestore, readSnapshot } from "./lib/recovery.js";

if (process.argv.length !== 4) {
  throw new Error("Usage: npm run restore-preview -- BEFORE.json CURRENT.json");
}
const [before, current] = await Promise.all(process.argv.slice(2).map(readSnapshot));
const plan = planRestore(before, current);
console.log("Offline recovery preview only; no Cloudflare requests");
for (const x of plan.changes) {
  console.log(`${x.name}: +${x.append.length} / -${x.remove.length} / descriptions ${x.descriptions.length}`);
}
if (plan.requiresManualReview) {
  console.log(`Manual review: ${plan.newLists.length} new, ${plan.missingOrRenamed.length} missing or renamed; no lists are deleted.`);
}
if (!plan.changes.length && !plan.requiresManualReview) console.log("No recovery changes needed.");
