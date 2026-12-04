import { confirm } from "@inquirer/prompts";

import { prisma } from "../src/lib/prisma.js";

// One-off fix: a member-submitted claim was marked RETURNED ("needs correction"), but members
// can no longer resubmit (that entry point was removed) and there is no existing route to move a
// claim back out of a reviewed status -- /submissions/:id/review only accepts claims that are
// still PENDING. This resets one claim by id back to its pre-review state so it can go through
// /submissions/:id/review again (approve/return/reject).
//
// Run with:
//   npx tsx scripts/reopen-returned-claim.ts --id=123 --dry-run
//   npx tsx scripts/reopen-returned-claim.ts --id=123

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const idArg = args.find((a) => a.startsWith("--id="))?.slice("--id=".length);
const id = idArg ? Number(idArg) : NaN;
if (!Number.isInteger(id)) throw new Error("Pass --id=<claim id>");

async function main() {
  const claim = await prisma.externalClaimSubmission.findUnique({
    where: { id },
    include: { member: { select: { fullName: true } } },
  });
  if (!claim) throw new Error(`No claim #${id} found`);

  console.log(
    `#${claim.id}  ${claim.claimType}  ${claim.member.fullName}  status=${claim.status}  deliveryState=${claim.deliveryState}  reviewedAt=${claim.reviewedAt?.toISOString() ?? "null"}`,
  );
  if (claim.status !== "RETURNED") {
    throw new Error(`Claim #${id} is ${claim.status}, not RETURNED -- refusing to touch it`);
  }

  if (dryRun) {
    console.log("\nDry run only -- would reset status to PENDING, clear review fields.");
    return;
  }

  const proceed = await confirm({
    message: `Reset claim #${id} (${claim.member.fullName}) back to PENDING for re-review?`,
    default: false,
  });
  if (!proceed) {
    console.log("No changes made.");
    return;
  }

  const updated = await prisma.externalClaimSubmission.update({
    where: { id },
    data: {
      status: "PENDING",
      reviewedById: null,
      reviewNote: null,
      reviewedAt: null,
      errorMessage: null,
    },
  });
  console.log(`\nDone. Claim #${id} is now status=${updated.status}.`);
}

main()
  .catch((error) => {
    if (error instanceof Error && error.name === "ExitPromptError") {
      console.log("\nCancelled. No changes made.");
      return;
    }
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
