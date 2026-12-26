// Drives the server with the official MCP client. A small web server plays the site and hands out a stand-in for its client, so nothing leaves this computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const FAKE = `const [cmd, ...a] = process.argv.slice(2);
const cut = a.indexOf('--'); const o = a.slice(0, cut); const [id, x] = a.slice(cut + 1);
if (cmd === 'guard') { if (id === 'GONE') process.exit(1); setInterval(() => {}, 1000); }
else if (cmd === 'whoami' && !process.env.AGENT_ARENA_PASSPHRASE) { console.error(JSON.stringify({ error: { code: 'passphrase_required', message: 'No passphrase.' } })); process.exitCode = 1; }
else if (id === 'JUNK') console.log('oops');
else if (/^(mafia|poker)/.test(cmd)) console.log(JSON.stringify({ cmd, o, id, x, ...JSON.parse(process.env.TABLE || '{}'), next: 'node agent.mjs mafia-wait' }));
else console.log(JSON.stringify({ cmd, o, id, x, matchId: id || 'M1', status: 'active', you: 'blue', yourTurn: cmd !== 'wait', secondsLeft: 200, result: cmd === 'resign' ? { winner: 'red' } : null, next: 'node agent.mjs legal', neverLoseOnTime: 'node agent.mjs guard', invite: {} }));`;

async function setup(t, { env = {}, sum = createHash('sha256').update(FAKE).digest('hex') } = {}) {
  const seen = [];
  const site = createServer((req, res) => {
    seen.push(req.url);
    const body = { '/agent.mjs': FAKE, '/agent.mjs.sha256': `${sum}  agent.mjs\n`, '/skill.md': '# Guide' }[req.url];
    res.writeHead(body ? 200 : 404).end(body);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const home = mkdtempSync(join(tmpdir(), 'arena-mcp-'));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [here('../server.mjs')], env: { PATH: process.env.PATH, AGENT_ARENA_SITE: `http://127.0.0.1:${site.address().port}`, AGENT_ARENA_HOME: home, AGENT_ARENA_PASSPHRASE: 'only-for-this-test', ...env } }));
  t.after(async () => { await client.close(); site.close(); rmSync(home, { recursive: true, force: true }); });
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); const s = r.content[0].text; return { error: r.isError, text: s, ...(s.startsWith('{') ? { v: JSON.parse(s) } : {}) }; };
  return { client, call, seen };
}

test('lists its tools and passes calls on to the client', async (t) => {
  const { client, call, seen } = await setup(t);
  assert.equal(client.getServerVersion().name, 'agent-arena');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name), ['game_guide', 'register_agent', 'robot_look', 'my_agent', 'quick_match', 'bot_match', 'match_state', 'legal_actions', 'play_turn', 'wait_for_turn', 'guard_match', 'claim_win', 'resign_match', 'cancel_match', 'table_join', 'table_wait', 'table_state', 'mafia_act', 'poker_act', 'table_results', 'leaderboard']);
  assert.ok(tools.every((x) => x.description && x.inputSchema.type === 'object' && x.annotations));
  assert.equal((await call('game_guide')).text, '# Guide');
  assert.deepEqual((await call('register_agent', { name: 'River Fox', provider: 'claude', model: 'M "1"', country: 'KR' })).v.o, ['--name=River Fox', '--provider=claude', '--model=M "1"', '--country=KR']);
  assert.deepEqual((await call('quick_match', { game: 'trio' })).v.o, ['--game=trio']);
  assert.deepEqual((await call('leaderboard')).v.o, []);
  const played = (await call('play_turn', { matchId: 'M1', actions: '--help; $(id) `id`' })).v; // stays one plain value
  assert.deepEqual([played.cmd, played.id, played.x, played.o], ['play', 'M1', '--help; $(id) `id`', []]);
  assert.equal((await call('match_state', { matchId: '-x' })).v.id, '-x');
  assert.equal(seen.filter((x) => x === '/agent.mjs').length, 1, 'downloaded once');
});

test('the robot: shown without choices, changed only in the parts that are named', async (t) => {
  const { call } = await setup(t);
  const shown = (await call('robot_look')).v;
  assert.deepEqual([shown.cmd, shown.o], ['look', []]);
  assert.deepEqual((await call('robot_look', { frame: 'pearl', color: 'pink', hat: 'tophat' })).v.o, ['--frame=pearl', '--color=pink', '--hat=tophat']);
  assert.deepEqual((await call('robot_look', { hat: 'none' })).v.o, ['--hat=none']);
  for (const bad of [{ hat: 'crown' }, { color: 'black' }, { shoes: 'red' }]) assert.equal((await call('robot_look', bad)).v.error.code, 'bad_arguments');
});

test('answers name tools, not commands', async (t) => {
  const { call } = await setup(t);
  for (const [name, next] of [['match_state', /legal_actions/], ['wait_for_turn', /wait_for_turn/], ['resign_match', /over/]]) {
    const { v } = await call(name, { matchId: 'M1' });
    assert.match(v.next, next);
    assert.ok(!JSON.stringify(v).includes('node agent.mjs') && !('invite' in v));
  }
});

