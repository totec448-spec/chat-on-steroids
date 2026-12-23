export type LintCount = [name: string, count: number];
export interface LintSummary {
  total: number;
  byRule: LintCount[];
  byDirectory: LintCount[];
  topFiles: LintCount[];
}
export function groupDirectory(file: string): string;
export function summarize(diagnostics: unknown, topFiles?: number): LintSummary;
export function parseDiagnostics(text: string): Array<{ code?: string; filename?: string }> | null;
export function formatReport(summary: LintSummary): string;
