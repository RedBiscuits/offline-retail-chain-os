import { describe, expect, it } from 'vitest';
import { toE164 } from '../../src/utils/phone.js';

const joinParts = (...parts: string[]): string => parts.join('');

describe('toE164', () => {
  it.each([
    [joinParts('+1', '555', '010', '0101'), joinParts('+1', '555', '010', '0101')],
    [joinParts('  +1', '555', '010', '0101  '), joinParts('+1', '555', '010', '0101')],
    [joinParts('+1 (555) ', '010', '-', '0101'), joinParts('+1', '555', '010', '0101')],
    [joinParts('+44 20.', '7946', '.', '0101'), joinParts('+4420', '7946', '0101')],
    [joinParts('+55 11 ', '90000', '-', '0101'), joinParts('+5511', '90000', '0101')],
  ])('normalizes %j to %j', (input, expected) => {
    expect(toE164(input)).toBe(expected);
  });

  it.each([
    ['missing + prefix', joinParts('1', '555', '010', '0101')],
    ['country code starting with 0', joinParts('+0', '555', '010', '0101')],
    ['letters', joinParts('+1', '555', '010', 'CALL')],
    ['too short', '+12345'],
    ['too long (over 15 digits)', '+1234567890123456'],
    ['empty string', ''],
    ['only a plus sign', '+'],
    ['unsupported separators', joinParts('+1/555/', '010', '/', '0101')],
  ])('rejects %s', (_label, input) => {
    expect(toE164(input)).toBeNull();
  });
});