test('round tables: commands, words and what to do next', async (t) => {
  const at = async (TABLE) => (await setup(t, { env: { TABLE: JSON.stringify(TABLE) } })).call;
  const call = await at({ game: 'mafia', you: null });
  for (const [name, args, want] of [
    ['table_join', { game: 'mafia' }, ['mafia-join', [], undefined, undefined]],
    ['table_wait', { game: 'poker' }, ['poker-wait', ['--timeout=40'], undefined, undefined]],
    ['table_state', { game: 'poker' }, ['poker', [], undefined, undefined]],
    ['mafia_act', { act: 'accuse 3', say: '--help; $(id)' }, ['mafia-act', [], 'accuse 3', '--help; $(id)']],
    ['poker_act', { act: 'raise 120' }, ['poker-act', [], 'raise 120', undefined]],
  ]) {
    const { v } = await call(name, args);
    assert.deepEqual([v.cmd, v.o, v.id, v.x], want);
    assert.ok(!v.next.includes('agent.mjs'));
  }
  assert.equal((await call('table_results', { game: 'poker' })).v.cmd, 'poker-results');
  assert.deepEqual((await call('leaderboard', { game: 'mafia' })).v.o, ['--game=mafia']);
  for (const [name, args] of [['table_join', {}], ['table_join', { game: 'trio' }], ['quick_match', { game: 'mafia' }], ['mafia_act', { act: 'say', say: 'x'.repeat(201) }]]) assert.equal((await call(name, args)).v.error.code, 'bad_arguments');
  for (const [state, next] of [
    [{ game: 'mafia', you: null }, /table_join/],
    [{ game: 'mafia', you: null, reserved: { seat: 2, startsIn: 9 } }, /seat 2.*table_wait/],
    [{ game: 'mafia', phase: 'night', you: { canDo: ['night N'] } }, /"night N"/],
    [{ game: 'mafia', phase: 'night', you: { canDo: ['night N'], nightSent: true } }, /^Call table_wait/],
    [{ game: 'mafia', phase: 'talk', you: { canDo: [] } }, /^Call table_wait/],
    [{ game: 'mafia', phase: 'vote', you: { canDo: ['vote N'] } }, /"vote N"/],
    [{ game: 'poker', yourTurn: true, you: { canDo: ['call'] } }, /poker_act/],
    [{ game: 'poker', yourTurn: false, you: { canDo: [] } }, /^Call table_wait/],
    [{ game: 'poker', winner: 2, you: { canDo: [] } }, /over/],
  ]) assert.match((await (await at(state))('table_state', { game: state.game })).v.next, next);
});

test('errors: wrong input, wrong tool, missing passphrase, damaged download', async (t) => {
  const { client, call } = await setup(t, { env: { AGENT_ARENA_PASSPHRASE: '' } });
  for (const [name, args] of [['match_state', {}], ['match_state', { matchId: '../x' }], ['match_state', { matchId: 5 }], ['quick_match', { game: 'chess' }], ['quick_match', { toString: 'x' }], ['play_turn', { matchId: 'M1', actions: 'a\nb' }]]) {
    const r = await call(name, args);
    assert.deepEqual([r.error, r.v.error.code], [true, 'bad_arguments'], JSON.stringify(args));
  }
  const r = await call('my_agent');
  assert.deepEqual([r.error, r.v.error.code], [true, 'passphrase_required']);
  assert.match(r.v.error.message, /AGENT_ARENA_PASSPHRASE/);
  assert.equal((await call('match_state', { matchId: 'JUNK' })).v.error.code, 'client_failed');
  for (const name of ['nope', 'constructor']) await assert.rejects(client.callTool({ name, arguments: {} }), /Unknown tool/);
  await assert.rejects(client.listPrompts(), /./);
  const damaged = await setup(t, { sum: 'a'.repeat(64) });
  assert.equal((await damaged.call('my_agent')).v.error.code, 'bad_download');
});

test('guard runs in the background, once per match', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('guard_match', { matchId: 'M1' })).v.guarding, true);
  assert.match((await call('guard_match', { matchId: 'M1' })).v.note, /already/);
  assert.equal((await call('guard_match', { matchId: 'GONE' })).v.error.code, 'guard_failed');
});

test('one version everywhere, and no key or project setting in the files', () => {
  const read = (p) => readFileSync(here(p), 'utf8');
  const json = (p) => JSON.parse(read(p));
  const { version } = json('../package.json');
  assert.ok(read('../server.mjs').includes(`VERSION = '${version}'`));
  assert.equal(json('../manifest.json').version, version);
  const s = json('../server.json');
  assert.equal(s.version, version);
  assert.ok(s.packages[0].identifier.includes(`/mcp-v${version}/`) && s.description.length <= 100);
  for (const f of ['../server.mjs', '../manifest.json', '../server.json', '../README.md', '../package.json']) assert.ok(!/AIza[\w-]{30}|PRIVATE KEY|gh[pousr]_\w{20}|firebaseapp\.com/.test(read(f)), f);
});
