// A pretend Wrangler for the setup tests. It only reads and writes the JSON file named in STUB_STATE.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.STUB_STATE;
if (!file) process.exit(2);
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const command = args.slice(0, args[0] === 'd1' || args[0] === 'deployments' ? 2 : 1).join(' ');
state.calls.push(args.join(' '));

function end(code, out = '') {
  writeFileSync(file, JSON.stringify(state));
  if (out) (code ? process.stderr : process.stdout).write(out);
  process.exit(code);
}

if (state.fail === command) {
  delete state.fail; // fails once
  end(1, 'A made-up network error\n');
}
if (command === 'whoami') {
  if (!state.loggedIn) end(1, '{"loggedIn":false}\n');
  end(0, JSON.stringify({ loggedIn: true, authType: 'OAuth Token', email: 'friend@example.com', accounts: state.accounts }));
}
if (command === 'login') { state.loggedIn = true; end(0); }
if (command === 'deployments list') {
  const name = args[args.indexOf('--name') + 1];
  state.workers.includes(name) ? end(0, '[]') : end(1, 'This Worker does not exist on your account. [code: 10007]\n');
}
if (command === 'd1 list') end(0, JSON.stringify(state.databases));
if (command === 'd1 create') {
  state.databases.push({ name: args[2], uuid: `00000000-0000-4000-8000-${String(state.databases.length + 1).padStart(12, '0')}` });
  end(0, 'Successfully created DB\n');
}
if (command === 'd1 execute') {
  if (!state.databases.some(d => d.name === args[2])) end(1, 'No such database\n');
  state.tables.push(args[2]);
  end(0);
}
if (command === 'deploy') {
  const { name } = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\/\/.*$/gm, ''));
  if (!state.workers.includes(name)) state.workers.push(name);
  appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH,
    JSON.stringify({ type: 'deploy', targets: [`https://${name}.example-account.workers.dev`] }) + '\n');
  end(0);
}
end(1, `Unknown command: ${args.join(' ')}\n`);
