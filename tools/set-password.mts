// Sets (or replaces) the sign-in password for one existing member, typed at the keyboard here.
// The password is never shown, never put on the command line and never stored in plain text.
// Usage:  tsx tools/set-password.mts someone@example.com
// Reads DATABASE_URL from the environment. Never touches Base44.
import { fileURLToPath } from "node:url";
import path from "node:path";
import { hashPassword } from "../server/auth.ts";

type Q = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };

export async function setPassword(db: Q, emailRaw: string, password: string) {
  const email = emailRaw.trim().toLowerCase();
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  const u = await db.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email]);
  if (!u.rows[0]) throw new Error(`no member with that email`);
  await db.query(
    `INSERT INTO auth_credentials(user_id,email,password_hash) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET password_hash=EXCLUDED.password_hash, reset_token_hash=NULL, reset_expires=NULL, updated_date=now()`,
    [u.rows[0].id, email, hashPassword(password)]);
  return u.rows[0].id as string;
}

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin; let buf = "";
    stdin.setRawMode?.(true); stdin.resume(); stdin.setEncoding("utf8");
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") { stdin.setRawMode?.(false); stdin.pause(); stdin.off("data", onData); process.stdout.write("\n"); return resolve(buf); }
        if (c === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") buf = buf.slice(0, -1); else buf += c;
      }
    };
    stdin.on("data", onData);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const email = process.argv[2];
  if (!email) { console.error("usage: tsx tools/set-password.mts <member email>"); process.exit(2); }
  const pw = await askHidden("New password (nothing shows as you type): ");
  const again = await askHidden("Type it again: ");
  if (pw !== again) { console.error("The two did not match. Nothing was changed."); process.exit(1); }
  const pg = (await import("pg")).default; const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try { await setPassword({ query: (s, p) => pool.query(s, p) as any }, email, pw); console.log("Done. That member can now sign in with the new password."); }
  catch (e: any) { console.error("Not changed:", e.message); process.exitCode = 1; }
  await pool.end();
}
