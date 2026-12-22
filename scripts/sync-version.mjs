// Runs from the npm "version" lifecycle (npm run release:patch / minor / major), after npm has bumped package.json and
// package-lock.json and before it commits. Brings the rest in line: the AssemblyInfo.cs files and the CHANGELOG heading.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOTS = ['native', 'sandbox'];

function findAssemblyInfos(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findAssemblyInfos(full));
    else if (entry.name === 'AssemblyInfo.cs') found.push(full);
  }
  return found;
}

/** Sets the three version attributes of an AssemblyInfo.cs text; line endings stay as they are. */
export function bumpAssemblyInfo(text, version) {
  return text
    .replace(/(AssemblyVersion\(")[^"]*("\))/, `$1${version}.0$2`)
    .replace(/(AssemblyFileVersion\(")[^"]*("\))/, `$1${version}.0$2`)
    .replace(/(AssemblyInformationalVersion\(")[^"]*("\))/, `$1${version}$2`);
}

/** Turns the "## Unreleased" heading into "## <version> (<date>)"; text without one is returned unchanged. */
export function stampChangelog(text, version, date) {
  return text.replace(/^## Unreleased[ \t]*$/m, `## ${version} (${date})`);
}

function rewrite(file, change) {
  const before = fs.readFileSync(file, 'utf8');
  const after = change(before);
  if (after === before) return false;
  fs.writeFileSync(file, after, 'utf8');
  return true;
}

function main() {
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  const date = new Date().toISOString().slice(0, 10);
  const changed = [];
  for (const file of ROOTS.flatMap(findAssemblyInfos)) {
    if (rewrite(file, (text) => bumpAssemblyInfo(text, version))) changed.push(file);
  }
  if (fs.existsSync('CHANGELOG.md') && rewrite('CHANGELOG.md', (text) => stampChangelog(text, version, date))) {
    changed.push('CHANGELOG.md');
  }
  console.log(`version ${version}: updated ${changed.length ? changed.join(', ') : 'nothing else'}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
