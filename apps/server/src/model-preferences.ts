import type { Pool, PoolClient } from 'pg'

export async function defaultGatewayModel(db:Pool|PoolClient,workspace:string) {
  const {rows:[selected]}=await db.query<{alias:string}>(`
    SELECT alias FROM vacp_gateway_routes WHERE workspace_id=$1 AND enabled AND is_default
  `,[workspace])
  return selected?.alias
}
