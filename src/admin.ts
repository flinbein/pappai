import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "./store.ts";
import { issueCode, initializeAuth } from "./auth.ts";

const args = process.argv.slice(2);
const [action, selector, id] = args;
const userId = action === "otp" && args.length === 3 && selector === "--user-id" && id ? id : undefined;
const email = args.length === 2 ? selector?.trim().toLowerCase() : undefined;
if (!["admin","otp"].includes(action) || (!userId && (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)))) {
  console.error("Usage: node src/admin.ts admin EMAIL | otp --user-id ID | otp EMAIL");
  process.exit(1);
}
const location = resolve(process.env.PAPPAI_DB || "data/pappai.sqlite");
mkdirSync(dirname(location),{recursive:true});
const db = new DatabaseSync(location);
try {
  const store = new Store(db);
  initializeAuth(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const matches = action === "otp" && email ? store.usersByEmail(email) : [];
    if (matches.length > 1) throw new Error("Multiple accounts use that email. Use otp --user-id ID.");
    const account = action === "admin" ? store.ensureAdmin(email!) : userId ? store.get(userId) : matches[0];
    if (account?.type !== "user") throw new Error("Account not found");
    const code = issueCode(db,account.id,action === "admin");
    db.exec("COMMIT");
    console.log(code);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Admin command failed");
  process.exitCode = 1;
} finally {
  db.close();
}
