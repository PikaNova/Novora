import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const outputRoot = path.join(root, 'server-build');
mkdirSync(outputRoot, { recursive: true });
writeFileSync(
  path.join(outputRoot, 'component-version.json'),
  JSON.stringify({
    version,
    commit: process.env.COMMIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || process.env.GIT_COMMIT || null,
    builtAt: new Date().toISOString(),
  }),
);
