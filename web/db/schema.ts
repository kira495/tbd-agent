import { sql } from "drizzle-orm";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().default("legacy"),
  intentId: text("intent_id").notNull(),
  provider: text("provider").notNull(),
  capability: text("capability").notNull(),
  mode: text("mode").notNull(),
  fault: text("fault").notNull(),
  status: text("status").notNull(),
  contractJson: text("contract_json").notNull(),
  receiptJson: text("receipt_json").notNull(),
  traceJson: text("trace_json").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("idx_runs_owner_created").on(table.ownerId, table.createdAt),
]);
