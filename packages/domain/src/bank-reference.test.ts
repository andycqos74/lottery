import { describe, expect, it } from 'vitest';
import { readReferenceNumbers } from './bank-reference.js';

// Shapes taken from the club's real bank export; names are made up.
describe('readReferenceNumbers', () => {
  it('reads a plain prize draw number', () => {
    expect(readReferenceNumbers(['1990'])).toEqual({ prizeDrawNos: [1990], oldDdRefs: [] });
  });

  it('treats a zero-padded six-digit number as an old DD reference, not a prize draw number', () => {
    expect(readReferenceNumbers(['1248/001192'])).toEqual({ prizeDrawNos: [1248], oldDdRefs: [1192] });
  });

  it('treats DD-prefixed numbers as old DD references, including when glued to the prize draw number', () => {
    expect(readReferenceNumbers(['1751/DD1607'])).toEqual({ prizeDrawNos: [1751], oldDdRefs: [1607] });
    expect(readReferenceNumbers(['1439DD1636'])).toEqual({ prizeDrawNos: [1439], oldDdRefs: [1636] });
    expect(readReferenceNumbers(['1326 & DD 1673'])).toEqual({ prizeDrawNos: [1326], oldDdRefs: [1673] });
  });

  it('reads an old DD reference on its own', () => {
    expect(readReferenceNumbers(['DD1352'])).toEqual({ prizeDrawNos: [], oldDdRefs: [1352] });
  });

  it('does not let the bank stripping leading zeros turn a DD reference into a prize draw number', () => {
    // The export's Reference column holds "1046"; the Description keeps "001046".
    expect(readReferenceNumbers(['1046', 'MR A P SAMPLE      001046'])).toEqual({ prizeDrawNos: [], oldDdRefs: [1046] });
  });

  it('reads two prize draw numbers quoted together', () => {
    expect(readReferenceNumbers(['2289/2297'])).toEqual({ prizeDrawNos: [2289, 2297], oldDdRefs: [] });
  });

  it('ignores digits glued to letters and numbers with a leading zero', () => {
    expect(readReferenceNumbers(['FPS, Sample Hc A0908, 3623'])).toEqual({ prizeDrawNos: [3623], oldDdRefs: [] });
    expect(readReferenceNumbers(['Sample I/Ca L080'])).toEqual({ prizeDrawNos: [], oldDdRefs: [] });
  });

  it('de-duplicates a number quoted in both the reference and the description', () => {
    expect(readReferenceNumbers(['1813', 'FPS, Sample T, 1813'])).toEqual({ prizeDrawNos: [1813], oldDdRefs: [] });
  });

  it('copes with nothing to read', () => {
    expect(readReferenceNumbers([null, undefined, '', 'SAMPLE NAME'])).toEqual({ prizeDrawNos: [], oldDdRefs: [] });
  });
});
