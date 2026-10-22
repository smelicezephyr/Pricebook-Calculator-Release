// Operator-only procedure: never exposed through HTTP or normal user settings.
// Run in the target environment: pnpm exec tsx script/revoke-platform-admin.ts user_...
import { pool } from "../server/db";
import { audit } from "../server/platformSecurity";

async function main() {
  const identity=process.argv[2];
  if(!identity || !/^user_[A-Za-z0-9]+$/.test(identity))throw new Error("Pass the exact Clerk user ID to revoke.");
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows}=await client.query("SELECT id FROM users WHERE clerk_user_id=$1 AND platform_role='super_admin' FOR UPDATE",[identity]);
    if(!rows[0])throw new Error("No matching Super Administrator account. Nothing changed.");
    await client.query("UPDATE users SET platform_role='none' WHERE id=$1",[rows[0].id]);
    await client.query("UPDATE platform_support_sessions SET ended_at=now() WHERE actor_user_id=$1 AND ended_at IS NULL",[rows[0].id]);
    await audit(client,null,"super_admin.revoked",null,rows[0].id,
      "Operator-controlled server-side revocation",{method:"server_operator"});
    await client.query("COMMIT");
    console.info("Super Administrator role revoked. Existing bootstrap markers remain consumed.");
  } catch(error) {await client.query("ROLLBACK");throw error;}
  finally {client.release();await pool.end();}
}
main().catch(()=>{console.error("Revocation failed; no privilege changes committed.");process.exitCode=1;});
