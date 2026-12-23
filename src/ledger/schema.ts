import { z } from "zod";

/**
 * A feature ledger says what an application does, in the analyst's own words, with a pointer to the place in the
 * artifact that shows it. The same format describes the application under study and the one being built, so the two
 * can be compared.
 */
export const LEDGER_FORMAT = "real-everything/feature-ledger";

const id = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, "lower-case words joined by . or -").max(100);
const line = z.string().trim().min(1).max(600);

export const evidenceSchema = z.strictObject({
  file: z.string().min(1).describe("Path inside the analysed application, or in the project for a ledger of your own app"),
  line: z.int().positive().optional(),
  column: z.int().positive().optional(),
  offset: z.int().nonnegative().optional(),
  note: z.string().max(300).optional().describe("What the place shows, never a copy of it"),
});

export const featureSchema = z.strictObject({
  id,
  area: id,
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1500),
  kind: z.enum(["feature", "screen", "flow", "setting", "shortcut", "integration", "platform", "visual", "data"]),
  /** gated: shipped behind a flag, plan or role. */
  status: z.enum(["present", "partial", "gated", "planned", "absent"]),
  confidence: z.enum(["confirmed", "inferred", "unverified"]),
  priority: z.enum(["must", "should", "could"]).optional(),
  platforms: z.array(z.enum(["win32", "darwin", "linux", "web", "ios", "android"])).optional(),
  behaviour: z.array(line).default([]).describe("Rules, states and limits"),
  measures: z.array(z.strictObject({ name: z.string().min(1).max(120), value: z.string().min(1).max(200) })).default([]).describe("Sizes, durations, keys and other measured values"),
  acceptance: z.array(line).default([]).describe("Statements a tester can check"),
  gaps: z.array(line).default([]).describe("What the evidence does not settle"),
  evidence: z.array(evidenceSchema).default([]),
  related: z.array(id).default([]),
  matches: z.array(id).default([]).describe("In the ledger of your own app: ids of the reference features this one covers"),
});

export const ledgerSchema = z.strictObject({
  format: z.literal(LEDGER_FORMAT),
  formatVersion: z.literal(1),
  subject: z.strictObject({
    name: z.string().min(1),
    version: z.string().min(1),
    platform: z.string().optional(),
    artifacts: z.array(z.strictObject({ file: z.string().min(1), bytes: z.int().nonnegative().optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() })).max(200).default([]),
  }),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  method: z.string().max(2000).optional().describe("How the ledger was made and what was off limits"),
  areas: z.array(z.strictObject({ id, name: z.string().min(1).max(80), summary: z.string().max(1500).optional() })).max(500),
  features: z.array(featureSchema).max(20_000),
  unknowns: z.array(z.strictObject({ question: line, howToSettle: line.optional() })).default([]),
});

export type Feature = z.output<typeof featureSchema>;
export type Ledger = z.output<typeof ledgerSchema>;
export type LedgerInput = z.input<typeof ledgerSchema>;
