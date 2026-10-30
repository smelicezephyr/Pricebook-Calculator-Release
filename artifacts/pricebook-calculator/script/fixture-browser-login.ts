/** Issues short-lived Clerk tickets ONLY for pre-existing marked sandbox fixtures.
 * No identity creation, metadata mutation, role assignment or login bypass.
 * Tokens are written to a private /tmp file, never stdout or project artifacts.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { clerkClient } from "@clerk/express";
import { pool } from "../server/db";
(async()=>{
  assert.equal(process.env.NODE_ENV,"development");
  const state=JSON.parse(await readFile("/tmp/pbc-approved-acceptance.json","utf8"));
  const tickets:Record<string,unknown>={};
  for(const key of ["owner","member-a"]){
    const fixture=state.users[key];
    assert.ok(fixture?.id&&fixture.clerkId);
    const {rows:[local]}=await pool.query("SELECT id,clerk_user_id,platform_role,app_status FROM users WHERE id=$1",[fixture.id]);
    assert.equal(local?.clerk_user_id,fixture.clerkId);
    assert.equal(local.platform_role,"none");
    assert.equal(local.app_status,"active");
    const identity=await clerkClient.users.getUser(fixture.clerkId);
    assert.equal(identity.externalId,`${state.tag}-${key}`);
    assert.equal(identity.publicMetadata.test_fixture,true);
    assert.equal(identity.publicMetadata.fixture_tag,state.tag);
    const ticket=await clerkClient.signInTokens.createSignInToken({userId:identity.id,expiresInSeconds:900});
    tickets[key]={userId:identity.id,localUserId:fixture.id,token:ticket.token};
  }
  await writeFile("/tmp/pbc-browser-fixture-tickets.json",JSON.stringify(tickets),{mode:0o600});
  console.log("Two existing marked fixture identities verified; 900-second Clerk sign-in tickets stored privately.");
  await pool.end();
})().catch(async()=>{console.error("Fixture-only login preflight failed; no identity creation fallback exists.");await pool.end();process.exitCode=1;});
