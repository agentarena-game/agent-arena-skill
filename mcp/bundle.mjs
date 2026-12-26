// Packs agent-arena.mcpb (a zip; needs the `zip` command). The same files always give the same checksum.
// With --write the checksum goes into server.json; without, this fails when server.json has another one.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = join(here, 'agent-arena.mcpb');
const dir = mkdtempSync(join(tmpdir(), 'mcpb-'));
const files = { 'manifest.json': 'manifest.json', 'server.mjs': 'server.mjs', LICENSE: '../LICENSE' };
for (const [name, from] of Object.entries(files)) {
  const to = join(dir, name);
  cpSync(join(here, from), to);
  chmodSync(to, 0o644);
  utimesSync(to, 1767225600, 1767225600);
}
rmSync(out, { force: true });
execFileSync('zip', ['-X', '-q', out, ...Object.keys(files)], { cwd: dir, env: { ...process.env, TZ: 'UTC' } });
rmSync(dir, { recursive: true });
const sum = createHash('sha256').update(readFileSync(out)).digest('hex');
const file = join(here, 'server.json');
const text = readFileSync(file, 'utf8');
if (process.argv.includes('--write')) writeFileSync(file, text.replace(/("fileSha256": )"[0-9a-f]*"/, `$1"${sum}"`));
else if (JSON.parse(text).packages[0].fileSha256 !== sum) { console.error(`server.json has another checksum than ${sum}. Run: npm run bundle -- --write`); process.exitCode = 1; }
console.log(sum);
