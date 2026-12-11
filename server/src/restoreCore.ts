// Backup restore core — the single implementation of the backup
// payload schema, the restore preflight, the split/balance
// normalisation, and the restore plan + atomic-execution model,
// shared by the restorebackup action (server/src/actions.ts) and
// the extended accuracy fixtures (server/src/extendedFixtures.ts),
// so the fixture suite exercises the exact validation and
// normalisation the restore runs.
//
// Restore safety contract (cluster A):
//   1. FULL preflight before any write. The whole payload is
//      schema-validated (with the legacy defaults below applied),
//      the payload's own encryption key-check is verified against
//      the current key, the payload's authenticity MAC is checked
//      (S1: a carried MAC that does not verify refuses the
//      restore; no MAC restores labelled unauthenticated), every
//      enum is checked for membership, the ordinary writers'
//      value invariants are enforced (security round-2, finding
//      4: nonnegative amounts wherever a writer requires them,
//      typed settings parsed as their writers parse them), and
//      — since build v60 (packaged-parity F4) — every
//      backed-up field's own writer rule: string lengths,
//      ranges, and 0/1 flag representations via the shared
//      fieldValidators fragments the writers themselves use,
//      positive row ids, and no tax-bucket split on a property
//      or custodial account's balance. Deliberate exclusions
//      (named in the restorebackup contract text): settings
//      values other than the three scalar typed settings ride
//      as opaque blobs; and server-assigned values (sortOrder,
//      createdAt) are carried, not range-checked. The Net Worth
//      account `bucket` column is NOT excluded: since contract
//      v94 it is validated like every other field (see the
//      preflight's bucket rule below). And
//      intra-payload uniqueness + referential integrity are
//      checked. Any failure refuses the restore with zero writes.
//   2. The destructive replacement is ONE atomic batch: the wipe
//      and every insert land together or not at all.
//   3. Split/balance rule (E4): a balance row whose split is
//      non-empty is normalised — balanceCents is RECOMPUTED as the
//      sum of the split parts, exactly as every normal writer does
//      (nwBalanceRowValues in actions.ts), never trusted from the
//      payload. An unsplit row keeps its payload balanceCents.

import { z } from "@hatch/space-sdk";
import {
  backupFlagField,
  billNameField,
  billNotesField,
  category60Field,
  descriptionField,
  dueMonthField,
  fitIdField,
  longNoteField,
  nwAccountNameField,
  paidByField,
  snapshotNoteField,
  txnCategoryField,
} from "./fieldValidators";
import { NW_PROPERTY_KINDS, splitPartsOf } from "./nwCore";
import {
  hasReservedEncPrefix,
  isModelCiphertext,
} from "./encPrefixCore";
import {
classifyBackupAuthenticity,
type BackupAuthenticity,
} from "./backupMacCore";
import {
parseRothBlobRevision,
withRothBlobRevision,
} from "./rothRevisionCore";
import { daysInMonthOf } from "./spendingCore";

export const BACKUP_FORMAT = "monthly-spending-tracker-backup";
export const BACKUP_SCHEMA_VERSION = 1;

export const BACKUP_KEY_CHECK_SETTING = "encryption_key_check_v1";
export const BACKUP_KEY_CHECK_PLAINTEXT = "hatch-encryption-check-v1";

/* ---------------- Encrypted-at-rest settings (finding 3) ----------------
   The settings keys whose values are stored ENCRYPTED at rest by
   their ordinary writers. Export decrypts them so a backup can
   travel and restore under another key; the restore handler must
   therefore re-encrypt every one of them as it stores the
   restored rows — a key missing from this list is stored as the
   backup's PLAINTEXT until some later save happens to rewrite
   it. This list is the ONE definition: the restore handler's
   settings loop branches on isEncryptedAtRestSettingKey, and
   the accuracy fixtures pin the list's contents (security
   round-2, finding 3 — spending_import_settings_v1 was the
   omitted key: its Net Worth sibling was listed, it was not). */
export const IMPORT_SETTINGS_KEY = "spending_import_settings_v1";
export const NW_IMPORT_SETTINGS_KEY = "nw_import_settings_v1";
export const ENCRYPTED_AT_REST_SETTING_KEYS: readonly string[] = [
  "opening_reserve_cents",
  BACKUP_KEY_CHECK_SETTING,
  "retirement_calc_inputs_v1",
  "retirement_calc_baseline_v1",
  "roth_conversion_inputs_v1",
  IMPORT_SETTINGS_KEY,
  NW_IMPORT_SETTINGS_KEY,
  // The sticky entry defaults whose values are stored encrypted
  // (the paid-by label texts; their sibling paid-type key stores
  // a plaintext enum and is NOT listed). Added at build v60:
  // the packaged-parity F5 acceptance (install A → fresh
  // install B) caught these two riding a restore as the SOURCE
  // install's ciphertext, after which every dashboard load in
  // the importing install failed decryption — the same omission
  // class as the round-2 finding-3 key above.
  "entry_default_monthly_paid_from_v1",
  "entry_default_yearly_paid_name_v1",
  // The two financial JSON form-state blobs (build v90,
  // stored-data findings F2/F3): the December projection
  // console's saved inputs and the Roth/Playground UI-state
  // blob. Both writers encrypt them at rest with encryptStr;
  // both readers dual-read (a legacy plaintext record parses
  // as before, a ciphertext record decrypts first). Listing
  // them here is what makes a restore re-encrypt a backup's
  // plaintext value under the destination key instead of
  // storing it as plaintext until a later save rewrites it.
  "december_projection_v1",
  "roth_ui_state_v1",
  // The ticker strip's Alpaca key pair and symbol list
  // (2026-12-10): both writers store them encrypted with
  // encryptStr under these settings keys, so a restore must
  // re-encrypt a backup's plaintext values under the destination
  // key exactly like the blobs above.
  "alpaca_keys_v1",
  "ticker_strip_symbols_v1",
];

