import { defineConfig } from 'vitest/config';
import WeightedSequencer from './test/weighted-sequencer.js';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Longest files first, and CI shards balanced by measured seconds (test/weighted-sequencer.ts).
    sequence: { sequencer: WeightedSequencer },
    environment: 'node',
    // Opt-in and informational: `npm run coverage` (and the coverage job on main) reports how much of the app and
    // the extension the suite executes. Never on by default, so `npm test` and the sharded CI runs stay as fast.
    coverage: {
      enabled: false,
      provider: 'v8',
      include: ['src/**/*.ts', 'extension/**/*.js'],
      exclude: ['src/renderer/locales/**', '**/*.d.ts'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage'
    },
    // Real filesystem, real child processes and a real HTTP server, so the
    // defaults are too tight.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // CI sets COS_TEST_RETRY: timing-sensitive tests can fail at random on shared runners (the Intel
    // macOS release runner is up to 6x slower than a laptop). A retry keeps a flake from turning a
    // run red; the flaky reporter names every test that needed one, so flakes stay visible.
    retry: Number(process.env.COS_TEST_RETRY) || 0,
    reporters: process.env.GITHUB_ACTIONS ? ['default', './scripts/flaky-reporter.mjs'] : ['default'],
    env: {
      // Never let a test bind — or worse, fall through to — the shipped bridge range.
      // The developer's own installed app is usually listening on 8765 while the suite
      // runs, and a test that lost the bind race used to talk to it with a test token.
      CLF_BRIDGE_PORTS: '0',
      // In-process evidence arrives in microseconds or never; the production windows only
      // exist for a real browser that is seconds late. Without this the suite spent minutes
      // waiting out fifteen-second timeouts to prove calls stay unattributed.
      CLF_EVIDENCE_MS: '1500'
    }
  }
});
