import { expect, it, vi } from "vitest";
import type { Database, DatabaseClient } from "../src/db/pool.js";
import { MembershipPublication } from "../src/pricing/membership-publication.js";

// The legacy staff login can see catalog tables only. No migration grant is
// needed for the dashboard and the publication status must still be readable.
it.each([0, 3, 4, 5, 6, 7])("keeps reports unavailable with %i visible tables but no refund request marker", async visible => {
  const query = vi.fn((sql:string) => {
    if (sql.includes("information_schema.tables")) return Promise.resolve({ rows: Array.from({length:visible},()=>({})) });
    if (sql.includes("from schema_migrations") && visible < 7) throw new Error("Access denied");
    if (sql.includes("from schema_migrations")) return Promise.resolve({rows:[{name:"000023_membership_funding"}]});
    if (/from (schema_migrations|pricing_products)/.test(sql)) return Promise.resolve({rows:[]});
    throw new Error("Unexpected read");
  });
  const client = {query} as DatabaseClient;
  const db:Database = {
    ...client, withTransaction:operation=>operation(client), close:async()=>{},
  };
  const service = new MembershipPublication(db);
  expect(await service.status()).toMatchObject({schemaReady:false, active:null, candidate:null});
  expect(await service.summary()).toEqual({available:false});
  expect(await service.receipts(1)).toEqual({available:false});
  expect(query.mock.calls.some(([sql])=>sql.includes("from schema_migrations"))).toBe(visible===7);
});
