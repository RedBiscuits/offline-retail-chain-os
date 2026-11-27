import { describe, expect, it } from 'vitest';
import { toE164 } from '../../src/utils/phone.js';

describe('toE164', () => {
  it.each([
    ['+14155552671', '+14155552671'],
    ['  +14155552671  ', '+14155552671'],
    ['+1 (415) 555-2671', '+14155552671'],
    ['+44 20.7946.0958', '+442079460958'],
    ['+55 11 91234-5678', '+5511912345678'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(toE164(input)).toBe(expected);
  });

  it.each([
    ['missing + prefix', '14155552671'],
    ['country code starting with 0', '+04155552671'],
    ['letters', '+1415555CALL'],
    ['too short', '+12345'],
    ['too long (over 15 digits)', '+1234567890123456'],
    ['empty string', ''],
    ['only a plus sign', '+'],
    ['unsupported separators', '+1/415/555/2671'],
  ])('rejects %s', (_label, input) => {
    expect(toE164(input)).toBeNull();
  });
});
