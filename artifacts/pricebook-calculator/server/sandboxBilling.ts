import {pool} from "./db";
import {pricingMode} from "./billingEnvironment";

/** No public enrollment endpoint. Only explicitly approved, expiring fixtures. */
export async function sandboxFixtureTag(workspaceId:number):Promise<string|null>{
  if(pricingMode()!=="test")return null;
  const {rows:[row]}=await pool.query(`SELECT a.fixture_tag FROM billing_sandbox_workspaces a
    JOIN workspaces w ON w.id=a.workspace_id AND w.owner_user_id=a.owner_user_id
    WHERE a.workspace_id=$1 AND a.authorized_until>now()
    AND w.name LIKE 'SANDBOX ONLY — %'`,[workspaceId]);
  return row?.fixture_tag??null;
}
export async function customerCheckoutAllowed(workspaceId:number){
  const {rows:[launch]}=await pool.query("SELECT customer_checkout_enabled FROM billing_launch_state WHERE id=1");
  return launch?.customer_checkout_enabled===true||!!await sandboxFixtureTag(workspaceId);
}
export async function fixtureMetadata(workspaceId:number):Promise<Record<string,string>>{
  const tag=await sandboxFixtureTag(workspaceId);
  return tag?{test_fixture:"true",fixture_tag:tag,pricing_mode:"test"}:{};
}
