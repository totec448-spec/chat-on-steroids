import { describe, expect, it } from 'vitest';
import { escapePowershellSingleQuoted, powershellLiteral } from '../src/main/powershell-quote.js';

describe('PowerShell single-quoted text', () => {
  it('doubles every character PowerShell reads as a single quote', () => {
    expect(powershellLiteral("it's")).toBe("'it''s'");
    expect(powershellLiteral('\u2018\u2019\u201a\u201b')).toBe("'\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b'");
    expect(escapePowershellSingleQuoted('C:\\Users\\O\u2019Brien')).toBe('C:\\Users\\O\u2019\u2019Brien');
  });

  it('leaves text without a quote, and every other special character, as it is', () => {
    expect(powershellLiteral('C:\\Program Files\\a $(b) `c` "d"')).toBe("'C:\\Program Files\\a $(b) `c` \"d\"'");
    expect(powershellLiteral('')).toBe("''");
  });
});
