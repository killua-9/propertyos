/* Used by the hosted demo on start-up: seeds the demo data only when the
 * database is empty, so restarts don't wipe what visitors changed. */
import { execSync } from "node:child_process";
import { db } from "../src/lib/db";

async function main() {
  const orgs = await db.organization.count();
  await db.$disconnect();
  if (orgs > 0) {
    console.log(`Database already has ${orgs} organisation(s), skipping seed.`);
    return;
  }
  console.log("Empty database, loading demo data...");
  execSync("npx tsx prisma/seed.ts", { stdio: "inherit" });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
