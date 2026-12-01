import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DEV_LOOPBACK_WS = ['ws://127.0.0.1/*', 'ws://localhost/*', 'ws://[::1]/*'];

function getArgValue(args, name) {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

export function extractChangelogSection(changelog, version) {
  const normalized = changelog.replace(/\r\n/g, '\n');
  const escaped = version.replaceAll('.', '\\.');
  const headingRe = new RegExp(`^## \\[${escaped}\\][^\\n]*$`, 'm');
  const match = headingRe.exec(normalized);
  if (!match) return null;

  const rest = normalized.slice(match.index + match[0].length);
  const nextHeading = rest.search(/^## \[/m);
  const rawBody = (nextHeading === -1 ? rest : rest.slice(0, nextHeading))
    .replace(/^\s*---\s*$/gm, '')
    .trim();
  return rawBody || null;
}

export async function verifyRelease(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const pkg = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(cwd, 'public/manifest.json'), 'utf8'));
  const optionsHtml = await readFile(path.join(cwd, 'options.html'), 'utf8');
  const changelog = await readFile(path.join(cwd, 'CHANGELOG.md'), 'utf8');

  const version = String(pkg.version ?? '');
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid package.json SemVer (expected X.Y.Z): "${version}"`);
  }
  if (manifest.version !== version) {
    throw new Error(`Version mismatch: package.json=${version}, public/manifest.json=${manifest.version}`);
  }

  const optionsMatch = optionsHtml.match(/id="app-version"[^>]*>\s*VERSION\s+(\d+\.\d+\.\d+)\s*</i);
  if (!optionsMatch) {
    throw new Error('Could not find fallback version (#app-version) in options.html');
  }
  if (optionsMatch[1] !== version) {
    throw new Error(`Version mismatch: package.json=${version}, options.html=${optionsMatch[1]}`);
  }

  const notes = extractChangelogSection(changelog, version);
  if (!notes) {
    throw new Error(`Missing or empty CHANGELOG.md section for version [${version}]`);
  }

  if (options.tag) {
    const cleanTag = options.tag.replace(/^refs\/tags\//, '');
    const expectedTag = `v${version}`;
    if (cleanTag !== expectedTag) {
      throw new Error(`Tag mismatch: git tag=${cleanTag}, expected=${expectedTag}`);
    }
  }

  if (options.checkDist) {
    const distManifest = JSON.parse(await readFile(path.join(cwd, 'dist/manifest.json'), 'utf8'));
    if (distManifest.version !== version) {
      throw new Error(`Version mismatch: package.json=${version}, dist/manifest.json=${distManifest.version}`);
    }
    const hosts = Array.isArray(distManifest.host_permissions) ? distManifest.host_permissions : [];
    const leaked = DEV_LOOPBACK_WS.filter((perm) => hosts.includes(perm));
    if (leaked.length > 0) {
      throw new Error(`Production dist/manifest.json leaked dev loopback permissions: ${leaked.join(', ')}`);
    }
  }

  if (options.extractNotesPath) {
    const outPath = path.resolve(cwd, options.extractNotesPath);
    await mkdir(path.dirname(outPath), { recursive: true });
    const releaseDoc = `## Si Translate v${version}\n\n${notes}\n`;
    await writeFile(outPath, releaseDoc, 'utf8');
  }

  return { version, notes };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const tag = getArgValue(args, '--tag');
  const extractNotesPath = getArgValue(args, '--extract-notes');
  const checkDist = args.includes('--check-dist');

  try {
    const { version } = await verifyRelease({ tag, extractNotesPath, checkDist });
    const extras = [
      tag ? `tag=${tag}` : null,
      checkDist ? 'dist=clean' : null,
      extractNotesPath ? `notes=${extractNotesPath}` : null
    ].filter(Boolean);
    console.log(`Release metadata verified for v${version}${extras.length ? ` (${extras.join(', ')})` : ''}.`);
  } catch (err) {
    console.error(`Release verification failed: ${err.message}`);
    process.exit(1);
  }
}
