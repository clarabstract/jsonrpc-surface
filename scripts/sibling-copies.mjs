// This package installs its sibling packages as copies (install-links=true in
// .npmrc), so that every sibling shares one copy of
// graphql. npm doesn't refresh a copied directory dependency when only its
// files change, so:
//   node scripts/sibling-copies.mjs check    fails if a copy differs from the sibling's dist
//   node scripts/sibling-copies.mjs refresh  removes the copies, then run `npm install`
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIBLINGS = ['graphql-command-runner', 'pg-tenant-guard', 'jwt-tenant-auth', 'node-http-refusal'];

function digest(dir) {
  if (!existsSync(dir)) return null;
  const hash = createHash('sha256');
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else hash.update(path.relative(dir, p)).update(readFileSync(p));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

const mode = process.argv[2];
if (mode === 'refresh') {
  for (const name of SIBLINGS) rmSync(path.join(root, 'node_modules', name), { recursive: true, force: true });
  console.log('Removed the sibling copies; now run npm install.');
} else if (mode === 'check') {
  const stale = SIBLINGS.filter((name) => {
    const source = digest(path.join(root, '..', name, 'dist'));
    const copy = digest(path.join(root, 'node_modules', name, 'dist'));
    return source === null || source !== copy;
  });
  if (stale.length) {
    console.error(`Out of date: ${stale.join(', ')}. Build them, then run: npm run refresh-siblings`);
    process.exit(1);
  }
} else {
  console.error('usage: node scripts/sibling-copies.mjs check|refresh');
  process.exit(2);
}
