/**
 * Bank reconciliation, verified against a real PostgreSQL instance — the CSV
 * ingestion path (GAP-33) and the matching engine (TG-04) together, the same
 * way packages/db/src/security.integration.test.ts proves database behaviour
 * rather than mocking it away.
 *
 * Set TEST_APP_DB_URL to run. Without it the suite skips rather than silently
 * passing, so a green CI run with no database does not look like proof.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createPool, migrate, type Pool } from '@qosfc/db';
import type { BankCredit, BankFeed, StatementSummary } from '@qosfc/ports';
import { ingestNewStatements } from './ingest-statement.js';
import { acceptBankTransactionMatchTx } from './match-transactions.js';

const url = process.env['TEST_APP_DB_URL'];
const describeDb = url ? describe : describe.skip;

class FakeBankFeed implements BankFeed {
  readonly providerName = 'fake:test';
  readonly source = 'csv' as const;
  constructor(private readonly statements: readonly { summary: StatementSummary; credits: readonly BankCredit[] }[]) {}

  async listStatements(): Promise<readonly StatementSummary[]> {
    return this.statements.map((s) => s.summary);
  }

  async extractCredits(request: { statementNumber: number }): Promise<{ credits: readonly BankCredit[] }> {
    const found = this.statements.find((s) => s.summary.statementNumber === request.statementNumber);
    if (!found) throw new Error('no such statement');
    return { credits: found.credits };
  }
}

describeDb('bank reconciliation (GAP-33 / TG-04)', () => {
  let pool: Pool;
  let memberId: string;

  beforeAll(async () => {
    pool = createPool({ connectionString: url!, applicationName: 'qosfc-recon-test', max: 4 });
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    const here = dirname(fileURLToPath(import.meta.url));
    await migrate(pool, resolve(here, '../../../../db/migrations'), () => {});

    await pool.query(`INSERT INTO config_version (note) VALUES ('test fixture')`);

    memberId = (
      await pool.query(`INSERT INTO member (forename, surname) VALUES ('Test','Member') RETURNING id`)
    ).rows[0].id;
    await pool.query(`INSERT INTO member_number (prize_draw_no, member_id, row_type) VALUES (4521, $1, 'member')`, [memberId]);
    await pool.query(
      `INSERT INTO subscription (member_id, amount_pence, frequency, status) VALUES ($1, 500, 'weekly', 'active')`,
      [memberId],
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('sends every credit to review when the auto-accept threshold is unset (TG-04 default)', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 1, periodStart: '2026-08-01', periodEnd: '2026-08-07', openingBalancePence: '0', closingBalancePence: '500', source: 'csv', sourceRef: 'test' },
        credits: [
          {
            externalId: 'c1',
            valueDate: '2026-08-03',
            description: 'STANDING ORDER REF 4521',
            typeRaw: 'Standing Order',
            amountPence: '500',
            isCredit: true,
            extractedReference: '4521',
          },
        ],
      },
    ]);

    const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
    expect(result).toMatchObject({ alreadyIngested: false, transactionCount: 1, matched: 0, ambiguous: 1, unmatched: 0 });

    const { rows: tasks } = await pool.query(`SELECT kind FROM human_task WHERE kind = 'bank_transaction_review'`);
    expect(tasks).toHaveLength(1);
  });

  it('opens an unmatched review task when no prize draw number can be read from the reference', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 2, periodStart: '2026-08-08', periodEnd: '2026-08-14', openingBalancePence: '500', closingBalancePence: '1000', source: 'csv', sourceRef: 'test' },
        credits: [
          { externalId: 'c2', valueDate: '2026-08-10', description: 'unclear payment', typeRaw: 'Transfer', amountPence: '500', isCredit: true },
        ],
      },
    ]);

    const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
    expect(result).toMatchObject({ matched: 0, ambiguous: 0, unmatched: 1 });
  });

  it('rejects a statement whose opening balance breaks continuity with the previous one (FR-5.8.2)', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 3, periodStart: '2026-08-15', periodEnd: '2026-08-21', openingBalancePence: '999999', closingBalancePence: '999999', source: 'csv', sourceRef: 'test' },
        credits: [],
      },
    ]);

    await expect(ingestNewStatements(pool, feed, { actorLabel: 'test' })).rejects.toThrow(/continuity must hold/);

    const { rows } = await pool.query(`SELECT id FROM bank_statement WHERE statement_number = 3`);
    expect(rows).toHaveLength(0);
  });

  it('is idempotent — re-ingesting a known statement number is a no-op', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 1, periodStart: '2026-08-01', periodEnd: '2026-08-07', openingBalancePence: '0', closingBalancePence: '500', source: 'csv', sourceRef: 'test' },
        credits: [],
      },
    ]);
    const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
    expect(result).toMatchObject({ alreadyIngested: true });
  });

  it('ingests a batch with no balance at all (B-10: the real export is a transaction history, not a statement)', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 100, periodStart: '2026-08-22', periodEnd: '2026-08-22', source: 'csv', sourceRef: 'history.csv' },
        credits: [
          { externalId: 'hist-1', valueDate: '2026-08-22', description: 'unclear payment', typeRaw: 'Transfer', amountPence: '500', isCredit: true },
        ],
      },
    ]);

    const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
    expect(result).toMatchObject({ alreadyIngested: false, transactionCount: 1, unmatched: 1 });

    const { rows } = await pool.query<{ opening_balance_pence: string | null; chain_verified: boolean }>(
      `SELECT opening_balance_pence, chain_verified FROM bank_statement WHERE statement_number = 100`,
    );
    expect(rows[0]).toMatchObject({ opening_balance_pence: null, chain_verified: false });
  });

  it('does not double-count a transaction that appears in two overlapping no-balance uploads', async () => {
    const sharedCredit: BankCredit = {
      externalId: 'shared-txn-1',
      valueDate: '2026-08-23',
      description: 'unclear payment two',
      typeRaw: 'Transfer',
      amountPence: '700',
      isCredit: true,
    };
    const first = new FakeBankFeed([
      { summary: { statementNumber: 101, periodStart: '2026-08-23', periodEnd: '2026-08-23', source: 'csv', sourceRef: 'a.csv' }, credits: [sharedCredit] },
    ]);
    const second = new FakeBankFeed([
      { summary: { statementNumber: 102, periodStart: '2026-08-23', periodEnd: '2026-08-24', source: 'csv', sourceRef: 'b.csv' }, credits: [sharedCredit] },
    ]);

    const [firstResult] = await ingestNewStatements(pool, first, { actorLabel: 'test' });
    expect(firstResult).toMatchObject({ transactionCount: 1, unmatched: 1 });

    const [secondResult] = await ingestNewStatements(pool, second, { actorLabel: 'test' });
    // The row is present in this batch's file (transactionCount: 1) but was
    // already ingested from the first upload, so it is neither re-inserted nor
    // re-matched (matched + ambiguous + unmatched all stay at 0 for this batch).
    expect(secondResult).toMatchObject({ transactionCount: 1, matched: 0, ambiguous: 0, unmatched: 0 });

    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM bank_transaction WHERE external_id = 'shared-txn-1'`);
    expect(rows[0].n).toBe(1);
  });

  it('FR-5.8.3: a human accepting a candidate creates the payment the review task alone does not', async () => {
    const feed = new FakeBankFeed([
      {
        summary: { statementNumber: 200, periodStart: '2026-08-25', periodEnd: '2026-08-25', openingBalancePence: '1000', closingBalancePence: '1500', source: 'csv', sourceRef: 'test' },
        credits: [
          {
            externalId: 'review-accept-1',
            valueDate: '2026-08-25',
            description: 'STANDING ORDER REF 4521',
            typeRaw: 'Standing Order',
            amountPence: '500',
            isCredit: true,
            extractedReference: '4521',
          },
        ],
      },
    ]);
    const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
    expect(result).toMatchObject({ ambiguous: 1 });

    const { rows: txnRows } = await pool.query<{ id: string }>(`SELECT id FROM bank_transaction WHERE external_id = 'review-accept-1'`);
    const bankTransactionId = txnRows[0]!.id;

    const outcome = await acceptBankTransactionMatchTx(pool, bankTransactionId, 4521, memberId);
    if (outcome.kind !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(outcome)}`);

    const { rows: paymentRows } = await pool.query(
      `SELECT member_id, amount_pence::text, status, allocation_method FROM payment WHERE id = $1`,
      [outcome.paymentId],
    );
    expect(paymentRows[0]).toMatchObject({ member_id: memberId, amount_pence: '500', status: 'allocated', allocation_method: 'manual_review_accept' });

    const { rows: statusRows } = await pool.query(`SELECT match_status::text FROM bank_transaction WHERE id = $1`, [bankTransactionId]);
    expect(statusRows[0]!.match_status).toBe('matched');

    // Idempotent: accepting again (e.g. a double-submitted form) does not create a second payment.
    const again = await acceptBankTransactionMatchTx(pool, bankTransactionId, 4521, memberId);
    expect(again).toEqual({ kind: 'already_decided' });
    const { rows: countRows } = await pool.query(`SELECT count(*)::int AS n FROM payment WHERE bank_transaction_id = $1`, [bankTransactionId]);
    expect(countRows[0].n).toBe(1);
  });

  describe('old Direct Debit references (DD1192 / 001192) are not prize draw numbers', () => {
    let statementNumber = 300;

    beforeAll(async () => {
      // 1192 is one member's prize draw number; DD1192 is another member's old DD reference.
      const holder = (await pool.query(`INSERT INTO member (forename, surname) VALUES ('Number','Holder') RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO member_number (prize_draw_no, member_id, row_type) VALUES (1192, $1, 'member')`, [holder]);
      const ddPayer = (await pool.query(`INSERT INTO member (forename, surname) VALUES ('Dd','Payer') RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO member_number (prize_draw_no, member_id, row_type, legacy_info) VALUES (2048, $1, 'member', 'DD1192')`, [ddPayer]);
    });

    async function candidatesFor(credit: Omit<BankCredit, 'valueDate' | 'typeRaw' | 'amountPence' | 'isCredit'>) {
      statementNumber += 1;
      const feed = new FakeBankFeed([
        {
          summary: { statementNumber, periodStart: '2026-09-01', periodEnd: '2026-09-01', source: 'csv', sourceRef: 'dd.csv' },
          credits: [{ valueDate: '2026-09-01', typeRaw: 'Transfer', amountPence: '868', isCredit: true, ...credit }],
        },
      ]);
      const [result] = await ingestNewStatements(pool, feed, { actorLabel: 'test' });
      const { rows } = await pool.query<{ prize_draw_no: number; evidence: Record<string, unknown> }>(
        `SELECT mc.prize_draw_no, mc.evidence FROM match_candidate mc
           JOIN bank_transaction t ON t.id = mc.bank_transaction_id
          WHERE t.external_id = $1 ORDER BY mc.prize_draw_no`,
        [credit.externalId],
      );
      return { result, rows };
    }

    it('matches a zero-padded reference through the register Info, even when the bank stripped the zeros', async () => {
      const { rows } = await candidatesFor({ externalId: 'dd-1', description: 'FPS, Sample J, 001192', extractedReference: '1192' });
      expect(rows.map((r) => r.prize_draw_no)).toEqual([2048]);
      expect(rows[0]!.evidence).toMatchObject({ oldDdReference: 1192, foundInLegacyInfoOf: 2048 });
    });

    it('matches a DD-prefixed reference through the register Info', async () => {
      const { rows } = await candidatesFor({ externalId: 'dd-2', description: 'MRS SAMPLE E      DD1192', extractedReference: 'DD1192' });
      expect(rows.map((r) => r.prize_draw_no)).toEqual([2048]);
    });

    it('prefers the quoted prize draw number and ignores the DD reference beside it', async () => {
      const { rows } = await candidatesFor({ externalId: 'dd-3', description: 'FPS, Sample J, 4521/001192', extractedReference: '4521/001192' });
      expect(rows.map((r) => r.prize_draw_no)).toEqual([4521]);
    });

    it('leaves a DD reference nobody holds unmatched rather than reading it as a prize draw number', async () => {
      const { result, rows } = await candidatesFor({ externalId: 'dd-4', description: 'FPS, Sample K, DD4521', extractedReference: 'DD4521' });
      expect(result).toMatchObject({ unmatched: 1 });
      expect(rows).toHaveLength(0);
    });
  });
});
