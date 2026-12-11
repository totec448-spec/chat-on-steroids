import { describe, expect, it } from 'vitest';
import { redact } from '../src/main/logger.js';

describe('log redaction keeps readable failure codes (#2462)', () => {
  it('does not mask a long kebab-case code made of ordinary lowercase words', () => {
    for (const code of ['attachment-draft-changed-trusted-interaction', 'attachment-draft-changed-editor-replaced', 'project-entry-source-ready-timeout-candidate-count'])
      expect(redact(`refused (${code})`), code).toBe(`refused (${code})`);
  });
  it('still masks anything token-shaped', () => {
    const tokens = ['a'.repeat(44), 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5', 'abcdef0123456789abcdef0123456789abcdef01', 'sk-' + 'x'.repeat(30), 'wordwordwordwordwordwordwordwordword-word', 'abcdefghijklmnopqrstuvwxyz-abcdefghijklmnopqrstuvwxyz'];
    for (const token of tokens) expect(redact(`secret ${token} end`), token).not.toContain(token);
    // A short hyphenated word is untouched, as before.
    expect(redact('attachment-draft-changed')).toBe('attachment-draft-changed');
  });
});
