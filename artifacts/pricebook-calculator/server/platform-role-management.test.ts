import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { changePlatformRole, isSoleBootstrapOwner } from "./platformRoleManagement";

function fixture() {
  const accounts = new Map<number, { platform_role: string; app_status: string; clerk_user_id: string | null }>([
    [1, { platform_role: "super_admin", app_status: "active", clerk_user_id: "user_MOCK_OWNER" }],
    [2, { platform_role: "none", app_status: "active", clerk_user_id: "user_MOCK_TARGET" }],
    [3, { platform_role: "super_admin", app_status: "active", clerk_user_id: "user_MOCK_DELEGATE" }],
  ]);
  const audits: { action: string; actor: number; target: number }[] = [];
  const endedSupport: number[] = [];
  // In-memory SQL harness only. Never changes real roles or the live bootstrap.
  const client = { query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_advisory")) return { rows: [] };
    if (sql === "SELECT user_id FROM platform_bootstrap_grants") return { rows: [{ user_id: 1 }] };
    if (sql.startsWith("SELECT ") && sql.includes("FROM users")) {
      const row = accounts.get(Number(params[0]));
      return { rows: row ? [{ ...row }] : [] };
    }
    if (sql.startsWith("UPDATE users")) {
      accounts.get(Number(params[1]))!.platform_role = String(params[0]);
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE platform_support_sessions")) {
      endedSupport.push(Number(params[0]));
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO platform_audit_logs")) {
      audits.push({ actor: Number(params[0]), action: String(params[1]), target: Number(params[3]) });
      return { rows: [] };
    }
    throw new Error("Unexpected test query");
  } } as unknown as Pick<PoolClient, "query">;
  return { client, accounts, audits, endedSupport };
}

test("only the single original bootstrap owner can manage platform roles", () => {
  assert.equal(isSoleBootstrapOwner([{ user_id: 1 }], 1), true);
  assert.equal(isSoleBootstrapOwner([{ user_id: 1 }], 3), false);
  assert.equal(isSoleBootstrapOwner([], 1), false);
  assert.equal(isSoleBootstrapOwner([{ user_id: 1 }, { user_id: 3 }], 1), false);
});

test("owner grants an existing verified identity explicitly and once", async () => {
  const f = fixture();
  const verifiedIds: string[] = [];
  const verify = async (id: string) => { verifiedIds.push(id); return true; };
  assert.deepEqual(await changePlatformRole(f.client,1,2,"super_admin","Confirmed additional administrator",verify), { ok:true,changed:true });
  assert.deepEqual(verifiedIds,["user_MOCK_TARGET"]);
  assert.equal(f.accounts.get(2)!.platform_role,"super_admin");
  assert.deepEqual(f.audits,[{actor:1,action:"super_admin.owner_granted",target:2}]);
  assert.deepEqual(await changePlatformRole(f.client,1,2,"super_admin","Repeated confirmed assignment",verify), { ok:true,changed:false });
  assert.equal(f.audits.length,1);
});

test("delegated administrators cannot grant peers or revoke the owner", async () => {
  const f = fixture();
  for (const [target, role] of [[2,"super_admin"],[1,"none"]] as const) {
    const result=await changePlatformRole(f.client,3,target,role,"Unauthorized delegate attempt",async()=>true);
    assert.ok("error" in result && result.status===403);
  }
  assert.equal(f.accounts.get(2)!.platform_role,"none");
  assert.equal(f.accounts.get(1)!.platform_role,"super_admin");
  assert.equal(f.audits.length,0);
});

test("the owner's own access is protected, and inactive owners cannot grant", async () => {
  const f=fixture();
  let result=await changePlatformRole(f.client,1,1,"none","Attempt to revoke original owner",async()=>true);
  assert.ok("error" in result && result.status===409);
  f.accounts.get(1)!.app_status="suspended";
  result=await changePlatformRole(f.client,1,2,"super_admin","Suspended owner attempt",async()=>true);
  assert.ok("error" in result && result.status===403);
});

test("unverified, suspended, and non-provider accounts cannot receive grants", async () => {
  const f=fixture();
  let result=await changePlatformRole(f.client,1,2,"super_admin","Provider verification failed",async()=>false);
  assert.ok("error" in result && result.status===409);
  f.accounts.get(2)!.clerk_user_id=null;
  result=await changePlatformRole(f.client,1,2,"super_admin","No verified provider identity",async()=>true);
  assert.ok("error" in result && result.status===409);
  f.accounts.get(2)!.clerk_user_id="user_MOCK_TARGET";
  f.accounts.get(2)!.app_status="suspended";
  result=await changePlatformRole(f.client,1,2,"super_admin","Target account is suspended",async()=>true);
  assert.ok("error" in result && result.status===409);
  assert.equal(f.accounts.get(2)!.platform_role,"none");
  assert.equal(f.audits.length,0);
});

test("revocation preserves account access, ends support, and is audited", async () => {
  const f=fixture();
  assert.deepEqual(await changePlatformRole(f.client,1,3,"none","Revoke delegated platform access",async()=>false),{ok:true,changed:true});
  assert.equal(f.accounts.get(3)!.platform_role,"none");
  assert.equal(f.accounts.get(3)!.app_status,"active");
  assert.deepEqual(f.endedSupport,[3]);
  assert.deepEqual(f.audits,[{actor:1,action:"super_admin.owner_revoked",target:3}]);
});
