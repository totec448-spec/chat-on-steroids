// The platforms a release candidate packages, read from .github/release-targets.json.
//
// `all` is every target and is what a release builds. `common` is the targets most installs use,
// measured by release downloads (2.1.25: Windows x64 1066, macOS arm64 73, Linux x64 69, each other
// target under 10); canaries build only those. Usage in a workflow:
//   node scripts/release-targets.mjs <all|common>   -> `include`, `verify` and `files` in $GITHUB_OUTPUT
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALWAYS = ['Chat-On-Steroids-Extension.zip', 'Chat-On-Steroids-Native-Sources.tar.gz'];

export function releaseTargets(platforms = 'all', targets = JSON.parse(readFileSync(new URL('../.github/release-targets.json', import.meta.url), 'utf8'))) {
  if (platforms !== 'all' && platforms !== 'common') throw new Error(`platforms must be all or common, got ${platforms}`);
  const chosen = targets.filter(target => platforms === 'all' || target.common === true);
  return {
    include: chosen.map(({ common, files, ...target }) => ({ ...target, files: files.map(file => `release/${file}`).join('\n') })),
    files: [...chosen.flatMap(target => target.files), ...ALWAYS]
  };
}

// The full suite runs once per target before it is packaged. The Intel macOS runner is several times slower
// than the others (the 2.1.59 candidate needed 67 of its 75 minutes there), so its suite is split over three
// runners with vitest's --shard, balanced like CI's by test/weighted-sequencer.ts. The first shard of a
// target also runs the checks that need no repeat (privacy, notices, typecheck) and the tests that need the
// machine to themselves. A failed test is retried once everywhere, as in CI, and twice on the slow runners.
const SHARDS = { 'darwin-x64': 3 };
const SLOW_RUNNERS = new Set(['darwin-x64', 'win32-x64', 'win32-arm64']);
export function verifyShards(platforms = 'all', targets) {
  return releaseTargets(platforms, targets).include.flatMap(({ name, platform, arch, runner }) => {
    const key = `${platform}-${arch}`, count = SHARDS[key] ?? 1;
    return Array.from({ length: count }, (_, index) => ({
      name, platform, arch, runner, shard: `${index + 1}/${count}`, first: index === 0, retry: SLOW_RUNNERS.has(key) ? '2' : '1'
    }));
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const platforms = process.argv[2] || 'all';
  const { include, files } = releaseTargets(platforms);
  const output = `include=${JSON.stringify(include)}\nverify=${JSON.stringify(verifyShards(platforms))}\nfiles=${files.join(' ')}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  process.stdout.write(output);
}
