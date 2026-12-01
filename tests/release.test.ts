import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractChangelogSection, verifyRelease } from '../scripts/verify-release.mjs';

async function createFixtureRepo(overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'si-release-test-'));
  const version = overrides.version ?? '0.8.0';
  await mkdir(path.join(dir, 'public'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'si-translate', version }));
  await writeFile(
    path.join(dir, 'public/manifest.json'),
    JSON.stringify({ version: overrides.manifestVersion ?? version })
  );
  await writeFile(
    path.join(dir, 'options.html'),
    `<p class="version" id="app-version">VERSION ${overrides.optionsVersion ?? version}</p>`
  );
  await writeFile(
    path.join(dir, 'CHANGELOG.md'),
    overrides.changelog ?? `# Changelog\n\n## [${version}] - 2026-12-02\n\n### Added\n- Feature A\n\n---\n\n## [0.7.0]\n- Old\n`
  );
  if (overrides.distManifest) {
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist/manifest.json'), JSON.stringify(overrides.distManifest));
  }
  return dir;
}

test('extractChangelogSection returns only the target version body', () => {
  const body = extractChangelogSection(
    '# Log\n\n## [0.8.0] - 2026-12-02\n- Item 1\n- Item 2\n\n---\n\n## [0.7.0]\n- Old item\n',
    '0.8.0'
  );
  assert.equal(body, '- Item 1\n- Item 2');
  assert.equal(extractChangelogSection('# Log\n\n## [0.7.0]\n- Old\n', '0.8.0'), null);
});

test('verifyRelease succeeds and extracts notes when metadata and dist are clean', async () => {
  const dir = await createFixtureRepo({
    distManifest: { version: '0.8.0', host_permissions: ['https://*/*', 'wss://dashscope.aliyuncs.com/*'] }
  });
  try {
    const outPath = 'artifacts/notes.md';
    const result = await verifyRelease({ cwd: dir, tag: 'refs/tags/v0.8.0', checkDist: true, extractNotesPath: outPath });
    assert.equal(result.version, '0.8.0');
    const written = await readFile(path.join(dir, outPath), 'utf8');
    assert.match(written, /^## Si Translate v0\.8\.0/);
    assert.match(written, /Feature A/);
    assert.doesNotMatch(written, /Old/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyRelease rejects mismatched options fallback version, tag, or leaked loopback permissions', async () => {
  const badOptions = await createFixtureRepo({ optionsVersion: '0.7.0' });
  const badTag = await createFixtureRepo();
  const leakedDist = await createFixtureRepo({
    distManifest: { version: '0.8.0', host_permissions: ['https://*/*', 'ws://127.0.0.1/*'] }
  });
  try {
    await assert.rejects(() => verifyRelease({ cwd: badOptions }), /options\.html=0\.7\.0/);
    await assert.rejects(() => verifyRelease({ cwd: badTag, tag: 'v0.9.0' }), /Tag mismatch/);
    await assert.rejects(() => verifyRelease({ cwd: leakedDist, checkDist: true }), /leaked dev loopback/);
  } finally {
    await Promise.all([
      rm(badOptions, { recursive: true, force: true }),
      rm(badTag, { recursive: true, force: true }),
      rm(leakedDist, { recursive: true, force: true })
    ]);
  }
});
