/**
 * PowerShell closes a single-quoted string at any of ' (U+0027), ‘ (U+2018), ’ (U+2019), ‚ (U+201A)
 * and ‛ (U+201B), and reads two of them in a row as one literal character. A name with a typographic
 * apostrophe (a user folder called "O’Brien", a file called "Don’t Stop.md") therefore ends the string
 * early unless that character is doubled too, exactly like the straight quote.
 */
const SINGLE_QUOTES = /['‘’‚‛]/g;

/** The text as it goes between the quotes of a PowerShell single-quoted string. */
export function escapePowershellSingleQuoted(value: string): string {
  return value.replace(SINGLE_QUOTES, quote => quote + quote);
}

/** One literal PowerShell string: no variable, expression or escape inside it is expanded. */
export function powershellLiteral(value: string): string {
  return `'${escapePowershellSingleQuoted(value)}'`;
}
