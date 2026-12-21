import type { GovernancePolicy } from "@paperclipai/shared";
import { check, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";

export const governancePolicyRevisions = pgTable("governance_policy_revisions", {
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  policy: jsonb("policy").$type<GovernancePolicy>().notNull(),
  authorizedBy: text("authorized_by").notNull(),
  authorizedAt: timestamp("authorized_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.companyId, table.revision] }),
  check("governance_policy_revision_positive", sql`${table.revision} > 0`),
]);
