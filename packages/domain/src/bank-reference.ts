/**
 * Reading the numbers a bank credit quotes — FR-5.8.1.
 *
 * Legacy standing orders quote two kinds of number, often together
 * ("1248/001192", "1751/DD1607", "1439DD1636"):
 *
 *   - the **prize draw number** (1002–4805 in the register), written plainly;
 *   - an **old Direct Debit reference** from the lottery's earlier collection
 *     system, written "DD1192" or zero-padded to six digits, "001192". It is
 *     NOT a prize draw number: in two years of the club's statements every
 *     such reference names a different member from the prize draw number with
 *     the same digits. The register keeps it in Info ("DD1192"), which the
 *     load stores as `member_number.legacy_info`.
 *
 * The bank's export also strips leading zeros from a Reference that is
 * nothing but digits ("001046" arrives as "1046") while the Description keeps
 * them. So callers pass every text they have (reference and description), and
 * a number written as a DD reference in any of them is a DD reference
 * everywhere, never a prize draw number.
 *
 * Pure: no I/O.
 */

export interface ReferenceNumbers {
  /** Plain numbers that could be prize draw numbers, in the order first seen. */
  readonly prizeDrawNos: readonly number[];
  /** Old Direct Debit references ("DD1192", "001192"), as numbers, in the order first seen. */
  readonly oldDdRefs: readonly number[];
}

/** "DD1607", "DD 1607", "dd001607" — DD may follow digits directly ("1439DD1636"). */
const DD_PREFIXED = /DD\s*(\d+)/gi;
/** Six digits starting "00", standing alone: "001192". */
const ZERO_PADDED = /(?<![A-Za-z\d])00(\d{4})(?!\d)/g;
/**
 * A plain number not glued to a letter on its left ("L080", "Ha5" and "A0908"
 * are sort codes and initials in payer names, not prize draw numbers), and not
 * starting with 0 (prize draw numbers never do).
 */
const PLAIN = /(?<![A-Za-z\d])([1-9]\d*)(?!\d)/g;

export function readReferenceNumbers(texts: readonly (string | null | undefined)[]): ReferenceNumbers {
  const oldDdRefs: number[] = [];
  const remainders: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    let rest = text.replace(DD_PREFIXED, (_m, digits: string) => {
      oldDdRefs.push(Number(digits));
      return ' ';
    });
    rest = rest.replace(ZERO_PADDED, (_m, digits: string) => {
      oldDdRefs.push(Number(digits));
      return ' ';
    });
    remainders.push(rest);
  }

  const dd = new Set(oldDdRefs);
  const prizeDrawNos: number[] = [];
  for (const rest of remainders) {
    for (const m of rest.matchAll(PLAIN)) {
      const n = Number(m[1]);
      if (!dd.has(n)) prizeDrawNos.push(n);
    }
  }
  return { prizeDrawNos: [...new Set(prizeDrawNos)], oldDdRefs: [...dd] };
}