export function isEncryptedAtRestSettingKey(key: string): boolean {
  return ENCRYPTED_AT_REST_SETTING_KEYS.includes(key);
}

/* ------------------------- Payload schema -------------------------
   The exact shape exportbackup returns. Fields a current export
   always writes stay required; fields added after v1 backups were
   already in the wild carry legacy defaults, following the
   schema's existing pattern (custodial / splitPreTaxCents), so an
   older v1 backup missing them still validates and restores with
   the documented default instead of failing outright. */

export const backupYearlyExpense = z.object({
  id: z.number().int(),
  name: billNameField,
  frequency: z.string(),
  expectedCents: z.number().int(),
  // Build v60 (F4): the writers' due-month rule (1–12 or null)
  // is the shared dueMonthField — before v60 this was a bare int
  // and a payload dueMonth of 13 restored a value no writer
  // would ever store.
  dueMonth: dueMonthField,
  paidByType: z.string(),
  paidByName: paidByField,
  backfillBeforeFirstVersion: backupFlagField,
  category: category60Field,
  keepLightsOn: backupFlagField,
  createdAt: z.number(),
});
export const backupYearlyExpenseVersion = z.object({
  id: z.number().int(),
  expenseId: z.number().int(),
  expectedCents: z.number().int(),
  frequency: z.string(),
  effectiveFrom: z.string(),
  createdAt: z.number(),
});
export const backupTransaction = z.object({
  id: z.number().int(),
  date: z.string(),
  description: descriptionField,
  amountCents: z.number().int(),
  sourceType: z.string(),
  accountName: paidByField,
  kind: z.string(),
  category: txnCategoryField,
  yearlyExpenseId: z.number().int().nullable(),
  // Added with IM-5 (the OFX FITID a transaction was imported
  // with): backups from before it have no such field, so a
  // missing value restores as null (no bank id) — the same
  // treatment the later NW split columns above already carry.
  fitId: fitIdField.nullable().default(null),
  createdAt: z.number(),
});
export const backupMonthlySummary = z.object({
  month: z.string(),
  cashOutCents: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const backupMonthlyBill = z.object({
  id: z.number().int(),
  // Build v60 (F4): the writers' name rule (1–120 chars) is
  // the shared billNameField — before v60 this was a bare string
  // and an empty name restored a bill no writer would create.
  name: billNameField,
  amountCents: z.number().int(),
  paidBy: paidByField,
  notes: billNotesField.nullable(),
  category: category60Field,
  keepLightsOn: backupFlagField,
  collapsed: backupFlagField,
  createdAt: z.number(),
});
export const backupMonthlyBillVersion = z.object({
  id: z.number().int(),
  billId: z.number().int(),
  amountCents: z.number().int(),
  effectiveFrom: z.string(),
  createdAt: z.number(),
});
export const backupMonthlyOneOff = z.object({
  id: z.number().int(),
  month: z.string(),
  description: descriptionField,
  amountCents: z.number().int(),
  note: longNoteField.nullable(),
  createdAt: z.number(),
});
export const backupMonthlyCashOutItem = z.object({
  id: z.number().int(),
  month: z.string(),
  description: descriptionField,
  amountCents: z.number().int(),
  note: longNoteField.nullable(),
  // Added with the cash-out day: backups from before it have no
  // such field, so a missing value restores as day 1 — the same
  // default the migration backfilled every existing row with.
  // A PRESENT value is validated in preflight against the
  // item's month length, never defaulted or coerced.
  day: z.number().int().default(1),
  // Added with the cash-out item "Repeats every month" flag:
  // backups from before it have no such field, so a missing
  // value restores as 0 (does not repeat) — the same default
  // the migration gave every existing row.
  recurring: backupFlagField.default(0),
  createdAt: z.number(),
});
export const backupNwAccount = z.object({
  id: z.number().int(),
  name: nwAccountNameField,
  bucket: z.string(),
  // The property-kind column was added after the first v1 backups:
  // older backups have no such field, so a missing value restores
  // as "none" (ordinary account) — the same treatment the DB
  // column's own default gives an old row. A PRESENT value is not
  // defaulted or coerced here: preflight validates it against the
  // property-kind enum and rejects anything else loudly.
  propertyKind: z.string().default("none"),
  // Added with the custodial account type: older backups have no
  // such field, so a missing value restores as 0 (ordinary).
  custodial: backupFlagField.default(0),
  sortOrder: z.number().int(),
  archived: backupFlagField,
  createdAt: z.number(),
});
export const backupNwSnapshot = z.object({
  id: z.number().int(),
  date: z.string(),
  note: snapshotNoteField.nullable(),
  createdAt: z.number(),
});
export const backupNwBalance = z.object({
  id: z.number().int(),
  snapshotId: z.number().int(),
  accountId: z.number().int(),
  balanceCents: z.number().int(),
  // The six original split columns were added after the first v1
  // backups: older backups have no such fields, so a missing value
  // restores as null (no split part) — the same default the later
  // splitPreTaxCents column below already carried.
  splitHsaCents: z.number().int().nullable().default(null),
  splitRothCents: z.number().int().nullable().default(null),
  splitTaxableCents: z.number().int().nullable().default(null),
  splitNonTaxableCents: z.number().int().nullable().default(null),
  split529Cents: z.number().int().nullable().default(null),
  splitCashCents: z.number().int().nullable().default(null),
  // Added with the Pre-tax bucket: older backups have no such
  // field, so a missing value restores as null (no split part).
  splitPreTaxCents: z.number().int().nullable().default(null),
});
export const backupSetting = z.object({
  key: z.string(),
  value: z.string(),
});

export const backupPayload = z.object({
  format: z.string(),
  schemaVersion: z.number().int(),
  exportedAt: z.string(),
  // The authenticity MAC (S1, backupMacCore): an HMAC-SHA-256
  // over the payload's canonical form, written by exportbackup
  // since this build. Backups written before it carry no such
  // field, so a missing value parses as null — the payload is
  // then restored labelled UNAUTHENTICATED, never hard-refused
  // (the option C compatibility rule). A PRESENT value is
  // verified in preflight: one that does not verify refuses the
  // restore outright. Stripping the field is indistinguishable
  // from a pre-MAC backup, so a strip downgrades a backup to
  // the unauthenticated label — it can never upgrade one to
  // authenticated.
  authenticityMac: z.string().nullable().default(null),
  yearlyExpenses: z.array(backupYearlyExpense),
  yearlyExpenseVersions: z.array(backupYearlyExpenseVersion),
  transactions: z.array(backupTransaction),
  monthlySummaries: z.array(backupMonthlySummary),
  monthlyBills: z.array(backupMonthlyBill),
  monthlyBillVersions: z.array(backupMonthlyBillVersion),
  monthlyOneOffs: z.array(backupMonthlyOneOff),
  monthlyCashOutItems: z.array(backupMonthlyCashOutItem),
  nwAccounts: z.array(backupNwAccount),
  nwSnapshots: z.array(backupNwSnapshot),
  nwBalances: z.array(backupNwBalance),
  settings: z.array(backupSetting),
});

export type BackupPayload = z.infer<typeof backupPayload>;
export type BackupNwBalance = z.infer<typeof backupNwBalance>;

/* ------------------- Split / balance normalisation -------------------
   The E4 rule, matching every normal writer: when a balance's
   split is non-empty, the split parts ARE the balance — the stored
   balanceCents is their sum, recomputed here, so a restored row
   can never make snapshotTotals (which sums balanceCents) and
   bucketSubtotals (which treats the split as authoritative)
   disagree. When the split is empty, the payload's balanceCents
   stands as entered. */

export function backupSplitSumCents(b: BackupNwBalance): number | null {
  const parts = splitPartsOf(b);
  if (parts.length === 0) return null;
  return parts.reduce((s, p) => s + p.amountCents, 0);
}

export function normalizeBackupBalance(b: BackupNwBalance): BackupNwBalance {
  const sum = backupSplitSumCents(b);
  return sum == null ? b : { ...b, balanceCents: sum };
}

/* ---------------- Date validity (writer parity) ----------------
   The payload schema carries dates and months as plain strings;
   preflight validates them with the SAME rule the ordinary
   writers enforce (actions.ts's dateString: the YYYY-MM-DD
   shape plus a real calendar date — the transaction writer
   refuses 2026-02-31, so the restore refuses it too; a restored
   "not-a-date" used to persist and vanish from month views,
   and a restored 2026-02-31 aggregated under a February that
   never had one). The calendar helper is the ONE
   implementation: it lives here and actions.ts imports it, so
   the writer and the restore can never drift apart. Version
   effectiveFrom values are months (YYYY-MM), the granularity
   the bill/expense version writers store, so they validate as
   months, not dates. */

export function isRealCalendarDate(s: string): boolean {
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (!Number.isFinite(y) || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const BACKUP_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const BACKUP_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isBackupCalendarDate(s: string): boolean {
  return BACKUP_DATE_RE.test(s) && isRealCalendarDate(s);
}

export function isBackupMonth(s: string): boolean {
  return BACKUP_MONTH_RE.test(s);
}

/* --------------------------- Preflight ---------------------------
   Every check the restore runs BEFORE any write. The handler
   computes `payloadKeyCheckValid` from the payload's own key-check
   setting (see payloadKeyCheckValue below): true when the payload
   carries a key-check that decrypts to the known constant under
   the current key (or carries the constant decrypted, as current
   exports do), false when it carries one that does not, and null
   when the payload carries no key-check setting at all (nothing to
   verify — the restore creates one afterwards, as before).
   `payloadAuthenticity` is the payload's MAC verdict
   (backupMacCore.classifyBackupAuthenticity): "verified" when the
   payload carries a MAC that verifies over its contents,
   "mismatch" when it carries one that does not, and "absent" when
   it carries none (a pre-MAC backup). Only "mismatch" refuses:
   "absent" restores with the UNAUTHENTICATED label, exactly the
   compatibility rule the settlement settled on.
   `verifyBucketCiphertext` is the caller's verdict on a Net Worth
   account bucket value that carries the reserved enc:v1: prefix
   (build v94, stored-data finding F6): true when the value
   genuinely decrypts under the current key in the bucket field's
   own context — the context the export path decrypts it under —
   false otherwise. The handler computes it with a real decrypt
   attempt before calling preflight (preflight itself is pure and
   holds no key); the fixture model passes the model-ciphertext
   recogniser. A prefixed bucket with no verifier supplied is
   refused: without a decrypt verdict there is no proof the value
   can ever export again, and refusing is the only safe default.
   Plaintext buckets (no prefix) are never passed to the
   verifier: the export reader is lenient for plaintext, so any
   plaintext bucket exports, and the preflight must not invent a
   narrower plaintext domain no writer enforces. */

export function payloadKeyCheckValue(
  payload: BackupPayload,
): string | null {
  const row = payload.settings.find((s) => s.key === BACKUP_KEY_CHECK_SETTING);
  return row ? row.value : null;
}

const YEARLY_FREQUENCIES: readonly string[] = [
  "yearly",
  "bimonthly",
  "quarterly",
  "semiannual",
];
const PAID_BY_TYPES: readonly string[] = ["checking", "card"];
const TXN_SOURCE_TYPES: readonly string[] = ["checking", "card"];
const TXN_KINDS: readonly string[] = ["spending", "card_payment", "transfer"];

export type RestorePreflightResult =
  | { ok: true; reason: string }
  | { ok: false; reason: string };

function refuse(reason: string): RestorePreflightResult {
  return { ok: false, reason: `${reason} Nothing was changed.` };
}

export function preflightRestoreBackup(
  payload: BackupPayload,
  payloadKeyCheckValid: boolean | null,
  payloadAuthenticity: BackupAuthenticity,
  verifyBucketCiphertext?: (value: string) => boolean,
): RestorePreflightResult {
  if (
    payload.format !== BACKUP_FORMAT ||
    payload.schemaVersion !== BACKUP_SCHEMA_VERSION
  ) {
    return refuse(
      `Not a recognised backup payload (expected format "${BACKUP_FORMAT}", schemaVersion ${BACKUP_SCHEMA_VERSION}).`,
    );
  }
  // The authenticity MAC, before any delete: a payload that
  // CARRIES a MAC whose value does not verify over its contents
  // was changed after export — edited, truncated, or corrupted —
  // and is refused outright instead of passing the compatibility
  // key check below silently. A payload carrying NO MAC (written
  // before MAC signing) is not refused here; the restore result
  // labels it UNAUTHENTICATED.
  if (payloadAuthenticity === "mismatch") {
    return refuse(
      "Backup rejected: its authenticity check failed — the backup's contents do not match the authenticity MAC they were exported with, so the file was changed or corrupted after export.",
    );
  }
  // The encryption key check against the PAYLOAD, before any
  // delete: a backup made under a different key carries a key-check
  // that does not validate under this key, and restoring it would
  // strand every figure behind the wrong key.
  if (payloadKeyCheckValid === false) {
    return refuse(
      "Backup rejected: its encryption key check does not match this app's encryption key — the backup was made under a different key.",
    );
  }

  // Enum membership. The normal API validates these with z.enum and
  // the DB columns are enums; a value outside the set must refuse
  // loudly, never be silently coerced (a propertyKind of "liabilty"
  // must not restore as an ordinary asset account).
  for (const a of payload.nwAccounts) {
    if (!(NW_PROPERTY_KINDS as readonly string[]).includes(a.propertyKind)) {
      return refuse(
        `Backup rejected: Net Worth account ${a.id} ("${a.name}") has an unrecognised propertyKind "${a.propertyKind}" (expected one of: ${NW_PROPERTY_KINDS.join(", ")}).`,
      );
    }
    // The legacy bucket column (build v94, finding F6): the
    // restore stores it verbatim and the export path decrypts
    // it whenever it carries the reserved prefix, so a prefixed
    // bucket that cannot be decrypted would land here and break
    // every later export. A prefixed value is therefore refused
    // unless the caller's decrypt verdict says it genuinely
    // decrypts in this field's context; a plaintext bucket is
    // always accepted — the export reader returns plaintext as
    // itself, and no writer restricts which plaintext tag a
    // legacy row may carry. The refusal names the field and the
    // value class, and (like every preflight refusal) lands
    // before any write.
    if (
      hasReservedEncPrefix(a.bucket) &&
      !(verifyBucketCiphertext?.(a.bucket) ?? false)
    ) {
      return refuse(
        `Backup rejected: Net Worth account ${a.id} ("${a.name}") has a bucket value starting with "enc:v1:" that cannot be decrypted under this app's encryption key — an undecryptable encrypted bucket value would break every later export, so the restore was refused.`,
      );
    }
  }
  for (const y of payload.yearlyExpenses) {
    if (!YEARLY_FREQUENCIES.includes(y.frequency)) {
      return refuse(
        `Backup rejected: yearly expense ${y.id} ("${y.name}") has an unrecognised frequency "${y.frequency}".`,
      );
    }
    if (!PAID_BY_TYPES.includes(y.paidByType)) {
      return refuse(
        `Backup rejected: yearly expense ${y.id} ("${y.name}") has an unrecognised paidByType "${y.paidByType}".`,
      );
    }
  }
  for (const v of payload.yearlyExpenseVersions) {
    if (!YEARLY_FREQUENCIES.includes(v.frequency)) {
      return refuse(
        `Backup rejected: yearly expense version ${v.id} has an unrecognised frequency "${v.frequency}".`,
      );
    }
  }
  for (const t of payload.transactions) {
    if (!TXN_SOURCE_TYPES.includes(t.sourceType)) {
      return refuse(
        `Backup rejected: transaction ${t.id} has an unrecognised sourceType "${t.sourceType}".`,
      );
    }
    if (!TXN_KINDS.includes(t.kind)) {
      return refuse(
        `Backup rejected: transaction ${t.id} has an unrecognised kind "${t.kind}".`,
      );
    }
  }

  // Date validity — the same calendar rule the ordinary writers
  // enforce (see the date-validity section above), checked here
  // where the refusal can name the row and the offending value.
  for (const t of payload.transactions) {
    if (!isBackupCalendarDate(t.date)) {
      return refuse(
        `Backup rejected: transaction ${t.id} has an invalid date "${t.date}" — not a real calendar date (YYYY-MM-DD).`,
      );
    }
  }
  for (const s of payload.nwSnapshots) {
    if (!isBackupCalendarDate(s.date)) {
      return refuse(
        `Backup rejected: Net Worth snapshot ${s.id} has an invalid date "${s.date}" — not a real calendar date (YYYY-MM-DD).`,
      );
    }
  }
  for (const v of payload.yearlyExpenseVersions) {
    if (!isBackupMonth(v.effectiveFrom)) {
      return refuse(
        `Backup rejected: yearly expense version ${v.id} has an invalid effectiveFrom "${v.effectiveFrom}" — not a real month (YYYY-MM).`,
      );
    }
  }
  for (const v of payload.monthlyBillVersions) {
    if (!isBackupMonth(v.effectiveFrom)) {
      return refuse(
        `Backup rejected: monthly bill version ${v.id} has an invalid effectiveFrom "${v.effectiveFrom}" — not a real month (YYYY-MM).`,
      );
    }
  }
  for (const s of payload.monthlySummaries) {
    if (!isBackupMonth(s.month)) {
      return refuse(
        `Backup rejected: monthly summary has an invalid month "${s.month}" — not a real month (YYYY-MM).`,
      );
    }
  }
  for (const o of payload.monthlyOneOffs) {
    if (!isBackupMonth(o.month)) {
      return refuse(
        `Backup rejected: monthly one-off ${o.id} has an invalid month "${o.month}" — not a real month (YYYY-MM).`,
      );
    }
  }
  for (const it of payload.monthlyCashOutItems) {
    if (!isBackupMonth(it.month)) {
      return refuse(
        `Backup rejected: monthly cash-out item ${it.id} has an invalid month "${it.month}" — not a real month (YYYY-MM).`,
      );
    }
    if (
      !Number.isInteger(it.day) ||
      it.day < 1 ||
      it.day > daysInMonthOf(it.month)
    ) {
      return refuse(
        `Backup rejected: monthly cash-out item ${it.id} has an invalid day "${it.day}" — not a day of ${it.month}.`,
      );
    }
  }

  // Writer invariants (security round-2, finding 4): the payload
  // schema above types amounts as integers only, but the ordinary
  // writers refuse more than that, and a restore must not smuggle
  // in a value no writer would ever store — before this build a
  // restored monthly bill version at −10000 priced a −$100/mo
  // bill, and an opening reserve of "not-a-number" restored
  // verbatim and turned the reserve math into NaN. Every amount
  // whose writer requires nonnegative is checked here; the
  // signed amounts whose writers accept negatives (transaction
  // amounts — refunds are negative — and Net Worth balances —
  // debts are negative) are deliberately NOT checked. Settings
  // with typed writer parsers are validated the same way.
  for (const y of payload.yearlyExpenses) {
    if (y.expectedCents < 0) {
      return refuse(
        `Backup rejected: yearly expense ${y.id} ("${y.name}") has a negative amount (${y.expectedCents} cents) — bill amounts are never negative.`,
      );
    }
  }
  for (const v of payload.yearlyExpenseVersions) {
    if (v.expectedCents < 0) {
      return refuse(
        `Backup rejected: yearly expense version ${v.id} has a negative amount (${v.expectedCents} cents) — bill amounts are never negative.`,
      );
    }
  }
  for (const b of payload.monthlyBills) {
    if (b.amountCents < 0) {
      return refuse(
        `Backup rejected: monthly bill ${b.id} ("${b.name}") has a negative amount (${b.amountCents} cents) — bill amounts are never negative.`,
      );
    }
  }
  for (const v of payload.monthlyBillVersions) {
    if (v.amountCents < 0) {
      return refuse(
        `Backup rejected: monthly bill version ${v.id} has a negative amount (${v.amountCents} cents) — bill amounts are never negative.`,
      );
    }
  }
  for (const s of payload.monthlySummaries) {
    if (s.cashOutCents < 0) {
      return refuse(
        `Backup rejected: monthly summary for ${s.month} has a negative cash-out amount (${s.cashOutCents} cents) — cash-out totals are never negative.`,
      );
    }
  }
  for (const o of payload.monthlyOneOffs) {
    if (o.amountCents < 0) {
      return refuse(
        `Backup rejected: monthly one-off ${o.id} has a negative amount (${o.amountCents} cents) — one-off amounts are never negative.`,
      );
    }
  }
  for (const it of payload.monthlyCashOutItems) {
    if (it.amountCents < 0) {
      return refuse(
        `Backup rejected: monthly cash-out item ${it.id} has a negative amount (${it.amountCents} cents) — cash-out amounts are never negative.`,
      );
    }
  }
  for (const s of payload.settings) {
    // The opening reserve's writer takes an integer number of
    // cents and stores its decimal string; anything else in the
    // payload ("not-a-number", "12.5", "") would reach Number(...)
    // downstream as NaN. A value still carrying the enc:v1:
    // prefix is an older export's ciphertext: the handler's
    // decrypt-verify path guards it, and its plaintext cannot be
    // checked here — every current export carries the reserve
    // decrypted, so the check bites exactly where it can see.
    // (Engine Review C6, NICE-4): the integer must also be a safe
    // integer — the writer routes the reserve through encryptNum,
    // which refuses anything past the boundary, so preflight
    // refuses it too and the restore never lands a value the
    // writer would reject.
    if (
      s.key === "opening_reserve_cents" &&
      !s.value.startsWith("enc:v1:") &&
      (!/^-?\d+$/.test(s.value.trim()) ||
        !Number.isSafeInteger(Number(s.value.trim())))
    ) {
      return refuse(
        `Backup rejected: the opening_reserve_cents setting ("${s.value}") is not a valid integer number of cents (it must be a safe integer).`,
      );
    }
    // The Net Worth target's writer takes a positive integer
    // number of cents (clearing the target deletes the row, so a
    // stored value is never 0 or negative). Plaintext setting —
    // never encrypted — so there is no ciphertext case.
    // (Engine Review C6, NICE-4): the positive integer must also
    // be a safe integer, matching the writer's own safe-integer
    // check — otherwise a beyond-boundary target would land
    // verbatim where the writer would refuse it.
    if (
      s.key === "nw_target_cents" &&
      !(/^\d+$/.test(s.value.trim()) &&
        Number(s.value.trim()) > 0 &&
        Number.isSafeInteger(Number(s.value.trim())))
    ) {
      return refuse(
        `Backup rejected: the nw_target_cents setting ("${s.value}") is not a valid positive integer number of cents (it must be a safe integer).`,
      );
    }
    // The reserve start month's writer takes a YYYY-MM month or
    // blank (its null form, stored as "").
    if (
      s.key === "reserve_start_month" &&
      s.value !== "" &&
      !isBackupMonth(s.value)
    ) {
      return refuse(
        `Backup rejected: the reserve_start_month setting ("${s.value}") is not a real month (YYYY-MM).`,
      );
    }
  }

  // Writer invariants, build v60 (F4 sweep): the field-level
  // rules the payload schema cannot express. Per-field lengths,
  // ranges, and flag representations are enforced by the schema
  // itself through the shared fieldValidators fragments (the same
  // zod chains the writers use — dueMonth 1–12, bill names
  // 1–120, paid-by labels 1–60, categories, descriptions, notes,
  // and every 0/1 flag). What remains here:
  //   * Row ids and foreign keys are positive — every writer
  //     addresses rows by z.number().int().positive() and the
  //     database assigns ids from 1; a payload id of 0 or less
  //     names a row no writer could have produced.
  //   * A balance for a property or custodial account carries
  //     NO tax-bucket split — the snapshot writers store those
  //     balances whole (nwBalanceRowValues' noSplit path), so a
  //     split on one is a value no writer would store.
  for (const [rows, label] of [
    [payload.yearlyExpenses, "yearly expense"],
    [payload.yearlyExpenseVersions, "yearly expense version"],
    [payload.transactions, "transaction"],
    [payload.monthlyBills, "monthly bill"],
    [payload.monthlyBillVersions, "monthly bill version"],
    [payload.monthlyOneOffs, "monthly one-off"],
    [payload.monthlyCashOutItems, "monthly cash-out item"],
    [payload.nwAccounts, "Net Worth account"],
    [payload.nwSnapshots, "Net Worth snapshot"],
    [payload.nwBalances, "Net Worth balance"],
  ] as const) {
    for (const r of rows) {
      if (!(r.id > 0)) {
        return refuse(
          `Backup rejected: ${label} has a non-positive id (${r.id}) — row ids are positive.`,
        );
      }
    }
  }
  for (const v of payload.yearlyExpenseVersions) {
    if (!(v.expenseId > 0)) {
      return refuse(
        `Backup rejected: yearly expense version ${v.id} has a non-positive expenseId (${v.expenseId}).`,
      );
    }
  }
  for (const t of payload.transactions) {
    if (t.yearlyExpenseId != null && !(t.yearlyExpenseId > 0)) {
      return refuse(
        `Backup rejected: transaction ${t.id} has a non-positive yearlyExpenseId (${t.yearlyExpenseId}).`,
      );
    }
  }
  for (const v of payload.monthlyBillVersions) {
    if (!(v.billId > 0)) {
      return refuse(
        `Backup rejected: monthly bill version ${v.id} has a non-positive billId (${v.billId}).`,
      );
    }
  }
  for (const b of payload.nwBalances) {
    if (!(b.snapshotId > 0) || !(b.accountId > 0)) {
      return refuse(
        `Backup rejected: Net Worth balance ${b.id} has a non-positive snapshot or account id (${b.snapshotId}/${b.accountId}).`,
      );
    }
  }
  {
    const accountById = new Map(payload.nwAccounts.map((a) => [a.id, a]));
    for (const b of payload.nwBalances) {
      const account = accountById.get(b.accountId);
      if (!account) continue; // referential check below refuses it
      const wholeOnly = account.propertyKind !== "none" || account.custodial === 1;
      if (wholeOnly && splitPartsOf(b).length > 0) {
        return refuse(
          `Backup rejected: Net Worth balance ${b.id} carries a tax-bucket split for account ${account.id} ("${account.name}"), which is a ${account.custodial === 1 ? "custodial" : "property"} account — those balances are stored whole, never split.`,
        );
      }
    }
  }

  // Intra-payload uniqueness: duplicate ids, duplicate snapshot
  // dates (nwSnapshots.date is UNIQUE in the DB), duplicate setting
  // keys, duplicate summary months, and duplicate (snapshot,
  // account) balance pairs must all refuse here rather than fail
  // halfway through the replacement.
  const dupId = (
    rows: { id: number }[],
    label: string,
  ): RestorePreflightResult | null => {
    const seen = new Set<number>();
    for (const r of rows) {
      if (seen.has(r.id)) {
        return refuse(`Backup rejected: duplicate ${label} id ${r.id}.`);
      }
      seen.add(r.id);
    }
    return null;
  };
  for (const [rows, label] of [
    [payload.yearlyExpenses, "yearly expense"],
    [payload.yearlyExpenseVersions, "yearly expense version"],
    [payload.transactions, "transaction"],
    [payload.monthlyBills, "monthly bill"],
    [payload.monthlyBillVersions, "monthly bill version"],
    [payload.monthlyOneOffs, "monthly one-off"],
    [payload.monthlyCashOutItems, "monthly cash-out item"],
    [payload.nwAccounts, "Net Worth account"],
    [payload.nwSnapshots, "Net Worth snapshot"],
    [payload.nwBalances, "Net Worth balance"],
  ] as const) {
    const failure = dupId(rows, label);
    if (failure) return failure;
  }
  {
    const seenDates = new Set<string>();
    for (const s of payload.nwSnapshots) {
      if (seenDates.has(s.date)) {
        return refuse(
          `Backup rejected: duplicate Net Worth snapshot date "${s.date}" (snapshot ids ${payload.nwSnapshots
            .filter((x) => x.date === s.date)
            .map((x) => x.id)
            .join(", ")}).`,
        );
      }
      seenDates.add(s.date);
    }
    const seenMonths = new Set<string>();
    for (const s of payload.monthlySummaries) {
      if (seenMonths.has(s.month)) {
        return refuse(
          `Backup rejected: duplicate monthly summary month "${s.month}".`,
        );
      }
      seenMonths.add(s.month);
    }
    const seenKeys = new Set<string>();
    for (const s of payload.settings) {
      if (seenKeys.has(s.key)) {
        return refuse(`Backup rejected: duplicate setting key "${s.key}".`);
      }
      seenKeys.add(s.key);
    }
    const seenPairs = new Set<string>();
    for (const b of payload.nwBalances) {
      const pair = `${b.snapshotId}/${b.accountId}`;
      if (seenPairs.has(pair)) {
        return refuse(
          `Backup rejected: duplicate Net Worth balance for snapshot ${b.snapshotId}, account ${b.accountId}.`,
        );
      }
      seenPairs.add(pair);
    }
  }

  // Referential integrity: every child row must point at a parent
  // the same payload carries, or the insert would fail (or orphan)
  // mid-replacement.
  const yearlyIds = new Set(payload.yearlyExpenses.map((y) => y.id));
  for (const v of payload.yearlyExpenseVersions) {
    if (!yearlyIds.has(v.expenseId)) {
      return refuse(
        `Backup rejected: yearly expense version ${v.id} refers to missing yearly expense ${v.expenseId}.`,
      );
    }
  }
  for (const t of payload.transactions) {
    if (t.yearlyExpenseId != null && !yearlyIds.has(t.yearlyExpenseId)) {
      return refuse(
        `Backup rejected: transaction ${t.id} refers to missing yearly expense ${t.yearlyExpenseId}.`,
      );
    }
  }
  const billIds = new Set(payload.monthlyBills.map((b) => b.id));
  for (const v of payload.monthlyBillVersions) {
    if (!billIds.has(v.billId)) {
      return refuse(
        `Backup rejected: monthly bill version ${v.id} refers to missing monthly bill ${v.billId}.`,
      );
    }
  }
  const snapshotIds = new Set(payload.nwSnapshots.map((s) => s.id));
  const accountIds = new Set(payload.nwAccounts.map((a) => a.id));
  for (const b of payload.nwBalances) {
    if (!snapshotIds.has(b.snapshotId)) {
      return refuse(
        `Backup rejected: Net Worth balance ${b.id} refers to missing snapshot ${b.snapshotId}.`,
      );
    }
    if (!accountIds.has(b.accountId)) {
      return refuse(
        `Backup rejected: Net Worth balance ${b.id} refers to missing account ${b.accountId}.`,
      );
    }
  }

  return { ok: true, reason: "Preflight passed." };
}

/* ----------------- Restore plan + atomic execution -----------------
   The replacement as an ordered statement list: every table wipe
   (children before parents) first, then the inserts in the order
   the handler performs them, with balances already normalised.
   The handler executes this plan as ONE db.batch(...) call; the
   executor below models that batch's atomic semantics over a
   plain state object so the fixtures can stage real plan failures
   (including an injected mid-plan failure) and prove the prior
   state survives untouched — the batch either commits every
   statement or none. */

export const RESTORE_WIPE_ORDER = [
  "nwBalances",
  "nwSnapshots",
  "nwAccounts",
  "transactions",
  "yearlyExpenseVersions",
  "monthlyBillVersions",
  "monthlyOneOffs",
  "monthlyCashOutItems",
  "monthlySummaries",
  "monthlyBills",
  "yearlyExpenses",
  "settings",
] as const;
export type RestoreTable = (typeof RESTORE_WIPE_ORDER)[number];

export type RestoreStatement =
  | { op: "deleteAll"; table: RestoreTable }
  | { op: "insert"; table: RestoreTable; row: Record<string, unknown> };

export type RestoreState = Record<RestoreTable, Record<string, unknown>[]>;

export function emptyRestoreState(): RestoreState {
  return {
    nwBalances: [],
    nwSnapshots: [],
    nwAccounts: [],
    transactions: [],
    yearlyExpenseVersions: [],
    monthlyBillVersions: [],
    monthlyOneOffs: [],
    monthlyCashOutItems: [],
    monthlySummaries: [],
    monthlyBills: [],
    yearlyExpenses: [],
    settings: [],
  };
}

export function cloneRestoreState(state: RestoreState): RestoreState {
  return JSON.parse(JSON.stringify(state)) as RestoreState;
}

// A stable fingerprint of a state: the same rows in the same order
// fingerprint identically, so a fixture can prove byte-identical
// preservation by string equality.
export function restoreStateFingerprint(state: RestoreState): string {
  const ordered: Record<string, unknown> = {};
  for (const table of RESTORE_WIPE_ORDER) ordered[table] = state[table];
  return JSON.stringify(ordered);
}

export function buildRestorePlan(payload: BackupPayload): RestoreStatement[] {
  const plan: RestoreStatement[] = [];
  for (const table of RESTORE_WIPE_ORDER) plan.push({ op: "deleteAll", table });
  const insert = (
    table: RestoreTable,
    rows: Record<string, unknown>[],
  ): void => {
    for (const row of rows) plan.push({ op: "insert", table, row });
  };
  insert("settings", payload.settings as unknown as Record<string, unknown>[]);
  insert(
    "yearlyExpenses",
    payload.yearlyExpenses as unknown as Record<string, unknown>[],
  );
  insert(
    "yearlyExpenseVersions",
    payload.yearlyExpenseVersions as unknown as Record<string, unknown>[],
  );
  insert(
    "monthlyBills",
    payload.monthlyBills as unknown as Record<string, unknown>[],
  );
  insert(
    "monthlyBillVersions",
    payload.monthlyBillVersions as unknown as Record<string, unknown>[],
  );
  insert(
    "monthlySummaries",
    payload.monthlySummaries as unknown as Record<string, unknown>[],
  );
  insert(
    "monthlyOneOffs",
    payload.monthlyOneOffs as unknown as Record<string, unknown>[],
  );
  insert(
    "monthlyCashOutItems",
    payload.monthlyCashOutItems as unknown as Record<string, unknown>[],
  );
  insert(
    "transactions",
    payload.transactions as unknown as Record<string, unknown>[],
  );
  insert(
    "nwAccounts",
    payload.nwAccounts as unknown as Record<string, unknown>[],
  );
  insert(
    "nwSnapshots",
    payload.nwSnapshots as unknown as Record<string, unknown>[],
  );
  insert(
    "nwBalances",
    payload.nwBalances.map(
      (b) => normalizeBackupBalance(b) as unknown as Record<string, unknown>,
    ),
  );
  return plan;
}

// Primary / unique keys the executor enforces while applying a
// plan, mirroring the DB constraints a real mid-batch failure
// would trip (row ids, settings.key, monthlySummaries.month, and
// nwSnapshots.date UNIQUE).
function restoreRowKey(table: RestoreTable, row: Record<string, unknown>): string | null {
  if (table === "settings") return `key:${String(row.key)}`;
  if (table === "monthlySummaries") return `month:${String(row.month)}`;
  if (typeof row.id === "number") return `id:${row.id}`;
  return null;
}

export function executeRestorePlanAtomically(
  prior: RestoreState,
  plan: RestoreStatement[],
  failAtStatement: number | null = null,
): { committed: boolean; state: RestoreState; failedAt: number | null } {
  const work = cloneRestoreState(prior);
  for (let i = 0; i < plan.length; i++) {
    const stmt = plan[i];
    if (!stmt) continue;
    if (failAtStatement != null && i === failAtStatement) {
      return { committed: false, state: prior, failedAt: i };
    }
    if (stmt.op === "deleteAll") {
      work[stmt.table] = [];
      continue;
    }
    const key = restoreRowKey(stmt.table, stmt.row);
    if (
      key != null &&
      work[stmt.table].some((r) => restoreRowKey(stmt.table, r) === key)
    ) {
      return { committed: false, state: prior, failedAt: i };
    }
    if (
      stmt.table === "nwSnapshots" &&
      work.nwSnapshots.some((r) => r.date === stmt.row.date)
    ) {
      return { committed: false, state: prior, failedAt: i };
    }
    work[stmt.table].push(stmt.row);
  }
  return { committed: true, state: work, failedAt: null };
}

/* ----------------- Roth blob restore stamp (R4-2 / F4) -----------------
   A restore is a write generation: the restored Roth blob's
   revision is stamped to max(preRestoreRevision, backupRevision)
   + 1, so a tab holding a pre-restore base is refused afterwards
   instead of saving over the restored record. */

export const RESTORE_ROTH_BLOB_KEY = "roth_conversion_inputs_v1";

export function restoredRothBlobRevision(
  preRestoreRevision: number,
  backupRevision: number,
): number {
  return Math.max(preRestoreRevision, backupRevision) + 1;
}

export function stampRestoredRothBlob(
  backupPlainJson: string,
  preRestoreRevision: number,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(backupPlainJson) as unknown;
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return JSON.stringify(
    withRothBlobRevision(
      parsed as Record<string, unknown>,
      restoredRothBlobRevision(
        preRestoreRevision,
        parseRothBlobRevision(backupPlainJson),
      ),
    ),
  );
}

// The handler's full restore flow, over the plain state: parse +
// legacy defaults, preflight, plan, atomic execution. Any failure
// leaves `prior` untouched and reports the same reason the handler
// returns. The handler itself differs only in transport (it
// encrypts the plan's rows and executes them as one db.batch,
// and its bucket-ciphertext verdict is a real decrypt attempt
// where the model's is model-ciphertext recognition).
// The Roth blob stamp is part of the modelled flow: attemptRestore
// stamps the Roth settings row exactly as the handler does (the
// handler differs only in transport and applies the same helpers).
export function attemptRestore(
  prior: RestoreState,
  rawPayload: unknown,
  payloadKeyCheckValid: boolean | null,
  failAtStatement: number | null = null,
  // The fixture model's bucket-ciphertext verifier: a value
  // counts as decryptable exactly when it is model ciphertext
  // (encPrefixCore's model marker), mirroring the handler's
  // real decrypt attempt in miniature. A caller may pass its
  // own verifier; the default keeps every existing fixture
  // call — all plaintext buckets — restoring exactly as before.
  verifyBucketCiphertext: (value: string) => boolean = isModelCiphertext,
): {
  ok: boolean;
  reason: string;
  state: RestoreState;
  committed: boolean;
  authenticity: BackupAuthenticity;
} {
  const parsed = backupPayload.safeParse(rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? issue.path.join(".") : "";
    return {
      ok: false,
      reason: `Backup rejected: the payload does not match the backup schema${where ? ` (at ${where})` : ""}${issue ? `: ${issue.message}` : ""}. Nothing was changed.`,
      state: prior,
      committed: false,
      authenticity: classifyBackupAuthenticity(rawPayload),
    };
  }
  // The MAC verdict is computed from the payload alone, by the
  // same pure classifier the handler calls: a MAC'd payload whose
  // contents were touched after export is refused by preflight;
  // a pre-MAC payload (no MAC) restores labelled unauthenticated.
  const authenticity = classifyBackupAuthenticity(parsed.data);
  const pre = preflightRestoreBackup(
    parsed.data,
    payloadKeyCheckValid,
    authenticity,
    verifyBucketCiphertext,
  );
  if (!pre.ok)
    return { ok: false, reason: pre.reason, state: prior, committed: false, authenticity };
  const priorRothRow = prior.settings.find((s) => s.key === RESTORE_ROTH_BLOB_KEY);
  const preRestoreRevision =
    priorRothRow && typeof priorRothRow.value === "string"
      ? parseRothBlobRevision(priorRothRow.value)
      : 0;
  const effectivePayload: BackupPayload = {
    ...parsed.data,
    settings: parsed.data.settings.map((s) => {
      if (s.key !== RESTORE_ROTH_BLOB_KEY) return s;
      const stamped = stampRestoredRothBlob(s.value, preRestoreRevision);
      return stamped != null ? { ...s, value: stamped } : s;
    }),
  };
  const plan = buildRestorePlan(effectivePayload);
  const exec = executeRestorePlanAtomically(prior, plan, failAtStatement);
  if (!exec.committed) {
    return {
      ok: false,
      reason: "Restore failed partway through and was rolled back — the previous data is intact. Nothing was changed.",
      state: prior,
      committed: false,
      authenticity,
    };
  }
  return { ok: true, reason: "Restored.", state: exec.state, committed: true, authenticity };
}
