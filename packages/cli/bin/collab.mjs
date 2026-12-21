#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { workerCommands, runWorker } from '../src/worker.mjs';
import { coordinatorCommands, runCoordinator } from '../src/coordinator.mjs';
import { serverAway, watchInbox } from '../src/inbox-watch.mjs';
import { seatRun } from '../src/seat-run.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { commands, commandOptions, flagName, globals, scopes } from '../src/commands.mjs';
import { CliError, request, session, store } from '../src/client.mjs';
import { login, refresh } from '../src/auth.mjs';
import cliPackage from '../package.json' with { type: 'json' };

const booleans = new Set(['help', 'version', 'json', 'all', 'yes', 'dry-run', 'read-only', 'manage-existing', 'once']);
const RAW_OUTPUT = Symbol('rawOutput');
function parse(argv) {
  const words = [], options = Object.create(null);
  let rest;
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    // Everything after -- belongs to the program that seat run starts, untouched.
    if (item === '--') { rest = argv.slice(i + 1); break; }
    if (!item.startsWith('--')) { words.push(item); continue; }
    const [key, ...parts] = item.slice(2).split('=');
    if (Object.hasOwn(options, key)) throw new CliError('duplicate_option', 'Each option can be supplied only once.');
    if (booleans.has(key)) {
      if (parts.length) throw new CliError('invalid_option', `--${key} does not take a value.`);
      options[key] = true;
    } else {
      const value = parts.length ? parts.join('=') : argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : undefined;
      options[key] = value;
    }
  }
  return { words, options, rest };
}
function allowed(options, names) {
  if (Object.keys(options).some(key => !names.includes(key))) throw new CliError('unknown_flag', `Supported options: ${names.map(n => `--${n}`).join(', ')}`);
  for (const key of Object.keys(options)) if (options[key] === undefined) throw new CliError('missing_value', `--${key} requires a value.`);
}
function checkedDeletePreview(value, identifier, projectId) {
  if (!value || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value.id) ||
      !(value.issueKey === null || typeof value.issueKey === 'string') || typeof value.title !== 'string' ||
      value.projectId !== projectId || (value.id !== identifier && value.issueKey !== identifier) ||
      value.counts?.issues !== 1 || ['comments', 'relations', 'workLogs'].some(key => !Number.isSafeInteger(value.counts?.[key]) || value.counts[key] < 0)) {
    throw new CliError('invalid_preview', 'Deletion preview did not match the requested issue and project, or its affected counts were invalid. No deletion was sent.', 5);
  }
  const { id, issueKey, title } = value;
  const { issues, comments, relations, workLogs } = value.counts;
  return { id, issueKey, title, projectId, counts: { issues, comments, relations, workLogs } };
}
function converted(value, type) {
  if (type === 'string') return value;
  if (type === 'boolean' && ['true', 'false'].includes(value)) return value === 'true';
  if (type === 'integer' && /^-?(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  if (type === 'array') { try { const data = JSON.parse(value); if (Array.isArray(data) && data.every(v => typeof v === 'string')) return data; } catch { /* Fixed error below. */ } }
  throw new CliError('invalid_value', `Expected ${type}; arrays use JSON and booleans use true or false.`);
}
function validDateTime(value) {
  return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10);
}
async function boundedBytes(file, limit, message) {
  const stream = file === '-' ? process.stdin : fs.createReadStream(file);
  const chunks = []; let size = 0;
  const timer = setTimeout(() => stream.destroy(new Error('input timeout')), 30000);
  try {
    for await (const chunk of stream) { size += chunk.length; if (size > limit) throw new CliError('input_too_large', message); chunks.push(Buffer.from(chunk)); }
    return Buffer.concat(chunks);
  } finally { clearTimeout(timer); if (file !== '-') stream.destroy(); }
}
const boundedInput = async file => (await boundedBytes(file, 1024 * 1024, 'Input is limited to 1 MiB.')).toString('utf8');
const localCommands = ['auth login', 'auth status', 'auth refresh', 'auth logout', 'config show', 'config set --workspace ID [--project ID]', 'schema', 'update'];
const localCommandHelp = {
  'auth login': { description: 'Sign in through your browser and approve access.', options: ['url', 'workspace', 'read-only', 'profile', 'json'] },
  'auth status': { description: 'Show the saved login state without printing tokens.', options: ['profile', 'json'] },
  'auth refresh': { description: 'Refresh the saved login.', options: ['profile', 'json'] },
  'auth logout': { description: 'Remove the saved login from this computer.', options: ['profile', 'json'] },
  'config show': { description: 'Show the saved origin and context without tokens.', options: ['profile', 'json'] },
  'config set': { description: 'Save a verified workspace and/or project context.', options: ['workspace', 'project', 'profile', 'json'] },
  'update': { description: 'Update the installed native executable with the one-command installer.', options: ['json'] },
  'schema': { description: 'Print the machine-readable command schema as JSON.', options: [] },
  'help': { description: 'Show general help or help for one command.', options: [] },
};
const workerExtras = name => name === 'worker setup' ? ['host', 'cwd', 'claude', 'model', 'tools', 'review-agent', 'attempt-usd', 'daily-usd', 'timeout-seconds', 'poll-seconds', 'max-restarts', 'max-starts', 'manage-existing', 'label-ids'] : ['worker install', 'worker uninstall'].includes(name) ? ['dry-run'] : name === 'worker run' ? ['service-id'] : [];
const coordinatorExtras = name => name === 'coordinator setup' ? ['workers', 'overdue-seconds', 'stall-seconds', 'poll-seconds'] : ['coordinator install', 'coordinator uninstall'].includes(name) ? ['dry-run'] : name === 'coordinator run' ? ['service-id'] : name === 'coordinator status' ? ['page'] : [];
const knownCommandWords = new Set([...Object.keys(commands).map(name => name.split(' ')[0]), ...Object.keys(workerCommands).map(name => name.split(' ')[0]), ...Object.keys(coordinatorCommands).map(name => name.split(' ')[0]), 'auth', 'config', 'update', 'schema', 'help', 'orca']);
function schemaFor(names) {
  const all = Object.fromEntries(Object.entries(commands).map(([name, spec]) => [name, { ...spec, options: commandOptions(name, spec) }]));
  return { name: 'collab', version: cliPackage.version, output: 'JSON on stdout; errors and deletion previews on stderr', commands: names ? Object.fromEntries(names.map(name => [name, all[name]])) : all, localCommands, workerCommands, coordinatorCommands, globals, input: '--input FILE|- for a JSON body, or named field flags; --content-file/--description-file FILE|- for text', pagination: '--all on issues list, notes list, worklogs list; at most 100 pages', scopes };
}
const raw = text => ({ [RAW_OUTPUT]: text });
const terminalHelp = options => Boolean(process.stdout.isTTY) && !options.json;
const waitDescription = spec => spec.wait === 'optional' ? 'without it the command reads once' : 'default 30';
const constraintText = rule => [
  rule?.enum && `values: ${rule.enum.join(', ')}`,
  rule?.minimum !== undefined && `minimum ${rule.minimum}`,
  rule?.maximum !== undefined && `maximum ${rule.maximum}`,
  rule?.minLength !== undefined && `minimum length ${rule.minLength}`,
  rule?.maxLength !== undefined && `maximum length ${rule.maxLength}`,
  rule?.trim && 'trimmed',
  rule?.format && `format: ${rule.format}`,
  rule?.pattern && `pattern: ${rule.pattern}`,
].filter(Boolean).join(', ');
function humanFlagLines(name, spec) {
  const fields = Object.fromEntries(Object.entries(spec.fields).map(([key, type]) => [flagName(key), { key, type }]));
  const queries = Object.fromEntries(Object.entries(spec.query).map(([key, type]) => [flagName(key), { key, type }]));
  const locals = Object.fromEntries(Object.entries(spec.localOptions || {}).map(([key, type]) => [flagName(key), { key, type }]));
  const special = {
    input: ['FILE|-', 'JSON body (at most 1 MiB); use - for stdin'],
    yes: ['', 'Confirm the action (a --dry-run preview does not need it where supported)'],
    'dry-run': ['', 'Print what would be sent without sending it'],
    all: ['', 'Fetch every page (at most 100 pages / 10,000 items)'],
    'wait-seconds': ['INTEGER', `Wait 1 to ${spec.waitMax ?? 60} seconds (${waitDescription(spec)})`],
  };
  const globalDetails = {
    url: ['URL', 'Server origin (global)'],
    profile: ['NAME', 'Saved login profile (global; default default)'],
    workspace: ['ID', 'Workspace override (global)'],
    project: ['ID', 'Project override (global)'],
    timeout: ['SECONDS', 'Per-request timeout, 1 to 120 (global; default 30)'],
    json: ['', 'Machine-readable JSON output (global)'],
  };
  return commandOptions(name, spec).map(option => {
    let type, detail;
    if (fields[option]) {
      type = fields[option].type;
      detail = (spec.required || []).includes(fields[option].key) ? 'required' : '';
    } else if (queries[option]) {
      const { key, type: queryType } = queries[option];
      type = queryType;
      const parts = [];
      if ((spec.requiredQuery || []).includes(key)) parts.push('required');
      if (spec.defaults?.[key] !== undefined) parts.push(`CLI default: ${spec.defaults[key]}`);
      if (spec.defaultDescriptions?.[key]) parts.push(`default: ${spec.defaultDescriptions[key]}`);
      const limits = constraintText(spec.constraints?.[key]);
      if (limits) parts.push(limits);
      detail = parts.join('; ');
    } else if (locals[option]) {
      type = locals[option].type === 'boolean' && booleans.has(option) ? '' : locals[option].type;
      detail = (spec.requiredOptions || []).includes(locals[option].key) ? 'required' : '';
    } else if (Object.hasOwn(special, option)) {
      [type, detail] = special[option];
    } else if (option.endsWith('-file') && Object.hasOwn(spec.fields, option.slice(0, -5))) {
      type = 'FILE|-';
      detail = `Read --${option.slice(0, -5)} text from a file or stdin (-)`;
    } else if (globalDetails[option]) {
      [type, detail] = globalDetails[option];
    } else {
      type = 'string'; detail = '';
    }
    const value = type ? ` <${type}>` : '';
    return `  --${option}${value}${detail ? `  ${detail}` : ''}`;
  });
}
function humanRequiredLines(spec) {
  const lines = [];
  if (spec.setupPreview) lines.push('  PROJECT [PROJECT ...]  One or more project IDs or prefixes');
  for (const key of spec.required || []) lines.push(`  --${flagName(key)} <${spec.fields[key] ?? 'string'}>`);
  for (const key of spec.requiredQuery || []) lines.push(`  --${flagName(key)} <${spec.query[key] ?? 'string'}>`);
  for (const key of spec.requiredOptions || []) lines.push(`  --${flagName(key)}${spec.localOptions?.[key] && !booleans.has(flagName(key)) ? ` <${spec.localOptions[key]}>` : ''}`);
  if (!lines.length) lines.push('  None.');
  if (spec.defaultProject || spec.requiredQuery?.includes('projectId')) lines.push('  The project may also come from --project or saved context.');
  if (spec.method === 'DELETE' && spec.deletePreview) lines.push('  --yes is required unless --dry-run reads only the preview.');
  else if (spec.method === 'DELETE') lines.push('  --yes');
  else if (spec.setupPreview) lines.push('  --yes applies the setup; without it the command prints the preview.');
  return lines;
}
function humanLimitLines(name, spec) {
  const accepted = new Set(commandOptions(name, spec));
  const lines = [];
  for (const [key, rule] of Object.entries(spec.constraints || {})) {
    const text = constraintText(rule);
    if (text) lines.push(`  --${flagName(key)}: ${text}`);
  }
  if (spec.wait) lines.push(`  --wait-seconds: 1 to ${spec.waitMax ?? 60} seconds (${waitDescription(spec)})`);
  lines.push('  --timeout: 1 to 120 seconds (default 30)');
  if (accepted.has('input')) lines.push('  --input: at most 1 MiB, read within 30 seconds');
  if ([...accepted].some(option => option.endsWith('-file') && Object.hasOwn(spec.fields, option.slice(0, -5)))) lines.push('  Text files: at most 1 MiB, read within 30 seconds');
  if (name === 'issues attach') lines.push('  --file: at most 5 MiB');
  for (const [key, limit] of Object.entries({ limit: '1 to 100', page: 'at least 1', offset: 'at least 0' })) {
    if (accepted.has(key) && !spec.constraints?.[key]) lines.push(`  --${key}: ${limit}`);
  }
  if (accepted.has('all')) lines.push('  --all: at most 100 pages / 10,000 items');
  return lines;
}
function humanCommandHelp(name, spec) {
  const placeholders = [...spec.path.matchAll(/:(\w+)/g)].map(([, key]) => key === 'childId' ? 'CHILD_ID' : 'ID');
  const args = spec.setupPreview ? ['PROJECT', '[PROJECT ...]'] : placeholders;
  const usage = ['collab', name, ...args, '[options]'].join(' ');
  const lines = [`collab ${name}`, '', 'Usage:', `  ${usage}`, '', `Method: ${spec.method} /api/apps/auth/${spec.path}`];
  if (spec.description) lines.push('', spec.description);
  lines.push('', 'Required fields:', ...humanRequiredLines(spec), '', 'Supported flags:', ...humanFlagLines(name, spec), '', 'Known limits:', ...humanLimitLines(name, spec), '', 'More help:', '  Run `collab --help` for all commands. Run `collab schema` or add `--json` for JSON.');
  return `${lines.join('\n')}\n`;
}
function humanRootHelp() {
  const groups = new Map();
  for (const name of [...Object.keys(commands), ...Object.keys(workerCommands), ...Object.keys(coordinatorCommands)]) {
    const [first, ...rest] = name.split(' ');
    if (!groups.has(first)) groups.set(first, []);
    groups.get(first).push(rest.length ? rest.join(' ') : first);
  }
  const pad = Math.max(...[...groups.keys()].map(group => group.length));
  const lines = [
    `collab ${cliPackage.version}`, '', 'Usage:',
    '  collab <command> [arguments] [options]',
    '  collab <command> --help      Show help for one command',
    '  collab help <command>        Show help for one command',
    '  collab schema                Print the command schema as JSON',
    '  collab --version             Print the version', '',
    'Commands:', ...[...groups].map(([group, children]) => `  ${group.padEnd(pad)}  ${children.join(', ')}`), '',
    'Local commands:',
    '  auth login, auth status, auth refresh, auth logout',
    '  config show, config set',
    '  update, schema, help', '',
    'Run `collab <command> --help` for required fields, limits and supported flags.',
    'Pipe output or add `--json` for JSON; `collab schema` always prints JSON.',
  ];
  return `${lines.join('\n')}\n`;
}
function humanSimpleHelp(name, description, options) {
  const lines = [`collab ${name}`, '', 'Usage:', `  collab ${name}${options.length ? ' [options]' : ''}`, '', description, '', 'Supported flags:', ...(options.length ? options.map(option => `  --${option}`) : ['  None.']), '', 'More help:', '  Run `collab --help` for all commands.'];
  return `${lines.join('\n')}\n`;
}
function resolveHelpTarget(tokens) {
  if (!tokens.length) return null;
  const two = tokens.slice(0, 2).join(' ');
  if (tokens.length === 2 && Object.hasOwn(commands, two)) return { kind: 'api', name: two, spec: commands[two] };
  if (tokens.length === 1 && Object.hasOwn(commands, tokens[0])) return { kind: 'api', name: tokens[0], spec: commands[tokens[0]] };
  const joined = tokens.join(' ');
  if (Object.hasOwn(workerCommands, joined)) return { kind: 'service', name: joined };
  if (Object.hasOwn(coordinatorCommands, joined)) return { kind: 'service', name: joined };
  if (Object.hasOwn(localCommandHelp, joined)) return { kind: 'local', name: joined, ...localCommandHelp[joined] };
  throw new CliError('unknown_command', 'Unknown command. Run collab --help.');
}
function helpForTokens(tokens, options) {
  const target = resolveHelpTarget(tokens);
  if (!target) return terminalHelp(options) ? raw(humanRootHelp()) : schemaFor();
  if (target.kind === 'api') return terminalHelp(options) ? raw(humanCommandHelp(target.name, target.spec)) : schemaFor([target.name]);
  if (target.kind === 'service') {
    const optionsList = workerCommands[target.name] ? ['profile', 'workspace', 'agent', 'json', 'config-dir', ...workerExtras(target.name)] : ['profile', 'workspace', 'project', 'agent', 'json', 'config-dir', ...coordinatorExtras(target.name)];
    const description = workerCommands[target.name] || coordinatorCommands[target.name];
    return terminalHelp(options) ? raw(humanSimpleHelp(target.name, description, optionsList)) : { name: 'collab', version: cliPackage.version, command: target.name, description, options: optionsList };
  }
  return terminalHelp(options) ? raw(humanSimpleHelp(target.name, target.description, target.options)) : { name: 'collab', version: cliPackage.version, command: target.name, description: target.description, options: target.options };
}
function rootHelp(options) {
  return terminalHelp(options) ? raw(humanRootHelp()) : schemaFor();
}
async function update() {
  const windows = process.platform === 'win32';
  // The installer writes only to its documented directory; refuse anything else so success is never reported for an untouched binary.
  const expectedDir = windows ? path.join(process.env.LOCALAPPDATA || '', 'Collab', 'bin') : path.join(os.homedir(), '.local', 'bin');
  const fold = value => windows ? value.toLowerCase() : value;
  const real = target => { try { return fold(fs.realpathSync(target)); } catch { return null; } };
  if (fold(path.basename(process.execPath)) !== (windows ? 'collab.exe' : 'collab') || real(path.dirname(process.execPath)) === null || real(path.dirname(process.execPath)) !== real(expectedDir)) {
    throw new CliError('unsupported_update', `update only replaces the executable installed by the one-command installer at ${expectedDir}. For npm or source installs, reinstall with npm.`, 2);
  }
  const url = `https://collab.weez.boo/install.${windows ? 'ps1' : 'sh'}`;
  let script;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(String(response.status));
    script = await response.text();
  } catch { throw new CliError('installer_unavailable', `Could not download ${url}. Check the network and retry.`, 5); }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-update-'));
  const old = `${process.execPath}.old`;
  try {
    const file = path.join(work, windows ? 'install.ps1' : 'install.sh');
    fs.writeFileSync(file, script, { mode: 0o600 });
    // Windows cannot overwrite a running executable, but it can be renamed; the installer then moves the new one into place.
    if (windows) { fs.rmSync(old, { force: true }); fs.renameSync(process.execPath, old); }
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(windows ? powershell : 'sh', windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file] : [file],
      { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', windowsHide: true, timeout: 300000, maxBuffer: 1024 * 1024 });
    if (result.status !== 0) {
      if (windows && !fs.existsSync(process.execPath)) { try { fs.renameSync(old, process.execPath); } catch { /* Reported below. */ } }
      throw new CliError('update_failed', 'Installer did not complete; the current executable was kept. Rerun collab update or the one-command installer.', 5);
    }
    // The installer succeeds whether or not it changed anything, so ask the executable now in place which version it is.
    let version = null;
    try { version = JSON.parse(spawnSync(process.execPath, ['schema'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).stdout).version ?? null; } catch { /* Not readable: reported as null. */ }
    return { updated: version !== cliPackage.version, previousVersion: cliPackage.version, version, installer: result.stdout.trim() };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
async function main() {
  const { words, options, rest } = parse(process.argv.slice(2));
  const name = Object.hasOwn(commands, words[0]) ? words[0] : words.slice(0, 2).join(' ');
  if (rest && name !== 'seat run') throw new CliError('unexpected_arguments', 'Only collab seat run takes arguments after --.');
  if (options.version) {
    if (!words.length || !knownCommandWords.has(words[0])) return raw(`${cliPackage.version}\n`);
    throw new CliError('unknown_flag', 'Unsupported option: --version');
  }
  if (words[0] === 'schema') return schemaFor();
  if (words[0] === 'help') return helpForTokens(words.slice(1), options);
  if (options.help) return words.length ? helpForTokens(words, options) : rootHelp(options);
  if (!words.length) return rootHelp(options);
  if (words[0] === 'orca') throw new CliError('orca_retired', 'Terminal dispatch was retired. Use worker setup/run with a dedicated owned Claude process.');
  if (['worker', 'coordinator'].includes(words[0]) && options['config-dir']) {
    if (!path.isAbsolute(options['config-dir'])) throw new CliError('invalid_config_dir', 'Use an absolute private --config-dir.');
    process.env.COLLAB_CONFIG_DIR = options['config-dir'];
  }
  const stateStore = store(options.profile);
  for (const key of ['workspace', 'project', 'workspace-id', 'project-id']) {
    if ((name === 'search' || name === 'context get') && ['project', 'project-id'].includes(key) && options[key] !== undefined) options[key] = options[key].trim();
    if (options[key] !== undefined && !/^[a-zA-Z0-9_-]+$/.test(options[key])) throw new CliError('invalid_identifier', 'Workspace and project selectors must be nonempty IDs.');
  }
  if (words[0] === 'update') {
    allowed(options, ['json']);
    if (words.length !== 1) throw new CliError('unexpected_arguments', 'Unexpected positional arguments.');
    return update();
  }
  if (name.startsWith('auth ') || name.startsWith('config ')) {
    const localOptions = name === 'auth login' ? ['url', 'workspace', 'read-only'] : name === 'config set' ? ['workspace', 'project'] : [];
    allowed(options, ['profile', 'json', ...localOptions]);
    if (words.length !== 2) throw new CliError('unexpected_arguments', 'Unexpected positional arguments.');
    const state = stateStore.load();
    if (name === 'config show' || name === 'auth status') return { origin: state.origin || null, workspace: state.workspace || null, project: state.project || null, clientId: state.clientId || null, storedLogin: Boolean(state.accessToken), expired: state.expiresAt ? state.expiresAt <= Date.now() : null, scopes: state.scopes || [], environmentTokenPresent: Boolean(process.env.COLLAB_TOKEN) };
    return stateStore.exclusive(async (current, save) => {
      if (name === 'auth login') return login(options, current, save);
      if (name === 'auth refresh') return refresh(current, save);
      if (name === 'auth logout') { save({}); return { localCredentialsRemoved: true, serverRevocationConfirmed: false, next: 'Ask the deployment administrator to revoke the CLI token if it must stop working elsewhere.' }; }
      if (name === 'config set') {
        if (process.env.COLLAB_TOKEN) throw new CliError('environment_context', 'With COLLAB_TOKEN use COLLAB_WORKSPACE/COLLAB_PROJECT or per-command flags instead of saved context.');
        if (!options.workspace && !options.project) throw new CliError('missing_context', 'Supply --workspace ID and/or --project ID.');
        const selected = session(options, current);
        await request(selected.base, `/api/apps/auth/workspace?workspaceId=${encodeURIComponent(selected.workspace || '')}`, { token: selected.token });
        if (options.project) await request(selected.base, `/api/apps/auth/projects/${encodeURIComponent(options.project)}?workspaceId=${encodeURIComponent(selected.workspace || '')}`, { token: selected.token });
        save({ ...current, workspace: selected.workspace, project: options.project || (options.workspace ? undefined : current.project) });
        return { workspace: selected.workspace, project: options.project || null };
      }
      throw new CliError('unknown_command', 'Unknown local command. Run collab --help.');
    });
  }
  if (Object.hasOwn(coordinatorCommands, name)) {
    if (words.length !== 2) throw new CliError('unexpected_arguments', 'Unexpected positional arguments.');
    const extra = coordinatorExtras(name);
    allowed(options, ['profile', 'workspace', 'project', 'agent', 'json', 'config-dir', ...extra]);
    const state = stateStore.load();
    if (process.env.COLLAB_TOKEN) throw new CliError('environment_context', 'Coordinators use an existing saved login.');
    let selected;
    try { selected = session(options, state); }
    catch (error) {
      if (name === 'coordinator run' && error instanceof CliError && state.origin && state.userId) {
        return runCoordinator(name, options, { base: state.origin, workspace: options.workspace }, state.userId, { startupError: error });
      }
      if (!['coordinator stop', 'coordinator status', 'coordinator uninstall'].includes(name) || error.code !== 'token_expired') throw error;
      selected = { base: state.origin, workspace: options.workspace };
    }
    return runCoordinator(name, options, selected, state.userId);
  }
  if (Object.hasOwn(workerCommands, name)) {
    if (words.length !== 2) throw new CliError('unexpected_arguments', 'Unexpected positional arguments.');
    const extra = workerExtras(name);
    allowed(options, ['profile', 'workspace', 'agent', 'json', 'config-dir', ...extra]);
    let state = {}, selected;
    try {
      state = stateStore.load();
      if (process.env.COLLAB_TOKEN) throw new CliError('environment_context', 'Workers use an existing saved login, not COLLAB_TOKEN.');
      selected = session(options, state);
    }
    catch (error) {
      if (name === 'worker run' && error instanceof CliError) {
        if (!state.origin || !state.userId || !options.workspace || !options.agent) return { state: error.exit === 3 ? 'needs-login' : 'config', stopReason: error.code, configured: false };
        return runWorker(name, options, { base: state.origin, workspace: options.workspace }, state.userId, { startupError: error });
      }
      if (!['worker status', 'worker stop', 'worker doctor', 'worker uninstall'].includes(name) || error.code !== 'token_expired') throw error;
      return runWorker(name, options, { base: state.origin, workspace: options.workspace }, state.userId, { loginError: error.code, api: async () => { throw error; } });
    }
    return runWorker(name, options, selected, state.userId);
  }
  const spec = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!spec) throw new CliError('unknown_command', 'Unknown command. Run collab --help.');
  const args = words.slice(name.split(' ').length);
  const parameters = [...spec.path.matchAll(/:(\w+)/g)].map(m => m[1]);
  const wrongCount = spec.setupPreview ? args.length < 1 || args.length > 50 : args.length !== parameters.length;
  if (wrongCount || args.some(a => !/^[a-zA-Z0-9_-]+$/.test(a))) {
    throw new CliError('invalid_identifier', `Expected ${spec.setupPreview ? '1 to 50' : parameters.length} ID/key argument(s); only letters, digits, underscores and hyphens allowed.`);
  }
  const textFiles = ['content', 'description', 'body', 'note', 'ask'].filter(key => Object.hasOwn(spec.fields, key));
  // --project is declared only by a command that reads a project; elsewhere it used to be dropped without a word.
  allowed(options, commandOptions(name, spec));
  if (spec.method === 'DELETE' && !options.yes && !(spec.deletePreview && options['dry-run'])) throw new CliError('confirmation_required', 'Deletion requires --yes.');
  if (spec.requiredQuery?.includes('projectId') && options.project && options['project-id'] && options.project !== options['project-id']) {
    throw new CliError('conflicting_project', '--project and --project-id must identify the same project.');
  }
  const body = {};
  if (options.input) {
    if (!Object.keys(spec.fields).length) throw new CliError('invalid_input', 'This command does not accept a body.');
    let input; try { input = JSON.parse(await boundedInput(options.input)); } catch { throw new CliError('invalid_input', 'Expected a JSON object, at most 1 MiB.'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CliError('invalid_input', 'Expected a JSON object.');
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(spec.fields, key) || (name === 'seat request' && key === 'project')) throw new CliError('unknown_field', 'Input contains an unsupported field. See collab schema.');
      body[key] = value;
    }
  }
  for (const [key, type] of Object.entries(spec.fields)) if (options[flagName(key)] !== undefined) {
    if (Object.hasOwn(body, key)) throw new CliError('duplicate_field', 'Do not repeat a field in JSON and command flags.');
    body[key] = key === 'shareWith' && name === 'pages publish'
      ? options['share-with'].split(',').map(id => id.trim())
      : converted(options[flagName(key)], type);
  }
  for (const key of textFiles) if (options[`${key}-file`]) {
    if (Object.hasOwn(body, key)) throw new CliError('invalid_input', 'Text file field is duplicated.');
    body[key] = await boundedInput(options[`${key}-file`]);
  }
  if ((name === 'pages publish' || name === 'pages list') && options.issue && (options['project-id'] || options.project)) {
    throw new CliError('invalid_input', 'Choose either --issue or --project-id.');
  }
  if (name === 'pages publish') {
    if (body.visibility !== undefined && !['private', 'people', 'workspace'].includes(body.visibility)) {
      throw new CliError('invalid_value', 'Use --visibility private, people or workspace.');
    }
    if (body.shareWith && body.visibility !== 'people') throw new CliError('invalid_input', '--share-with requires --visibility people.');
    if (body.visibility === 'people' && (!body.shareWith || body.shareWith.includes(''))) {
      throw new CliError('invalid_input', 'Supply one or more IDs with --share-with ID,ID.');
    }
  }
  let attachmentBytes;
  if (spec.localOptions?.file) {
    if (options.file === undefined) throw new CliError('required_field', 'Missing required --file.');
    try { attachmentBytes = await boundedBytes(options.file, 5 * 1024 * 1024, 'An upload is limited to 5 MiB.'); }
    catch (error) { if (error instanceof CliError) throw error; throw new CliError('invalid_input', 'The file given with --file could not be read.'); }
    if (!attachmentBytes.length) throw new CliError('invalid_input', 'The file given with --file is empty.');
    if (name === 'issues attach') {
      if (body.name === undefined && options.file !== '-') body.name = path.basename(options.file);
      if (body.name === undefined || body.name === null || body.name === '') throw new CliError('required_field', 'Missing required --name.');
    }
  }
  if (['handoffs send', 'transfers offer', 'reviews request'].includes(name) && body.requestId !== undefined &&
      (typeof body.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId))) {
    throw new CliError('invalid_value', '--request-id must be a UUID. Generate one with uuidgen and reuse it for retries.');
  }
  for (const [key, value] of Object.entries(body)) {
    const type = spec.fields[key];
    if (value !== null && !(type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string') : type === 'integer' ? Number.isSafeInteger(value) : typeof value === type)) throw new CliError('invalid_input', 'A JSON field has the wrong type.');
  }
  if (attachmentBytes) body.contentBase64 = attachmentBytes.toString('base64');
  if (name === 'run finish' && options['ask-file'] !== undefined) {
    // The CLI checks only for a readable JSON object; the server judges the shape and names what is wrong in it.
    let ask; try { ask = JSON.parse(await boundedInput(options['ask-file'])); } catch (error) { if (error instanceof CliError) throw error; }
    if (!ask || typeof ask !== 'object' || Array.isArray(ask)) throw new CliError('invalid_input', 'The file given with --ask-file could not be read or is not a JSON object.');
    body.ask = ask;
  }
  if (name.startsWith('notes ')) {
    if (body.type && ['ENV_VARS', 'API_KEYS', 'CREDENTIALS'].includes(body.type)) throw new CliError('unsupported_note_type', 'This CLI manages project context, not secret documents.');
    if (body.scope && !['WORKSPACE', 'PROJECT', 'PUBLIC'].includes(body.scope)) throw new CliError('unsupported_note_scope', 'Use WORKSPACE, PROJECT or PUBLIC for shared Notes.');
  }
  const state = stateStore.load(), selected = session(options, state);
  // A run started by hand gets a generation of its own; the reply carries it for renew and finish.
  if (name === 'run start') { body.generation ??= randomUUID(); body.runner ??= 'collab-cli'; }
  if (spec.defaultProject && !Object.hasOwn(body, 'projectId') && selected.project) body.projectId = selected.project;
  if (name === 'notes create' && body.projectId && !body.scope) body.scope = 'PROJECT';
  for (const key of spec.required || []) if (body[key] === undefined || body[key] === null || body[key] === '') throw new CliError('required_field', `Missing required --${flagName(key)}.`);
  if (name.startsWith('reviews ')) {
    const validText = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit && !/[\u0000\uD800-\uDFFF]/u.test(value);
    if (body.agent !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.agent)) throw new CliError('invalid_value', 'Invalid --agent. Use the registered agent name.');
    for (const key of ['handoffId', 'reviewerAgentId']) if (body[key] !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(body[key])) throw new CliError('invalid_value', `Invalid --${flagName(key)}. Use the registered immutable ID.`);
    if (body.repository !== undefined && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(body.repository)) throw new CliError('invalid_value', '--repository must be owner/repo.');
    for (const key of ['revision', 'reviewedRevision']) if (body[key] !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(body[key])) throw new CliError('invalid_value', `--${flagName(key)} must be the full lowercase commit SHA.`);
    if (body.pullRequestNumber !== undefined && (body.pullRequestNumber < 1 || body.pullRequestNumber > 2147483647)) throw new CliError('invalid_value', '--pull-request-number must be a positive integer.');
    if (body.expectedHoldVersion !== undefined && (body.expectedHoldVersion < 0 || body.expectedHoldVersion > 2147483647)) throw new CliError('invalid_value', '--expected-hold-version must be a nonnegative integer from the review.');
    if (body.verdict !== undefined && !['approved', 'changes_requested', 'blocked'].includes(body.verdict)) throw new CliError('invalid_value', '--verdict must be approved, changes_requested or blocked.');
    for (const [key, limit] of [['content', 16000], ['reason', 500]]) if (body[key] !== undefined && !validText(body[key], limit)) throw new CliError('invalid_value', `--${flagName(key)} must be nonempty valid Unicode and at most ${limit} characters.`);
  }
  if (name === 'handoffs send' && !body.toAgents?.length && !body.toLabels?.length) {
    throw new CliError('required_field', 'Supply at least one recipient with --to-agents or --to-labels as a JSON array. --agent is the sender.');
  }
  if (['PATCH', 'PUT'].includes(spec.method) && !Object.keys(body).length) throw new CliError('empty_update', 'Supply at least one field to update.');
  const query = new URLSearchParams();
  if (selected.workspace) query.set('workspaceId', selected.workspace);
  for (const [key, type] of Object.entries(spec.query)) if (options[flagName(key)] !== undefined) query.set(key, String(converted(options[flagName(key)], type)));
  if (spec.query.projectId && !query.has('projectId') && selected.project && !(name === 'pages list' && query.has('issue'))) query.set('projectId', selected.project);
  for (const [key, value] of Object.entries(spec.defaults || {})) if (!query.has(key)) query.set(key, String(value));
  for (const key of spec.requiredQuery || []) if (!query.get(key)?.trim()) throw new CliError('required_field', `Missing required --${flagName(key)}.`);
  for (const [key, constraint] of Object.entries(spec.constraints || {})) if (query.has(key)) {
    const value = constraint.trim ? query.get(key).trim() : query.get(key);
    query.set(key, value);
    if ((constraint.enum && !constraint.enum.includes(value)) ||
      (constraint.minimum !== undefined && Number(value) < constraint.minimum) || (constraint.maximum !== undefined && Number(value) > constraint.maximum) ||
      (constraint.minLength !== undefined && value.trim().length < constraint.minLength) || (constraint.maxLength !== undefined && value.length > constraint.maxLength) ||
      (constraint.format === 'date-time' && !validDateTime(value)) || (constraint.pattern && !new RegExp(constraint.pattern).test(value))) {
      throw new CliError('invalid_value', `Invalid --${flagName(key)}. See collab schema for supported values and bounds.`);
    }
  }
  if (name === 'search' && query.get('type') === 'note' && ['status', 'assigneeId'].some(key => query.has(key))) throw new CliError('invalid_value', '--status and --assignee-id cannot be used with --type note.');
  if (name === 'search' && query.has('after') && query.has('before') && Date.parse(query.get('after')) > Date.parse(query.get('before'))) throw new CliError('invalid_value', '--after must not follow --before.');
  if (name === 'context get') {
    if (!query.has('includePipeline')) query.set('includePipeline', String(query.has('projectId') && query.get('includeKnowledge') !== 'true'));
    if (query.get('includePipeline') === 'true') {
      if (!query.has('projectId')) throw new CliError('required_field', 'Project pipeline context requires --project ID.');
      if (query.get('includeKnowledge') === 'true') throw new CliError('invalid_value', 'Use includeKnowledge with includePipeline=false for the legacy prompt format.');
    } else if (['limit', 'offset', 'since'].some(key => query.has(key))) throw new CliError('invalid_value', 'limit, offset and since require project pipeline context.');
  }
  for (const key of ['limit', 'page', 'offset']) if (query.has(key) && (Number(query.get(key)) < (key === 'offset' ? 0 : 1) || (key === 'limit' && Number(query.get(key)) > 100))) throw new CliError('invalid_pagination', 'Use limit 1..100, page >=1 and offset >=0.');
  let endpoint = spec.path; parameters.forEach((key, i) => { endpoint = endpoint.replace(`:${key}`, encodeURIComponent(args[i])); });
  const timeout = options.timeout === undefined ? 30000 : converted(options.timeout, 'integer') * 1000;
  if (timeout < 1000 || timeout > 120000) throw new CliError('invalid_timeout', 'Timeout must be 1..120 seconds.');
  const waits = spec.wait && (spec.wait !== 'optional' || options['wait-seconds'] !== undefined);
  const waitSeconds = waits ? converted(options['wait-seconds'] ?? '30', 'integer') : 0;
  const waitMax = spec.waitMax ?? 60;
  if (waits && (waitSeconds < 1 || waitSeconds > waitMax)) throw new CliError('invalid_timeout', `Wait must be 1..${waitMax} seconds.`);
  if (name === 'live' && waits && !query.has('commit')) throw new CliError('required_field', 'Waiting needs --commit: the commit to wait for.');
  if (name === 'reviews wait' && !/^[a-zA-Z0-9_-]{1,128}$/.test(options['reviewer-id'] || '')) {
    throw new CliError('invalid_value', '--reviewer-id must be the immutable registration ID from agents list.');
  }
  if (spec.action) body.action = spec.action;
  if (spec.event) body.event = spec.event;
  if (spec.setupPreview) {
    if (args.length > 1) body.projects = args.slice(1);
    for (const project of body.projects ?? []) query.append('project', project);
    if ('roles' in body && !body.roles?.length) throw new CliError('invalid_input', 'Choose at least one role.');
    for (const role of body.roles ?? []) query.append('role', role);
    if (body.carryOver !== undefined) query.set('carryOver', JSON.stringify(body.carryOver));
  }
  const payload = Object.keys(spec.fields).length || attachmentBytes ? body : undefined;
  const apiPath = () => `/api/apps/auth/${endpoint}${query.size ? `?${query}` : ''}`;
  if (spec.watch) {
    if (!options.callback || !path.isAbsolute(options.callback)) throw new CliError('invalid_callback', 'Supply --callback with an absolute executable path. Use --callback-args for a JSON array of fixed arguments.');
    if (!options.workspace) throw new CliError('required_field', 'Watcher requires explicit --workspace ID.');
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(options.agent)) throw new CliError('invalid_value', 'Invalid agent name.');
    const callbackArgs = converted(options['callback-args'] ?? '[]', 'array');
    if (callbackArgs.length > 32 || callbackArgs.some(arg => arg.length > 4096 || arg.includes('\0'))) throw new CliError('invalid_callback', 'Callback arguments exceed supported bounds.');
    const duration = converted(options['watch-seconds'] ?? '300', 'integer');
    const interval = converted(options['poll-seconds'] ?? '5', 'integer');
    const callbackTimeout = converted(options['callback-timeout'] ?? '30', 'integer');
    if (duration < 1 || duration > 3600 || interval < 1 || interval > 60 || callbackTimeout < 1 || callbackTimeout > 120) throw new CliError('invalid_timeout', 'Watch 1..3600 seconds, poll 1..60 seconds, callback timeout 1..120 seconds.');
    const host = options.host, sessionId = options['session-id'];
    const healthReporting = host !== undefined || sessionId !== undefined;
    if (healthReporting && (typeof host !== 'string' || typeof sessionId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(host) || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(sessionId))) {
      throw new CliError('invalid_value', 'Supply the registered --host and --session-id together, using identifiers without spaces.');
    }
    if (options['dry-run']) return { dryRun: true, callback: options.callback, callbackArgs, agent: options.agent, workspaceId: selected.workspace, duration, interval, callbackTimeout,
      ...(healthReporting && { healthReporting, host, sessionId }) };
    const watcherId = randomUUID();
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      return await watchInbox({ callback: options.callback, callbackArgs, agent: options.agent, workspaceId: selected.workspace,
        origin: selected.base, durationMs: duration * 1000, intervalMs: interval * 1000, callbackTimeoutMs: callbackTimeout * 1000,
        report: healthReporting ? (event, signal, errorCode) => request(selected.base, `/api/apps/auth/agents/heartbeat?${new URLSearchParams({ workspaceId: selected.workspace })}`, {
          token: selected.token, method: 'POST', timeout: 5000, signal,
          body: { agent: options.agent, host, sessionId, watcherId, event, ...(errorCode && { errorCode }) },
        }) : undefined,
        signal: controller.signal, read: (state, signal) => {
          const q = new URLSearchParams(query); q.set('state', state); q.set('limit', '50');
          return request(selected.base, `/api/apps/auth/agents/inbox?${q}`, { token: selected.token, timeout, signal });
        } });
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  }
  if (spec.deletePreview) {
    let preview;
    if (name === 'notes delete') {
      // Notes have no trash, so name the one that is about to go. Its content stays out of the preview.
      const note = await request(selected.base, apiPath(), { token: selected.token, timeout });
      if (note?.id !== args[0] || typeof note.title !== 'string') throw new CliError('invalid_preview', 'Deletion preview did not match the requested Note. No deletion was sent.', 5);
      preview = { id: note.id, title: note.title, type: note.type, scope: note.scope, projectName: note.projectName ?? null, updatedAt: note.updatedAt };
    } else if (name === 'agents retire') {
      // Name what goes back to open and what stays unowned before anything is removed.
      const found = await request(selected.base, `/api/apps/auth/agents/delete-preview?${query}`, { token: selected.token, timeout });
      const rows = list => Array.isArray(list) && list.every(row => typeof row?.id === 'string' && row.id.length > 0 && typeof row.issueKey === 'string' && row.issueKey.length > 0);
      if (found?.agent !== options.agent || typeof found.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(found.id) || !rows(found.released) ||
          !Number.isSafeInteger(found.releasedHidden) || found.releasedHidden < 0 || !Number.isSafeInteger(found.unowned?.count) || found.unowned.count < 0 ||
          !rows(found.unowned.handoffs) || found.unowned.handoffs.length > 20 || found.unowned.handoffs.length > found.unowned.count) {
        throw new CliError('invalid_preview', 'Retire preview did not match the requested agent. Nothing was changed.', 5);
      }
      const keys = list => list.map(({ id, issueKey }) => ({ id, issueKey }));
      preview = { agent: found.agent, released: keys(found.released), releasedHidden: found.releasedHidden, unowned: { count: found.unowned.count, handoffs: keys(found.unowned.handoffs) } };
      // Retire the registration that was previewed, not whatever holds the name a moment later.
      query.set('id', found.id);
    } else {
      const previewPath = `/api/apps/auth/${endpoint}/delete-preview?${query}`;
      preview = checkedDeletePreview(await request(selected.base, previewPath, { token: selected.token, timeout }), args[0], query.get('projectId'));
      // Bind the mutation to the resolved immutable ID rather than looking up the key again.
      endpoint = `issues/${encodeURIComponent(preview.id)}`;
    }
    if (options['dry-run']) return { dryRun: true, method: spec.method, url: selected.base + apiPath(), preview };
    await new Promise((resolve, reject) => process.stderr.write(JSON.stringify({ deletePreview: preview }) + '\n', error => error ? reject(error) : resolve()));
  }
  if (spec.setupPreview) {
    // The preview is the server's own, read before anything is sent: without --yes it is the whole command.
    const preview = await request(selected.base, apiPath(), { token: selected.token, timeout });
    if (options['dry-run'] || !options.yes) return { dryRun: Boolean(options['dry-run']), applied: false, preview };
    for (const key of ['project', 'role', 'carryOver']) query.delete(key);
    await new Promise((resolve, reject) => process.stderr.write(JSON.stringify({ setupPreview: preview }) + '\n', error => error ? reject(error) : resolve()));
  }
  // A preview says how much would be sent, never the file itself: a screenshot does not belong in a transcript.
  if (options['dry-run'] && attachmentBytes) return { dryRun: true, method: spec.method, url: selected.base + apiPath(), body: { ...payload, contentBase64: `(${attachmentBytes.length} bytes, not shown)` }, ...(options.comment !== undefined && { thenComment: String(options.comment).trim() }) };
  if (options['dry-run']) return { dryRun: true, method: spec.method, url: selected.base + apiPath(), body: payload };
  if (spec.seatRun) {
    if (!rest?.length) throw new CliError('required_field', 'Name the program to start after --, for example: collab seat run -- claude -p PROMPT');
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      return await seatRun({ program: rest[0], args: rest.slice(1), once: Boolean(options.once), signal: controller.signal,
        runner: `collab seat run: ${path.basename(rest[0])}`.slice(0, 64),
        api: (method, route, data) => request(selected.base, `/api/apps/auth/${route}${query.size ? `?${query}` : ''}`, { token: selected.token, method, body: data, timeout }) });
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  }
  const send = async (requestTimeout = timeout) => {
    const result = await request(selected.base, apiPath(), { token: selected.token, method: spec.method, body: payload, timeout: requestTimeout });
    if (name === 'issues attach' && options.comment !== undefined) {
      // One step: the comment carries the text and the line that shows the file. The file is stored by now, so a
      // comment that fails says so and gives the line, and nothing has to be uploaded twice.
      const content = [String(options.comment).trim(), result?.markdown].filter(Boolean).join('\n\n');
      try {
        const comment = await request(selected.base, `/api/apps/auth/issues/${args[0]}/comments${query.size ? `?${query}` : ''}`,
          { token: selected.token, method: 'POST', body: { content }, timeout: requestTimeout });
        return { ...result, comment: { id: comment?.id } };
      } catch (error) {
        throw new CliError('comment_failed', `The file is attached, but the comment outcome is unknown (${error?.code || 'request failed'}). Check the issue before adding the comment with comments add. Do not attach the file again. Markdown: ${result?.markdown}`, 2, { file: result?.file, markdown: result?.markdown });
      }
    }
    if (name === 'notes get' && ['ENV_VARS', 'API_KEYS', 'CREDENTIALS'].includes(result?.type)) throw new CliError('unsupported_note_type', 'Secret document output is not available through this CLI.', 4);
    if (name === 'seat request' && result?.warning === 'seat_idle') process.stderr.write(JSON.stringify({ warning: 'seat_idle', message: 'The request was filed, but the seat it went to has not read its inbox for 10 minutes and may not be running. Tell a person.' }) + '\n');
    return result;
  };
  if (name === 'reviews wait') {
    const deadline = Date.now() + waitSeconds * 1000;
    const remainingBudget = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new CliError('review_scan_incomplete', 'The review scan did not finish in time. Use reviews list and follow every nextCursor.', 5);
      return Math.min(timeout, remaining);
    };
    const verifyIdentity = async () => {
      const q = new URLSearchParams(query); q.delete('cursor');
      const result = await request(selected.base, `/api/apps/auth/agents/worker?${q}`, { token: selected.token, timeout: remainingBudget() });
      remainingBudget();
      if (result?.agent?.id !== options['reviewer-id'] || result?.agent?.name !== query.get('agent')) throw new CliError('reviewer_identity_mismatch', 'The reviewer ID does not match this owned agent registration. Check agents list.', 5);
    };
    for (;;) {
      await verifyIdentity();
      let cursor = query.get('cursor') || undefined;
      const seen = new Set();
      for (let page = 0; page < 100; page++) {
        const q = new URLSearchParams(query); q.set('limit', '50'); q.set('view', 'incoming-v1');
        if (cursor) q.set('cursor', cursor);
        const result = await request(selected.base, `/api/apps/auth/agents/reviews?${q}`, { token: selected.token, timeout: remainingBudget() });
        remainingBudget();
        if (result?.view !== 'incoming-v1') throw new CliError('review_filter_unsupported', 'This server does not support safe incoming review discovery. Update the server before using reviews wait.', 5);
        if (!Array.isArray(result?.items) || result.items.length > 50 || !(result.nextCursor === null || (typeof result.nextCursor === 'string' && /^[A-Za-z0-9_-]{1,4096}$/.test(result.nextCursor))) || result.items.some(item => !item || !/^[A-Za-z0-9_-]{1,128}$/.test(item.id || '') || item.reviewerAgentId !== options['reviewer-id'] || !['pending', 'claimed'].includes(item.status))) {
          throw new CliError('invalid_response', 'Unexpected review page; review discovery stopped.', 5);
        }
        const items = result.items.map(item => ({ id: item.id, status: item.status }));
        if (result.nextCursor && result.nextCursor === cursor) throw new CliError('invalid_response', 'Repeated review cursor; review discovery stopped.', 5);
        if (items.length) { await verifyIdentity(); return { items, nextCursor: result.nextCursor, timedOut: false }; }
        if (!result.nextCursor) break;
        if (seen.has(result.nextCursor)) throw new CliError('invalid_response', 'Repeated review cursor; review discovery stopped.', 5);
        seen.add(result.nextCursor); cursor = result.nextCursor;
        if (page === 99) throw new CliError('review_scan_incomplete', 'The review scan exceeded 100 pages. Use reviews list and follow every nextCursor.', 5);
      }
      await verifyIdentity();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { items: [], nextCursor: null, timedOut: true };
      await delay(Math.min(1000, remaining));
      if (Date.now() >= deadline) return { items: [], nextCursor: null, timedOut: true };
    }
  }
  if (waits) {
    const deadline = Date.now() + waitSeconds * 1000;
    // Refuses an answer that is not what the wait expects, so every pass below ends in a return, a throw, `last` or `lastError`.
    const ready = result => {
      const found = spec.ready ? spec.ready(result) : Array.isArray(result?.items) ? result.items.length : undefined;
      if (found === undefined) throw new CliError('invalid_response', spec.ready ? `Expected the answer that ${name} waits for.` : 'Expected inbox items.', 5);
      return found;
    };
    let baseline = name === 'comments wait' && !query.has('since');
    let last, lastError;
    for (;;) {
      const window = deadline - Date.now();
      // A request gets a second of its own, so under that there is no room for one: the wait ends on its last answer, or its last error.
      if ((last || lastError) && window < 1000) {
        await delay(Math.max(0, window));
        if (!last) throw lastError;
        return { ...last, timedOut: true };
      }
      let result;
      try { result = await send(Math.min(timeout, Math.max(1000, window))); } catch (error) {
        // A long wait outlives a deploy: while the server restarts it asks again, until its own time is up.
        if (!spec.waitMax || !serverAway(error)) throw error;
        lastError = error;
        await delay(Math.max(0, Math.min(spec.pollMs ?? 1000, deadline - Date.now())));
        continue;
      }
      const found = ready(result);
      if (baseline) {
        query.set('since', result.comments.at(-1)?.createdAt ?? new Date(0).toISOString());
        baseline = false;
        // What was there before the wait is not what it waited for.
        last = { ...result, comments: [] };
        continue;
      }
      if (found) return result;
      last = result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...result, timedOut: true };
      await delay(Math.min(spec.pollMs ?? 1000, remaining));
      if (Date.now() >= deadline) return { ...result, timedOut: true };
    }
  }
  if (!options.all) return send();
  const [key, mode] = spec.pagination; const collected = []; const seen = new Set();
  for (let i = 0; i < 100; i++) {
    const result = await send(), rows = result[key];
    if (!Array.isArray(rows)) throw new CliError('invalid_response', 'Unexpected pagination shape.', 5);
    for (const row of rows) if (!row.id || !seen.has(row.id)) { collected.push(row); if (row.id) seen.add(row.id); }
    if (collected.length > 10000) throw new CliError('pagination_limit', 'Result exceeds 10,000 items. Narrow the filters.', 5);
    if (mode === 'page' && (!Number.isSafeInteger(result.pagination?.page) || !Number.isSafeInteger(result.pagination?.pages))) throw new CliError('invalid_response', 'Missing pagination metadata.', 5);
    const more = mode === 'page' ? result.pagination.page < result.pagination.pages : result.hasMore ?? result.pagination?.hasMore;
    if (typeof more !== 'boolean') throw new CliError('invalid_response', 'Missing pagination metadata.', 5);
    if (!more) return { [key]: collected, count: collected.length, complete: true, snapshot: false };
    if (!rows.length) throw new CliError('invalid_response', 'Pagination did not advance.', 5);
    query.set(mode, String(mode === 'page' ? Number(query.get('page') || 1) + 1 : Number(query.get('offset') || 0) + rows.length));
  }
  throw new CliError('pagination_limit', 'Page limit reached. Narrow the filters; no partial success was emitted.', 5);
}

async function run() {
  try {
    const result = await main();
    process.stdout.write(result && typeof result === 'object' && typeof result[RAW_OUTPUT] === 'string' ? result[RAW_OUTPUT] : JSON.stringify(result) + '\n');
  }
  catch (error) {
    const safe = error instanceof CliError ? error : new CliError('local_error', 'Command could not complete. Local or remote error details were omitted.', 1);
    process.stderr.write(JSON.stringify({ error: safe.code, message: safe.message, ...safe.details }) + '\n');
    process.exitCode = safe.exit;
  }
}
void run();
