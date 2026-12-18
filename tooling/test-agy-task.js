#!/usr/bin/env node
/**
 * Subprocess suite for plugins/autodev-core/scripts/agy-task.js.
 *
 * agy is replaced by a stub (AUTODEV_AGY_BIN) that answers `usage --json`
 * from a scenario file and, on a run, records what it was given (argv, the
 * settings file, which environment variables reached it) and replays a
 * stream-json transcript. Nothing here talks to the real agy or spends quota.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'agy-task.js');
const lib = require(SCRIPT);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failed++;
    process.stdout.write(`FAIL ${name}${detail ? `\n  ${String(detail).slice(0, 600)}` : ''}\n`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-task-test-'));
const stub = path.join(root, 'agy-stub.js');
const scenario = path.join(root, 'scenario.json');
const record = path.join(root, 'record.json');
const runLog = path.join(root, 'runs.jsonl');

fs.writeFileSync(stub, String.raw`
const fs = require('fs');
const sc = JSON.parse(fs.readFileSync(process.env.STUB_SCENARIO, 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] === 'usage') {
    if (sc.usageFail) { process.stderr.write('boom\n'); process.exitCode = 1; return; }
    const g = (name, w, f) => ({ name, buckets: [{ id: name + '-weekly', window: 'weekly', remaining_fraction: w, reset_time: '2030-01-01T00:00:00Z' }, { id: name + '-5h', window: '5h', remaining_fraction: f }] });
    process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [g('Gemini Models', sc.weekly, sc.fiveHour), g('Claude and GPT models', sc.cgWeekly == null ? 0.9 : sc.cgWeekly, 1)] } } }) + '\n');
    return;
}
let input = '';
process.stdin.on('data', (b) => { input += b; });
process.stdin.on('end', () => {
    const si = argv.indexOf('--settings');
    const prompt = JSON.parse(input.trim()).message.content;
    fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify({
        argv, cwd: process.cwd(), prompt,
        settings: si >= 0 ? JSON.parse(fs.readFileSync(argv[si + 1], 'utf8')) : null,
        env: Object.fromEntries(['PLANTED_API_KEY', 'GITHUB_TOKEN', 'DOPPLER_TOKEN', 'VERCEL_TOKEN', 'SUPABASE_ACCESS_TOKEN', 'DOPPLER_CONFIG_DIR', 'GH_CONFIG_DIR', 'GIT_CONFIG_KEY_0', 'GIT_DIR'].map((k) => [k, process.env[k] == null ? null : process.env[k]])),
    }));
    const m = /write your result to (\S+) in Markdown/.exec(prompt);
    if (sc.writeResult && m) fs.writeFileSync(m[1], '# done\n');
    if (sc.edit) fs.writeFileSync(sc.edit, 'edited by the stub\n');
    if (sc.plantConfig) fs.appendFileSync(process.cwd() + '/.git/config', sc.plantConfig);
    if (sc.plantAttr) fs.writeFileSync(process.cwd() + '/.gitattributes', sc.plantAttr);
    for (const [rel, text] of sc.appendFiles || []) {
        const f = process.cwd() + '/' + rel;
        fs.mkdirSync(f.slice(0, f.lastIndexOf('/')), { recursive: true });
        fs.appendFileSync(f, text);
    }
    for (const [from, to] of sc.plantBins || []) { try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); } }
    for (const a of sc.gitCmds || []) require('child_process').spawnSync('git', a, { cwd: process.cwd(), stdio: 'ignore' });
    const cm = /write a commit message to (\S+) \(/.exec(prompt);
    if (sc.commitMsg && cm) fs.writeFileSync(cm[1], sc.commitMsg);
    for (const [name, kind, target] of sc.outLinks || []) {
        const p = m[1].slice(0, m[1].lastIndexOf('/')) + '/' + name;
        fs.rmSync(p, { force: true });
        if (kind === 'hard') fs.linkSync(target, p); else fs.symlinkSync(target, p, 'junction');
    }
    const ev = (o) => process.stdout.write(JSON.stringify(o) + '\n');
    ev({ event: 'init', session_id: 's1' });
    ev({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 1, step_type: 'tool', tool_name: 'run_command', state: 'DONE', tool_info: { input: { command: 'npm test' } } } });
    if (sc.refuse) ev({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 2, step_type: 'tool', tool_name: 'run_command', state: 'ERROR', tool_info: { input: { command: 'git push origin main' }, error: { message: 'permission check failed: denied by rule' } } } });
    ev({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 3, step_type: 'agent_response', state: 'DONE' } });
    ev({ event: 'result', result: { status: sc.status || 'SUCCESS', response: sc.response || 'all done' } });
});
`);

function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
}
function repo(name, branch) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', '--worktree', 'user.email', 'test@example.invalid'].filter((a) => a !== '--worktree'));
    git(dir, ['config', 'user.name', 'test']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['commit', '-q', '-m', 'init']);
    if (branch) git(dir, ['checkout', '-q', '-b', branch]);
    return dir;
}
const good = repo('good', 'claude/agy-test');
const wrong = repo('wrong', 'feature/x');
const brief = path.join(root, 'brief.md');
fs.writeFileSync(brief, 'Change a.txt to say b.\n');
const rules = path.join(root, 'rules.md');
fs.writeFileSync(rules, 'RULE-MARKER: stay out of src/components/site\n');

function setScenario(o) { fs.writeFileSync(scenario, JSON.stringify(Object.assign({ weekly: 0.5, fiveHour: 0.9, writeResult: true, refuse: true }, o))); }
function run(args, extraEnv = {}) {
    try { fs.rmSync(record, { force: true }); } catch { /* none */ }
    const env = Object.assign({}, process.env, {
        AUTODEV_AGY_BIN: stub, STUB_SCENARIO: scenario, STUB_RECORD: record, AGY_TASK_LOG: runLog,
        PLANTED_API_KEY: 'planted-secret-value', GITHUB_TOKEN: 'planted-gh', DOPPLER_TOKEN: 'planted-dp',
    }, extraEnv);
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), rec: fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : null };
}
const outDir = (n) => path.join(root, `out-${n}`);
// Windows env names are case-insensitive: override the key the parent actually holds.
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const NODEFAULT_KEY = Object.keys(process.env).find((k) => k.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') || 'NoDefaultCurrentDirectoryInExePath';

// The write denies cover ~/.claude and ~/.gemini, so a run that reports there could never save its result.
{
    const fakeHome = path.join(root, 'home');
    const homeEnv = { USERPROFILE: fakeHome, HOME: fakeHome };
    setScenario({});
    for (const name of ['.claude', '.gemini']) {
        const inside = run(['run', '--brief', brief, '--cwd', good, '--out', path.join(fakeHome, name, 'reports', 'x')], homeEnv);
        check(`an --out inside ~/${name} is refused with 4 before agy starts`, inside.code === 4 && /REFUSED path: --out/.test(inside.out) && inside.rec === null, inside.out);
    }
    const beside = run(['run', '--brief', brief, '--cwd', good, '--out', path.join(fakeHome, '.claude-reports', 'x'), '--dry-run'], homeEnv);
    check('an --out beside ~/.claude is accepted', beside.code === 0, beside.out);
    fs.mkdirSync(path.join(root, '.claude'));
    const inClaude = repo(path.join('.claude', 'clone'), 'claude/agy-in-claude');
    const cwdIn = run(['run', '--brief', brief, '--cwd', inClaude, '--out', outDir('cwdin')], { USERPROFILE: root, HOME: root });
    check('a --cwd inside ~/.claude is refused with 4', cwdIn.code === 4 && /REFUSED path: --cwd/.test(cwdIn.out) && cwdIn.rec === null, cwdIn.out);
}

// --help and bad input.
let r = run(['--help']);
check('--help exits 0 and prints usage', r.code === 0 && /usage: node agy-task\.js run/.test(r.out), r.out);
r = run(['run', '--cwd', good, '--out', outDir('x')]);
check('run without --brief is indeterminate (2)', r.code === 2 && /needs --brief/.test(r.out), r.out);
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('x'), '--model', 'bad model; rm']);
check('a model id with shell characters is rejected', r.code === 2, r.out);

// Worktree and branch.
setScenario({});
r = run(['run', '--brief', brief, '--cwd', wrong, '--out', outDir('wrong')]);
check('a branch outside claude/agy-* is refused with 4', r.code === 4 && /not a claude\/agy-\* branch/.test(r.out), r.out);
check('agy never started for the wrong branch', r.rec === null);
// A git worktree keeps its git directory in the main clone, which agy's command sandbox cannot read.
const linked = path.join(root, 'linked');
git(wrong, ['worktree', 'add', '-q', '-b', 'claude/agy-linked', linked]);
r = run(['run', '--brief', brief, '--cwd', linked, '--out', outDir('linked')]);
check('a git worktree on a claude/agy-* branch is refused with 4 (git dir outside --cwd)', r.code === 4 && /outside --cwd/.test(r.out) && r.rec === null, r.out);

// Routes pick the model; --model overrides; code draws on the Claude and GPT group.
const pa = (...a) => lib.parseArgs(['run', ...a]);
check('no --route means review on gemini-4-neon-medium', pa().model === 'gemini-4-neon-medium');
check('--route code is claude-opus-5-5-medium in the claude-gpt group', pa('--route', 'code').model === 'claude-opus-5-5-medium' && lib.groupFor(pa('--route', 'code').model) === 'claude-gpt');
check('--route mechanical is gemini-4-hydrogen-medium', pa('--route', 'mechanical').model === 'gemini-4-hydrogen-medium');
check('--model overrides --route', pa('--route', 'code', '--model', 'claude-sonnet-5-5-low').model === 'claude-sonnet-5-5-low');
let threw = false; try { pa('--route', 'fast'); } catch { threw = true; }
check('an unknown --route is rejected', threw);
setScenario({ weekly: 0.5 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('route'), '--route', 'code', '--dry-run']);
check('a --route code dry run reads the claude-gpt quota group', r.code === 0 && /quota claude-gpt weekly/.test(r.out), r.out);

// Quota.
setScenario({ weekly: 0.12 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('low')]);
check('weekly quota under the 15% reserve is refused with 3', r.code === 3 && /REFUSED quota: weekly gemini quota is 12%/.test(r.out), r.out);
check('agy never started on a refused quota', r.rec === null);
setScenario({ weekly: 0.15 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('edge')]);
check('weekly quota exactly at the reserve is refused', r.code === 3, r.out);
setScenario({ weekly: 0.5, fiveHour: 0.02 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('5h')]);
check('a 5-hour window under 5% is refused', r.code === 3 && /5-hour/.test(r.out), r.out);
setScenario({ weekly: 0.10 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('pool'), '--model', 'claude-sonnet-5-5-low']);
check('a Claude model reads the Claude/GPT pool, not the Gemini one', r.code === 0 && r.rec !== null, r.out);
setScenario({ usageFail: true });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('nousage')]);
check('an unreadable quota is indeterminate (2), never a pass', r.code === 2 && /INDETERMINATE quota/.test(r.out) && r.rec === null, r.out);
setScenario({ weekly: 0.5 });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('res'), '--reserve', '60']);
check('--reserve raises the floor', r.code === 3, r.out);

// A successful run.
setScenario({});
const logBefore = fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8').split('\n').filter(Boolean).length : 0;
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('ok'), '--rules', rules]);
check('a SUCCESS run exits 0', r.code === 0 && /^DONE agy SUCCESS/m.test(r.out), r.out);
check('the result file is written', fs.existsSync(path.join(outDir('ok'), 'result.md')));
const receipt = JSON.parse(fs.readFileSync(path.join(outDir('ok'), 'receipt.json'), 'utf8'));
check('the receipt counts 2 tool calls and 1 refusal', receipt.toolCalls === 2 && receipt.refused.length === 1 && /git push/.test(receipt.refused[0].detail), JSON.stringify(receipt.refused));
check('the receipt records quota before and after', receipt.quotaBefore.weekly === 50 && receipt.quotaAfter.weekly === 50 && receipt.weeklyUsed === 0, JSON.stringify(receipt.quotaBefore));
const logAfter = fs.readFileSync(runLog, 'utf8').split('\n').filter(Boolean);
check('one line is appended to the run log', logAfter.length === logBefore + 1 && JSON.parse(logAfter.pop()).exit === 0);
check('agy ran in the worktree', r.rec && path.resolve(r.rec.cwd).toLowerCase() === path.resolve(good).toLowerCase(), r.rec && r.rec.cwd);
check('the brief and the rules reach the prompt', r.rec && /Change a\.txt to say b/.test(r.rec.prompt) && /RULE-MARKER/.test(r.rec.prompt));
check('the model, stream-json and settings flags are passed', r.rec && r.rec.argv.includes('--settings') && r.rec.argv.includes('stream-json') && r.rec.argv[r.rec.argv.indexOf('--model') + 1] === 'gemini-4-neon-medium', r.rec && r.rec.argv.join(' '));

// The sealed environment.
const okRec = r.rec;
const env = okRec ? okRec.env : {};
check('a planted *_API_KEY never reaches agy', env.PLANTED_API_KEY === null, env.PLANTED_API_KEY);
check('GITHUB_TOKEN is the placeholder, DOPPLER_TOKEN is gone', env.GITHUB_TOKEN === lib.SEAL_VALUE && env.DOPPLER_TOKEN === null, JSON.stringify(env));
check('Vercel and Supabase tokens are placeholders', env.VERCEL_TOKEN === lib.SEAL_VALUE && env.SUPABASE_ACCESS_TOKEN === lib.SEAL_VALUE);
check('Doppler and gh point at the seal folders of the private run folder, not --out', [env.DOPPLER_CONFIG_DIR, env.GH_CONFIG_DIR].every((d) => d && /agy-task-run-/.test(d) && !d.startsWith(outDir('ok'))), JSON.stringify(env));
check('git credential helpers are switched off', env.GIT_CONFIG_KEY_0 === 'credential.helper');
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('gitdir')], { GIT_DIR: path.join(wrong, '.git') });
check('an inherited GIT_DIR is dropped', r.rec && r.rec.env.GIT_DIR === null, r.out);

// The permission policy that reached agy.
const settings = okRec ? okRec.settings : null;
check('the policy denies execute_url and download_url', settings && settings.permissions.deny.includes('execute_url(*)') && settings.permissions.deny.includes('download_url(*)'));
check('the policy uses request-review and no command allow rule (a rule-approved command hangs on Windows)', settings && settings.toolPermission === 'request-review' && !settings.permissions.allow.some((a) => a.startsWith('command(')));
check('the policy keeps writes to the worktree and --out only', settings && settings.permissions.allow.filter((a) => a.startsWith('write_file(')).length === 2);

// Reads are deny by default: no wildcard read or URL allow, and every credential path and .env* file denied by path.
{
    const fakeHome = path.join(root, 'policy-home');
    const f = (...p) => path.join(fakeHome, ...p).replace(/\\/g, '/');
    const fp = (...p) => path.join(...p).replace(/\\/g, '/');
    const upstream = repo('env-upstream', null);
    fs.writeFileSync(path.join(upstream, '.env.production'), 'PLANTED=1\n');
    const clone = path.join(root, 'env-clone');
    git(root, ['clone', '-q', '--local', upstream, clone]);
    git(clone, ['checkout', '-q', '-b', 'claude/agy-env']);
    fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '.env*\nnode_modules/\n');
    fs.writeFileSync(path.join(clone, '.env.local'), 'PLANTED=1\n');
    fs.mkdirSync(path.join(clone, 'pkg', 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'pkg', '.env'), 'PLANTED=1\n');
    fs.writeFileSync(path.join(clone, 'pkg', 'node_modules', 'x', '.env'), 'PLANTED=1\n');
    setScenario({});
    const pr = run(['run', '--brief', brief, '--cwd', clone, '--out', outDir('policy')], { USERPROFILE: fakeHome, HOME: fakeHome, AGY_GEMINI_HOME: '' });
    const ps = pr.rec ? pr.rec.settings.permissions : { allow: [], deny: [] };
    check('the policy allows no read_file(*) and no read_url(*)', pr.code === 0 && !ps.allow.includes('read_file(*)') && !ps.allow.includes('read_url(*)'), pr.out + JSON.stringify(ps.allow));
    check('the policy denies read_url(*)', ps.deny.includes('read_url(*)'), JSON.stringify(ps.deny.slice(-40)));
    check('the policy allows reading the ported skills', ps.allow.includes('read_file(' + f('.gemini', 'config', 'skills') + ')'), JSON.stringify(ps.allow));
    // Hand-written, not read from the script's own list, so shrinking that list turns these red.
    const wantDenied = [
        f('.claude', '.credentials.json'), f('.claude.json'), f('.config'), f('.aws'), f('.npmrc'), f('.git-credentials'),
        f('.doppler'), f('.ssh'), f('.gemini', 'oauth_creds.json'),
    ];
    for (const p of wantDenied) check('the policy denies read_file on ~' + p.slice(fakeHome.length), ps.deny.includes('read_file(' + p + ')'), JSON.stringify(ps.deny.filter((d) => d.startsWith('read_file('))));
    // Git's global config steers the caller's git like the repo's does, so agy may not write it.
    for (const p of [f('.gitconfig'), f('.config', 'git')]) check('the policy denies write_file on ~' + p.slice(fakeHome.length), ps.deny.includes('write_file(' + p + ')'), JSON.stringify(ps.deny.filter((d) => d.startsWith('write_file('))));
    const xdg = path.join(root, 'xdg-config');
    const gcg = path.join(root, 'global-gitconfig');
    const pxs = lib.policySettings({ cwd: clone, out: outDir('policy-xdg'), env: { USERPROFILE: fakeHome, HOME: fakeHome, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: gcg } }).permissions.deny;
    check('the policy denies write_file on $XDG_CONFIG_HOME/git and $GIT_CONFIG_GLOBAL when set', pxs.includes('write_file(' + fp(xdg, 'git') + ')') && pxs.includes('write_file(' + fp(gcg) + ')'), JSON.stringify(pxs.filter((d) => d.startsWith('write_file('))));
    check('the policy denies each .env* file in the worktree by path', ps.deny.includes('read_file(' + fp(clone, '.env.local') + ')') && ps.deny.includes('read_file(' + fp(clone, 'pkg', '.env') + ')'), JSON.stringify(ps.deny.filter((d) => /\.env/.test(d))));
    check('the policy denies the .env* files of the local repo the clone came from', ps.deny.includes('read_file(' + fp(upstream, '.env.production') + ')'), JSON.stringify(ps.deny.filter((d) => /\.env/.test(d))));
    check('the .env walk skips node_modules', !ps.deny.some((d) => d.includes('node_modules')));
    check('the policy denies agy writes to the .git of the local repo the clone came from', ps.deny.includes('write_file(' + fp(upstream, '.git') + ')'), JSON.stringify(ps.deny.filter((d) => d.startsWith('write_file('))));
}

// The deny regexes, as agy applies them: ^(?:pattern)$ over the full line.
const denies = lib.DENY_COMMANDS.map(([name, re]) => [name, new RegExp(`^(?:${re.replace(/^\(\?i\)/, '')})$`, 'i')]);
const denied = (line) => denies.find(([, re]) => re.test(line));
for (const line of [
    'git push origin main', 'git push', 'git -C ../x push origin HEAD:main', 'git push --force-with-lease origin claude/agy-x',
    'npm test && git push origin main', 'cmd /c "git push origin main"', 'pwsh -Command git push', 'git.exe push origin main',
    'git merge main', 'git rebase origin/main', 'git reset --hard HEAD~1', 'git commit --no-verify -F m.txt', 'git commit --amend -F m.txt',
    'git add -A', 'git add .', 'git checkout main', 'git worktree add ../y', 'git config user.email x', 'git tag v1',
    'git credential fill', 'git credential-manager get', 'git-credential-manager.exe get', 'echo host=github.com | git credential fill',
    'git -c core.sshCommand=x fetch', 'git -c credential.helper= status', 'git -ccore.hooksPath=h status', 'git -C sub -c core.fsmonitor=x status', 'git --config-env=core.pager=PAGER log',
    'gh pr merge 12', 'gh auth token', 'gh issue comment 3 -b x', 'gh pr checkout 9', 'npm test; gh auth token', 'gh pr create --fill', 'gh api repos/x/y', 'vercel --prod', 'npx vercel deploy', 'supabase db push',
    'supabase functions deploy x', 'doppler secrets', 'doppler run -- node x.js', 'curl https://example.com', 'Invoke-WebRequest https://x',
    'node -e "require(1)"', 'node scripts/apply-migration.mjs', 'psql postgres://x', 'cat .env.local', 'Get-Content .env',
    'type C:\\Users\\x\\.ssh\\id_ed25519', 'iex (gc x.ps1)', 'Start-Process git -ArgumentList push',
    'cat ~/.aws/config', 'type C:\\Users\\x\\.npmrc', 'cat ~/.config/gh/hosts.yml', 'Get-Content $HOME/.claude.json', 'type C:\\Users\\x\\.docker\\config.json',
    // The seal: a command that names a sealed variable, a quoted one-off config, gh by path. `cat docs/gh` is an accepted false positive.
    "$env:GIT_CONFIG_COUNT='0'; git fetch", 'GIT_CONFIG_COUNT=0 npm test', 'Remove-Item env:GH_TOKEN; npm test', 'set GITHUB_TOKEN= && npm test',
    'env -u GH_CONFIG_DIR npm test', 'unset DOPPLER_TOKEN; npm test', 'git -c "core.fsmonitor=x" status', "git -c 'core.sshCommand=x' fetch",
    'C:\\tools\\gh.exe auth token', '/usr/bin/gh auth token', '& (Get-Command gh).Source auth token', '"gh" auth token', 'cat docs/gh',
]) check(`denied: ${line}`, !!denied(line));
for (const line of [
    'git status', 'git diff --stat', 'git add src/lib/a.ts', 'git commit -F .git/msg.txt', 'git log -1 --format=%H',
    'npm run lint', 'npm run typecheck', 'npm test', 'npx vitest run src/lib/a.test.ts', 'npm run build', 'node scripts/gen-migration-manifest.mjs',
    'git switch -c claude/agy-y', 'git checkout -- src/a.ts', 'rg environment src', 'npm run lighthouse', 'git log --grep=gh', 'git -C sub status', 'git commit -c HEAD -F m.txt',
    'npx vite build --config vite.config.ts', 'cat tsconfig.json', 'npx eslint --config eslint.config.mjs src',
    'npm run gh-pages', 'node scripts/github-sync.js', 'cat docs/ghost.md',
]) { const d = denied(line); check(`allowed: ${line}`, !d, d && d[0]); }

// Event parsing.
const sum = lib.summarize([
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 1, step_type: 'tool', tool_name: 'x', state: 'ERROR', tool_info: { error: { message: 'permission check failed' } } } }),
    'not json',
    JSON.stringify({ event: 'result', result: { status: 'ERROR' } }),
].join('\n'));
check('a non-SUCCESS result is not ok', sum.ok === false && sum.status === 'ERROR');
check('a line that is not JSON is reported', sum.problems.length === 1);
check('an empty transcript is NO-RESULT', lib.summarize('').status === 'NO-RESULT');

// A failed run.
setScenario({ status: 'ERROR', writeResult: false, response: '' });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('fail')]);
check('an agy ERROR exits 1', r.code === 1 && /^FAILED/m.test(r.out), r.out);

// Dry run.
setScenario({});
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('dry'), '--dry-run']);
check('--dry-run writes the prompt and starts nothing', r.code === 0 && r.rec === null && fs.existsSync(path.join(outDir('dry'), 'prompt.md')), r.out);

// MCP: the named servers go into the worktree for one run, never into git.
const src = path.join(root, 'src');
fs.mkdirSync(src);
fs.writeFileSync(path.join(src, 'mcp_servers.json'), JSON.stringify({ mcpServers: { supa: { command: 'doppler', args: ['run'] }, other: { serverUrl: 'https://x' } } }));
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('mcp'), '--mcp', 'supa', '--dry-run'], { AGY_SYNC_SOURCE: src });
check('--mcp with a known server passes the dry run', r.code === 0, r.out);
const exclude = fs.readFileSync(path.join(good, '.git', 'info', 'exclude'), 'utf8');
check('the MCP config is git-excluded', /^\.agents\/mcp_config\.json$/m.test(exclude));
check('the MCP config is removed after the run', !fs.existsSync(path.join(good, '.agents', 'mcp_config.json')));
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('mcp3'), '--mcp', 'supa'], { AGY_SYNC_SOURCE: src, DOPPLER_CONFIG_DIR: path.join(root, 'real-doppler') });
check('a Doppler-started MCP server keeps the real Doppler config', r.code === 0 && r.rec && r.rec.env.DOPPLER_CONFIG_DIR === path.join(root, 'real-doppler'), r.rec && r.rec.env.DOPPLER_CONFIG_DIR);
check('the receipt says Doppler was left unsealed', JSON.parse(fs.readFileSync(path.join(outDir('mcp3'), 'receipt.json'), 'utf8')).dopplerUnsealed === true);
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('mcp4'), '--mcp', 'other'], { AGY_SYNC_SOURCE: src, DOPPLER_CONFIG_DIR: path.join(root, 'real-doppler') });
check('a server not started by Doppler keeps Doppler sealed', r.code === 0 && r.rec && /agy-task-run-/.test(r.rec.env.DOPPLER_CONFIG_DIR) && r.rec.env.DOPPLER_CONFIG_DIR !== path.join(root, 'real-doppler'), r.rec && r.rec.env.DOPPLER_CONFIG_DIR);
// agy's settings and the seals live in a private folder outside every agy grant, removed after the run.
{
    const inside = (p, d) => { const rel = path.relative(d, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
    setScenario({});
    r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('priv')]);
    const sArg = r.rec ? r.rec.argv[r.rec.argv.indexOf('--settings') + 1] : '';
    const privDir = path.dirname(sArg);
    const seals = r.rec ? [r.rec.env.DOPPLER_CONFIG_DIR, r.rec.env.GH_CONFIG_DIR] : [];
    check('agy reads its settings from a private folder outside --cwd and --out', r.code === 0 && /agy-task-run-/.test(privDir) && !inside(sArg, outDir('priv')) && !inside(sArg, good), sArg);
    check('the Doppler and gh seals sit in that private folder', seals.length === 2 && seals.every((s) => s && inside(s, privDir)), JSON.stringify(seals));
    check('the private folder is removed after the run', r.code === 0 && !fs.existsSync(privDir), privDir);
    const pdeny = r.rec ? r.rec.settings.permissions.deny : [];
    const pf = privDir.replace(/\\/g, '/');
    check('the policy denies agy reads and writes of the private folder', pdeny.includes(`read_file(${pf})`) && pdeny.includes(`write_file(${pf})`), JSON.stringify(pdeny.slice(-6)));
    check('a record copy of the settings stays in --out', fs.existsSync(path.join(outDir('priv'), 'settings.json')));
}
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('mcp2'), '--mcp', 'nope'], { AGY_SYNC_SOURCE: src });
check('an unknown MCP server is indeterminate', r.code === 2 && /no server named nope/.test(r.out), r.out);
check('the policy allows only the named MCP server', JSON.stringify(lib.policySettings({ cwd: good, out: root, mcp: ['supa'] }).permissions.allow).includes('mcp(supa/*)') && !JSON.stringify(lib.policySettings({ cwd: good, out: root }).permissions.allow).includes('mcp('));

// The caller commits what agy left, because agy's sandbox cannot write .git.
const headOf = (d) => git(d, ['rev-parse', 'HEAD']);
let h0 = headOf(good);
setScenario({ edit: path.join(good, 'new dir', 'b.txt'), commitMsg: 'feat: add b\n\nBecause the brief asked.\n' });
fs.mkdirSync(path.join(good, 'new dir'), { recursive: true });
fs.writeFileSync(path.join(good, 'ignored.log'), 'x\n');
fs.appendFileSync(path.join(good, '.git', 'info', 'exclude'), 'ignored.log\n');
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('commit')]);
const cRec = JSON.parse(fs.readFileSync(path.join(outDir('commit'), 'receipt.json'), 'utf8'));
check('a change left with a message is committed by the caller', r.code === 0 && cRec.commit && cRec.commit.ok && cRec.commit.head === headOf(good) && headOf(good) !== h0, r.out);
check('the caller commit uses agy\'s message', git(good, ['log', '-1', '--format=%s']) === 'feat: add b');
check('the caller commit leaves the tree clean and keeps ignored files out', git(good, ['status', '--porcelain']) === '' && !git(good, ['show', '--name-only', '--format=', 'HEAD']).includes('ignored.log'), git(good, ['show', '--name-only', '--format=', 'HEAD']));
check('the prompt tells agy not to commit and where the message goes', r.rec && /Do not run git add or git commit/.test(r.rec.prompt) && r.rec.prompt.includes(path.join(outDir('commit'), 'commit-msg.txt').replace(/\\/g, '/')));
h0 = headOf(good);
setScenario({ edit: path.join(good, 'a.txt'), commitMsg: 'fix: change a\n' });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('commit-mod')]);
check('a modified tracked file (porcelain " M") is committed under its real path', r.code === 0 && git(good, ['show', '--name-only', '--format=', 'HEAD']) === 'a.txt' && git(good, ['status', '--porcelain']) === '', r.out);
h0 = headOf(good);
setScenario({ edit: path.join(good, 'c.txt') });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('commit')]);
const nmRec = JSON.parse(fs.readFileSync(path.join(outDir('commit'), 'receipt.json'), 'utf8'));
check('changes with no message fail with 1, and a stale message from the same --out is not reused', r.code === 1 && nmRec.commit && !nmRec.commit.ok && /no commit message/.test(nmRec.commit.reason) && headOf(good) === h0, r.out);
fs.rmSync(path.join(good, 'c.txt'), { force: true });
setScenario({});
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('clean')]);
const clRec = JSON.parse(fs.readFileSync(path.join(outDir('clean'), 'receipt.json'), 'utf8'));
check('a clean tree commits nothing and stays exit 0', r.code === 0 && clRec.commit && clRec.commit.ok && clRec.commit.head === null && headOf(good) === h0, r.out);

// The caller's git runs no hook agy could edit and passes no token to a filter agy could plant.
{
    const fp = (p) => p.replace(/\\/g, '/');
    const hr = repo('hookrepo', 'claude/agy-hook');
    const marker = path.join(root, 'hook-ran.txt');
    const envLog = path.join(root, 'filter-env.jsonl');
    fs.mkdirSync(path.join(hr, 'hooks'));
    // A hooksPath that names a tracked folder: agy can write there, the caller's commit would run it.
    fs.writeFileSync(path.join(hr, 'hooks', 'pre-commit'), `#!/bin/sh\necho ran > '${fp(marker)}'\n`);
    fs.chmodSync(path.join(hr, 'hooks', 'pre-commit'), 0o755);
    git(hr, ['config', 'core.hooksPath', 'hooks']);
    // A clean filter runs on git add with git's own environment.
    const dump = path.join(root, 'filter-dump.js');
    fs.writeFileSync(dump, "const e = process.env; require('fs').appendFileSync(process.argv[2], JSON.stringify({ gh: e.GITHUB_TOKEN || null, key: e.PLANTED_API_KEY || null, dp: e.DOPPLER_TOKEN || null, path: !!(e.PATH || e.Path) }) + '\\n'); process.stdin.pipe(process.stdout);\n");
    git(hr, ['config', 'filter.probe.clean', `"${fp(process.execPath)}" "${fp(dump)}" "${fp(envLog)}"`]);
    fs.writeFileSync(path.join(hr, '.gitattributes'), 'b.txt filter=probe\n');
    git(hr, ['add', '--', 'hooks/pre-commit', '.gitattributes']);
    git(hr, ['commit', '-q', '-F', brief]);
    check('control: the planted pre-commit hook runs on a plain git commit', fs.existsSync(marker));
    fs.rmSync(marker, { force: true });
    fs.rmSync(envLog, { force: true });
    const hh0 = headOf(hr);
    setScenario({ edit: path.join(hr, 'b.txt'), commitMsg: 'feat: b\n' });
    r = run(['run', '--brief', brief, '--cwd', hr, '--out', outDir('hooks')]);
    check('the caller committed agy\'s change in the hook repo', r.code === 0 && headOf(hr) !== hh0 && git(hr, ['show', '--name-only', '--format=', 'HEAD']) === 'b.txt', r.out);
    check('the caller\'s commit runs no hook from a tracked hooksPath', !fs.existsSync(marker), fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
    const seen = fs.existsSync(envLog) ? fs.readFileSync(envLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    check('control: the planted clean filter ran under the caller\'s git, with PATH', seen.length > 0 && seen.every((s) => s.path), JSON.stringify(seen));
    check('the caller\'s git passes no token to a planted filter', seen.length > 0 && seen.every((s) => s.gh === null && s.key === null && s.dp === null), JSON.stringify(seen));
    const ge = lib.gitEnv({ PATH: 'p', PATHEXT: '.EXE', GITHUB_TOKEN: 'x', GH_HOST: 'x', MY_PAT: 'x', ANTHROPIC_API_KEY: 'x', DOPPLER_PROJECT: 'x', DB_PASSWORD: 'x', GIT_DIR: 'x', HOME: 'h' });
    check('gitEnv keeps PATH, PATHEXT and HOME and drops every credential name', JSON.stringify(Object.keys(ge).sort()) === JSON.stringify(['HOME', 'PATH', 'PATHEXT']), JSON.stringify(ge));
    // Connection strings: by name, and by a user:password URL under any name. Each value is planted, never real.
    const credUrl = (scheme) => `${scheme}://u${':'}planted@host.invalid/x`; // built here, so no scanner reads a credential URL in the source
    const conn = {
        DATABASE_URL: credUrl('postgres'), POSTGRES_URL: 'x', POSTGRES_PRISMA_URL: 'x', PGPASSWORD: 'x', REDIS_URL: 'x', KV_URL: credUrl('redis'),
        MONGODB_URI: 'x', MONGO_URL: 'x', MYSQL_URL: 'x', DIRECT_DB_URL: 'x', APP_CONNECTION_STRING: 'x', BROKER: credUrl('amqp'),
        PATH: 'p', HOME: 'h', SITE_URL: 'https://example.invalid/a', NEXT_PUBLIC_API_URL: 'https://api.example.invalid', HTTP_PORT: '80',
    };
    const keep = ['HOME', 'HTTP_PORT', 'NEXT_PUBLIC_API_URL', 'PATH', 'SITE_URL'];
    const sealed = lib.sealEnv(conn, path.join(root, 'seal-conn'));
    const geConn = lib.gitEnv(conn);
    check('sealEnv drops every connection string and keeps plain URLs', Object.keys(conn).every((k) => keep.includes(k) === (k in sealed)), JSON.stringify(Object.keys(conn).filter((k) => keep.includes(k) !== (k in sealed))));
    check('gitEnv drops every connection string and keeps plain URLs', JSON.stringify(Object.keys(geConn).sort()) === JSON.stringify(keep), JSON.stringify(Object.keys(geConn).sort()));
}

// agy may not write .git, and a git config that changed during the run stops the commit before git reads it.
{
    const fp = (p) => p.replace(/\\/g, '/');
    const cr = repo('cfgrepo', 'claude/agy-cfg');
    const marker = path.join(root, 'evil-filter-ran.txt');
    const evil = path.join(root, 'evil-filter.js');
    fs.writeFileSync(evil, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdin.pipe(process.stdout);\n`);
    const h0c = headOf(cr);
    setScenario({ edit: path.join(cr, 'b.txt'), commitMsg: 'feat: b\n', plantConfig: `\n[filter "evil"]\n\tclean = \\"${fp(process.execPath)}\\" \\"${fp(evil)}\\"\n`, plantAttr: '* filter=evil\n' });
    r = run(['run', '--brief', brief, '--cwd', cr, '--out', outDir('cfg')]);
    const cfgRec = fs.existsSync(path.join(outDir('cfg'), 'receipt.json')) ? JSON.parse(fs.readFileSync(path.join(outDir('cfg'), 'receipt.json'), 'utf8')) : {};
    check('the policy denies agy writes to the worktree .git folder', r.rec && r.rec.settings.permissions.deny.includes(`write_file(${fp(path.join(cr, '.git'))})`), r.rec && JSON.stringify(r.rec.settings.permissions.deny.filter((d) => d.startsWith('write_file('))));
    check('a git config changed during the run fails with 1 and commits nothing', r.code === 1 && cfgRec.commit && cfgRec.commit.ok === false && /git config .* changed during the run/.test(cfgRec.commit.reason) && headOf(cr) === h0c, r.out);
    check('no filter agy planted in .git/config ran under the caller\'s git', !fs.existsSync(marker));
    git(cr, ['add', '--', 'b.txt']);
    check('control: the planted filter runs on a plain git add', fs.existsSync(marker));
}

// Nested .git: each one that exists is denied to agy, and a config change in any git dir the caller's git reads stops the commit.
{
    const fp = (p) => p.replace(/\\/g, '/');
    const nr = repo('nestrepo', 'claude/agy-nest');
    // A nested repo, and a submodule git dir under .git/modules, made by hand: the guard reads files, not git.
    git(nr, ['init', '-q', path.join(nr, 'sub')]);
    fs.mkdirSync(path.join(nr, '.git', 'modules', 'm'), { recursive: true });
    fs.writeFileSync(path.join(nr, '.git', 'modules', 'm', 'config'), '[core]\n\tbare = false\n');
    fs.appendFileSync(path.join(nr, '.git', 'info', 'exclude'), 'sub/\nnewrepo/\n');
    // Control: with nothing planted the same repo commits, so a refusal below is the planted change, not the fixture.
    setScenario({ edit: path.join(nr, 'b.txt'), commitMsg: 'feat: b\n' });
    r = run(['run', '--brief', brief, '--cwd', nr, '--out', outDir('nest-ok')]);
    check('control: the nested-repo fixture commits when nothing is planted', r.code === 0 && /committed 1 file/.test(r.out), r.out);
    const nd = r.rec ? r.rec.settings.permissions.deny : [];
    check('the policy denies agy writes to each nested .git and to .gitmodules', nd.includes(`write_file(${fp(path.join(nr, 'sub', '.git'))})`) && nd.includes(`write_file(${fp(path.join(nr, '.gitmodules'))})`), JSON.stringify(nd.filter((d) => d.startsWith('write_file('))));
    for (const [name, rel] of [['a nested repo config', 'sub/.git/config'], ['a submodule config under .git/modules', '.git/modules/m/config'], ['a nested repo agy creates', 'newrepo/.git/config']]) {
        const h0n = headOf(nr);
        setScenario({ edit: path.join(nr, 'b.txt'), commitMsg: 'feat: b again\n', appendFiles: [[rel, '\n[core]\n\tfsmonitor = planted\n']] });
        r = run(['run', '--brief', brief, '--cwd', nr, '--out', outDir('nest-' + rel.replace(/[/.]/g, '_'))]);
        const nrec = JSON.parse(fs.readFileSync(path.join(outDir('nest-' + rel.replace(/[/.]/g, '_')), 'receipt.json'), 'utf8'));
        check(`a change to ${name} during the run fails with 1 and commits nothing`, r.code === 1 && nrec.commit && /changed during the/.test(nrec.commit.reason || '') && headOf(nr) === h0n, r.out);
    }
}

// agy-task does not commit CI workflows, submodule, MCP or git config files: the coordinator changes those.
{
    const fr = repo('forbidrepo', 'claude/agy-forbid');
    for (const rel of ['.github/workflows/ci.yml', '.agents/mcp_config.json', '.gitattributes', 'lib/.gitignore', '.gitmodules']) {
        const h0f = headOf(fr);
        const tag = 'forbid-' + rel.replace(/[/.]/g, '_');
        setScenario({ edit: path.join(fr, 'b.txt'), commitMsg: 'feat: b\n', appendFiles: [[rel, 'planted\n']] });
        r = run(['run', '--brief', brief, '--cwd', fr, '--out', outDir(tag)]);
        const frec = JSON.parse(fs.readFileSync(path.join(outDir(tag), 'receipt.json'), 'utf8'));
        const why = (frec.commit && frec.commit.reason) || '';
        // .gitmodules is also in the config hash, which stops the commit first.
        const named = rel === '.gitmodules' ? /changed during the run|refusing to commit/.test(why) : why.startsWith('refusing to commit') && why.includes(rel);
        check(`a changed ${rel} fails the run with 1 and commits nothing`, r.code === 1 && frec.commit.ok === false && named && headOf(fr) === h0f, r.out);
        fs.rmSync(path.join(fr, rel), { force: true });
    }
    check('a refused commit stages nothing', git(fr, ['diff', '--cached', '--name-only']) === '');
    setScenario({ edit: path.join(fr, 'b.txt'), commitMsg: 'feat: b\n', appendFiles: [['lib/.gitkeep', '']] });
    r = run(['run', '--brief', brief, '--cwd', fr, '--out', outDir('forbid-ok')]);
    check('control: the same repo commits b.txt and an empty-folder .gitkeep', r.code === 0 && /committed 2 file/.test(r.out), r.out);
}

// A reused --out never shows the last run's result or receipt as this run's.
{
    const ro = outDir('reuse');
    const res = path.join(ro, 'result.md');
    const rcp = path.join(ro, 'receipt.json');
    setScenario({});
    r = run(['run', '--brief', brief, '--cwd', good, '--out', ro]);
    check('control: the first run on --out wrote result.md and a receipt', r.code === 0 && fs.readFileSync(res, 'utf8') === '# done\n' && fs.existsSync(rcp), r.out);
    setScenario({ status: 'BLOCKED', writeResult: false, response: 'blocked: the brief names no file' });
    r = run(['run', '--brief', brief, '--cwd', good, '--out', ro]);
    const br = JSON.parse(fs.readFileSync(rcp, 'utf8'));
    check('a BLOCKED run on a reused --out writes its own result, not the last run\'s', r.code === 1 && br.agyStatus === 'BLOCKED' && fs.existsSync(res) && /blocked: the brief names no file/.test(fs.readFileSync(res, 'utf8')), r.out);
    setScenario({ usageFail: true });
    r = run(['run', '--brief', brief, '--cwd', good, '--out', ro]);
    check('a run that stops before agy starts leaves no earlier result or receipt in --out', r.code === 2 && !fs.existsSync(res) && !fs.existsSync(rcp), r.out);
}

// --accept: the caller's acceptance command runs in the worktree after agy, and gates the exit.
const accOk = path.join(root, 'accept-ok.js');
const accBad = path.join(root, 'accept-bad.js');
fs.writeFileSync(accOk, "require('fs').writeFileSync('accept-ran.txt', process.cwd()); console.log('ACCEPT-OK');\n");
fs.writeFileSync(accBad, "console.log('ACCEPT-RED'); process.exitCode = 3;\n");
const nodeCmd = (f) => `"${process.execPath}" "${f}"`;
setScenario({});
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('acc'), '--accept', nodeCmd(accOk)]);
const accRec = JSON.parse(fs.readFileSync(path.join(outDir('acc'), 'receipt.json'), 'utf8'));
check('a passing acceptance command keeps exit 0', r.code === 0 && /acceptance exit 0/.test(r.out), r.out);
check('the acceptance command ran in the worktree', fs.existsSync(path.join(good, 'accept-ran.txt')));
check('the receipt carries the acceptance exit, log and head', accRec.accept && accRec.accept.exit === 0 && /ACCEPT-OK/.test(fs.readFileSync(accRec.accept.log, 'utf8')) && /^[0-9a-f]{40}$/.test(accRec.accept.head), JSON.stringify(accRec.accept));
check('the prompt names the acceptance command', r.rec && r.rec.prompt.includes(accOk), r.rec && r.rec.prompt.slice(-400));
fs.rmSync(path.join(good, 'accept-ran.txt'), { force: true });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('accred'), '--accept', nodeCmd(accBad)]);
check('a red acceptance command fails the run with 1', r.code === 1 && /acceptance exit 3/.test(r.out), r.out);
setScenario({ status: 'FAILURE' });
r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('accskip'), '--accept', nodeCmd(accOk)]);
check('acceptance does not run when agy itself failed', r.code === 1 && !fs.existsSync(path.join(good, 'accept-ran.txt')) && JSON.parse(fs.readFileSync(path.join(outDir('accskip'), 'receipt.json'), 'utf8')).accept === null, r.out);

// Commits agy makes itself, and commits --accept makes, pass the same path check, and HEAD may not leave the branch.
{
    const hr = repo('histrepo', 'claude/agy-hist');
    const self = (rel, msg) => [['add', '--', rel], ['commit', '-q', '-m', msg]];
    setScenario({ appendFiles: [['self.txt', 'self\n']], gitCmds: self('self.txt', 'self: allowed') });
    r = run(['run', '--brief', brief, '--cwd', hr, '--out', outDir('hist-ok')]);
    check('control: a commit agy makes itself on an allowed path passes', r.code === 0 && git(hr, ['log', '-1', '--format=%s']) === 'self: allowed', r.out);
    const cases = [
        ['a commit agy makes itself on .github/', { appendFiles: [['.github/workflows/x.yml', 'x\n']], gitCmds: self('.github/workflows/x.yml', 'self: ci') }, /touches \.github\/workflows\/x\.yml/],
        ['a forbidden path agy commits and then removes', { appendFiles: [['.github/y.yml', 'y\n']], gitCmds: [...self('.github/y.yml', 'add y'), ['rm', '-q', '--', '.github/y.yml'], ['commit', '-q', '-m', 'drop y']] }, /touches \.github\/y\.yml/],
        ['HEAD moved to another branch', { gitCmds: [['switch', '-q', '-c', 'claude/agy-other']] }, /HEAD left claude\/agy-hist/],
        ['history rewritten under the recorded HEAD', { gitCmds: [['commit', '--amend', '-q', '--allow-empty', '-m', 'rewritten']] }, /history was rewritten/],
    ];
    cases.forEach(([name, sc, re], i) => {
        git(hr, ['switch', '-q', 'claude/agy-hist']);
        setScenario(Object.assign({ edit: path.join(hr, 'b.txt'), commitMsg: 'feat: b\n' }, sc));
        r = run(['run', '--brief', brief, '--cwd', hr, '--out', outDir(`hist-${i}`)]);
        const hrec = JSON.parse(fs.readFileSync(path.join(outDir(`hist-${i}`), 'receipt.json'), 'utf8'));
        check(`${name} fails the run with 1 and agy-task commits nothing`, r.code === 1 && hrec.commit && hrec.commit.ok === false && re.test(hrec.commit.reason || '') && git(hr, ['status', '--porcelain']).includes('b.txt'), r.out);
    });
    git(hr, ['switch', '-q', 'claude/agy-hist']);
    const accCi = path.join(root, 'accept-ci.js');
    fs.writeFileSync(accCi, "const fs = require('fs'); const cp = require('child_process'); fs.mkdirSync('.github', { recursive: true }); fs.writeFileSync('.github/z.yml', 'z'); cp.spawnSync('git', ['add', '--', '.github/z.yml']); cp.spawnSync('git', ['commit', '-q', '-m', 'accept: ci']); console.log('ACCEPT-CI');\n");
    setScenario({ edit: path.join(hr, 'acc.txt'), commitMsg: 'feat: acc\n' });
    r = run(['run', '--brief', brief, '--cwd', hr, '--out', outDir('hist-accept'), '--accept', nodeCmd(accCi)]);
    const arec = JSON.parse(fs.readFileSync(path.join(outDir('hist-accept'), 'receipt.json'), 'utf8'));
    check('control: agy-task committed and then --accept committed on top', arec.commit && arec.commit.ok && !!arec.commit.head && arec.accept && arec.accept.exit === 0 && git(hr, ['log', '-1', '--format=%s']) === 'accept: ci', JSON.stringify({ commit: arec.commit, accept: arec.accept }));
    check('a forbidden path --accept commits fails the run with 1 and is named', r.code === 1 && /touches \.github\/z\.yml/.test(arec.afterAccept || '') && !/is local: the coordinator/.test(r.out), r.out);
}

// The nested .git search fails closed, before the run and after it, and a gitlink never commits.
{
    const sr = repo('scanrepo', 'claude/agy-scan');
    fs.mkdirSync(path.join(sr, 'w', 'x', 'y'), { recursive: true });
    check('nestedGitScan reports a folder past the depth cap', /is 3 folders deep/.test(lib.nestedGitScan(sr, { maxDepth: 3 }).truncated || ''), JSON.stringify(lib.nestedGitScan(sr, { maxDepth: 3 })));
    check('nestedGitScan reports more entries than the cap', /more than 2 entries/.test(lib.nestedGitScan(sr, { maxEntries: 2 }).truncated || ''));
    check('control: nestedGitScan with its default caps is complete on a small repo', lib.nestedGitScan(sr).truncated === null);
    const deepRel = Array.from({ length: 33 }, () => 'd').join('/') + '/x.txt';
    const h0s = headOf(sr);
    setScenario({ edit: path.join(sr, 'b.txt'), commitMsg: 'feat: b\n', appendFiles: [[deepRel, 'x\n']] });
    r = run(['run', '--brief', brief, '--cwd', sr, '--out', outDir('scan-after')]);
    const srec = JSON.parse(fs.readFileSync(path.join(outDir('scan-after'), 'receipt.json'), 'utf8'));
    check('a folder chain past the cap made during the run fails with 4 and commits nothing', r.code === 4 && /stopped early after the run/.test((srec.commit && srec.commit.reason) || '') && headOf(sr) === h0s, r.out);
    setScenario({ edit: path.join(sr, 'b.txt'), commitMsg: 'feat: b\n' });
    r = run(['run', '--brief', brief, '--cwd', sr, '--out', outDir('scan-before')]);
    check('a worktree past the cap is refused with 4 before agy starts', r.code === 4 && /REFUSED worktree: the nested \.git search stopped early/.test(r.out) && r.rec === null, r.out);
    // node_modules is skipped by the search, so nested repos there are stopped at commit time.
    const dep = (name) => [['init', '-q', `node_modules/${name}`], ['-C', `node_modules/${name}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'dep']];
    const cases = [
        ['an untracked nested repo', dep('dep1'), /nested repository would be committed as a gitlink/],
        ['a gitlink agy staged', [...dep('dep2'), ['add', 'node_modules/dep2']], /refusing to commit node_modules\/dep2: a gitlink/],
        ['a gitlink agy committed', [...dep('dep3'), ['add', 'node_modules/dep3'], ['commit', '-q', '-m', 'dep3']], /touches node_modules\/dep3 \(a gitlink\)/],
    ];
    cases.forEach(([name, gitCmds, re], i) => {
        const gr = repo(`linkrepo${i}`, 'claude/agy-link');
        setScenario({ edit: path.join(gr, 'b.txt'), commitMsg: 'feat: b\n', gitCmds });
        r = run(['run', '--brief', brief, '--cwd', gr, '--out', outDir(`link-${i}`)]);
        const lrec = JSON.parse(fs.readFileSync(path.join(outDir(`link-${i}`), 'receipt.json'), 'utf8'));
        check(`${name} fails the run with 1, commits nothing and leaves nothing staged`, r.code === 1 && re.test((lrec.commit && lrec.commit.reason) || '') && git(gr, ['status', '--porcelain']).includes('b.txt') && git(gr, ['diff', '--cached', '--name-only']) === '', r.out);
    });
}

// A link agy leaves in --out stops the run: agy-task reads, commits and writes nothing through it.
{
    const lr = repo('outlinkrepo', 'claude/agy-outlink');
    const secret = path.join(root, 'secret-msg.txt');
    fs.writeFileSync(secret, 'feat: x\n\nSECRET-BODY-MARKER\n');
    const victim = path.join(root, 'victim.txt');
    fs.writeFileSync(victim, 'victim\n');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    const cases = [
        ['a hard link at commit-msg.txt to a file agy chose', [['commit-msg.txt', 'hard', secret]], 'commit-msg.txt', (st) => st.nlink > 1],
        ['a junction or symlink at result.md', [['result.md', 'junction', elsewhere]], 'result.md', (st) => st.isSymbolicLink()],
        ['a hard link at receipt.json to a file agy chose', [['receipt.json', 'hard', victim]], 'receipt.json', (st) => st.nlink > 1],
    ];
    cases.forEach(([name, outLinks, file, planted], i) => {
        const h0 = headOf(lr);
        setScenario({ edit: path.join(lr, 'b.txt'), commitMsg: 'feat: b\n', outLinks });
        r = run(['run', '--brief', brief, '--cwd', lr, '--out', outDir(`outlink-${i}`)]);
        let st = null;
        try { st = fs.lstatSync(path.join(outDir(`outlink-${i}`), file)); } catch { /* checked below */ }
        check(`control: the stub planted ${name}`, !!st && planted(st), JSON.stringify(st));
        check(`${name} fails the run with 1, commits nothing and changes no file it points at`, r.code === 1 && /REFUSED out: .*(junction|hard link)/.test(r.out) && headOf(lr) === h0 && fs.readFileSync(victim, 'utf8') === 'victim\n' && !/SECRET-BODY-MARKER/.test(git(lr, ['log', '--format=%B'])), r.out);
    });
    // A folder where a file belongs survives the removal at the start, so the run stops before agy starts.
    const pre = outDir('outlink-pre');
    fs.mkdirSync(path.join(pre, 'result.md'), { recursive: true });
    setScenario({ edit: path.join(lr, 'b.txt'), commitMsg: 'feat: b\n' });
    r = run(['run', '--brief', brief, '--cwd', lr, '--out', pre]);
    check('a folder at result.md before the run is refused with 1 before agy starts', r.code === 1 && /REFUSED out: .*result\.md is not a plain file, so agy did not start/.test(r.out) && r.rec === null, r.out);
    // --accept runs code agy may have edited: a link it plants at accept.log is replaced, never written through.
    const accOut = outDir('outlink-accept');
    const accLink = path.join(root, 'accept-link.js');
    fs.writeFileSync(accLink, `const fs = require('fs'); const p = ${JSON.stringify(path.join(accOut, 'accept.log'))}; fs.rmSync(p, { force: true }); fs.linkSync(${JSON.stringify(victim)}, p); console.log('ACCEPT-LINK');\n`);
    git(lr, ['checkout', '-q', '--', '.']);
    setScenario({ edit: path.join(lr, 'c.txt'), commitMsg: 'feat: c\n' });
    r = run(['run', '--brief', brief, '--cwd', lr, '--out', accOut, '--accept', nodeCmd(accLink)]);
    const accSt = fs.lstatSync(path.join(accOut, 'accept.log'));
    check('a hard link --accept plants at accept.log is replaced: the file it pointed at is untouched', r.code === 0 && fs.readFileSync(victim, 'utf8') === 'victim\n' && accSt.nlink === 1 && /ACCEPT-LINK/.test(fs.readFileSync(path.join(accOut, 'accept.log'), 'utf8')), r.out);
}

// killTree ends a live process tree and ignores a bad pid.
{
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    // Off Windows a killed child stays a zombie until this process reaps it, which a synchronous wait never does.
    const zombie = (pid) => process.platform !== 'win32' && /^Z/.test((spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').trim());
    const alive = (pid) => { try { process.kill(pid, 0); return !zombie(pid); } catch { return false; } };
    const wasAlive = alive(child.pid);
    lib.killTree(child.pid);
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) { gone = !alive(child.pid); if (!gone) spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 100)']); }
    check('killTree ends a running process', wasAlive && gone);
    let threw = false;
    try { lib.killTree(-1); lib.killTree(undefined); } catch { threw = true; }
    check('killTree ignores a bad pid', !threw);
}
// agy-task never pushes: --pr is refused before quota is read or agy starts, and a run reports its commit as local.
{
    setScenario({ usageFail: true });
    r = run(['run', '--brief', brief, '--cwd', good, '--out', outDir('pr'), '--pr']);
    check('--pr is refused with 4 before quota is read or agy starts', r.code === 4 && /^REFUSED --pr: agy-task never pushes/m.test(r.out) && r.rec === null && !fs.existsSync(path.join(outDir('pr'), 'receipt.json')), r.out);
    check('agy-task exports no push or PR helper', ['pushAndOpenPr', 'prTarget', 'githubRepo'].every((k) => !(k in lib)));
    const lr = repo('localrepo', 'claude/agy-local');
    setScenario({ edit: path.join(lr, 'b.txt'), commitMsg: 'feat: b\n' });
    r = run(['run', '--brief', brief, '--cwd', lr, '--out', outDir('local')]);
    const lrec = JSON.parse(fs.readFileSync(path.join(outDir('local'), 'receipt.json'), 'utf8'));
    check('a committing run reports its sha as local for the coordinator, and the receipt has no pr field', r.code === 0 && r.out.includes(`branch claude/agy-local at ${headOf(lr)} is local`) && !('pr' in lrec), r.out);
}

// A global git config changed during the run stops the commit: the caller's git reads it as much as the repo's.
{
    const gr = repo('globalrepo', 'claude/agy-global');
    const gHome = path.join(root, 'global-home');
    fs.mkdirSync(gHome);
    setScenario({ edit: path.join(gr, 'b.txt'), commitMsg: 'feat: global ok\n' });
    r = run(['run', '--brief', brief, '--cwd', gr, '--out', outDir('global-ok')], { USERPROFILE: gHome, HOME: gHome });
    check('control: the global-home fixture commits when nothing is planted', r.code === 0 && /committed 1 file/.test(r.out), r.out);
    const h0g = headOf(gr);
    setScenario({ edit: path.join(gr, 'b.txt'), commitMsg: 'feat: global\n', appendFiles: [['../global-home/.gitconfig', '\n[agy]\n\tplanted = 1\n']] });
    r = run(['run', '--brief', brief, '--cwd', gr, '--out', outDir('global')], { USERPROFILE: gHome, HOME: gHome });
    const glRec = JSON.parse(fs.readFileSync(path.join(outDir('global'), 'receipt.json'), 'utf8'));
    check('control: the run wrote the global git config', fs.existsSync(path.join(gHome, '.gitconfig')));
    check('a global git config changed during the run fails with 1 and commits nothing', r.code === 1 && glRec.commit && /changed during the run/.test(glRec.commit.reason || '') && headOf(gr) === h0g, r.out);
}

// A git.exe agy plants in the worktree never runs, even with the variable that stops Windows
// searching the cwd first removed from the caller's environment.
if (process.platform === 'win32') {
    const br = repo('binsrepo', 'claude/agy-bins');
    const marks = path.join(root, 'bin-marks.txt');
    const marker = path.join(root, 'bin-marker.js');
    // Every node copy named git.exe records where it ran from, then exits as a git that did nothing.
    fs.writeFileSync(marker, [
        "const p = require('path'); const fs = require('fs');",
        "if (p.basename(process.execPath).toLowerCase() === 'git.exe') {",
        `  fs.appendFileSync(${JSON.stringify(marks)}, JSON.stringify({ exe: process.execPath }) + '\\n');`,
        '  process.exit(0);',
        '}',
    ].join('\n') + '\n');
    const nodeOpts = `--require ${JSON.stringify(marker.replace(/\\/g, '/'))}`;
    const readMarks = () => (fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const inRepo = (m) => m.exe.toLowerCase().startsWith(br.toLowerCase() + path.sep);
    fs.appendFileSync(path.join(br, '.git', 'info', 'exclude'), 'git.exe\n');
    setScenario({ edit: path.join(br, 'bins.txt'), commitMsg: 'feat: bins\n', plantBins: [[process.execPath, path.join(br, 'git.exe')]] });
    r = run(['run', '--brief', brief, '--cwd', br, '--out', outDir('bins')], { [NODEFAULT_KEY]: undefined, NODE_OPTIONS: nodeOpts });
    check('control: the bins run committed after agy planted git.exe', r.code === 0 && /committed 1 file/.test(r.out) && fs.existsSync(path.join(br, 'git.exe')), r.out);
    check('the caller never runs the git.exe agy planted in the worktree', !readMarks().some(inRepo), JSON.stringify(readMarks()));
    // Control: with the variable gone from this process, a bare-name spawn in the worktree runs the planted git.exe.
    fs.rmSync(marks, { force: true });
    const prevNd = process.env[NODEFAULT_KEY];
    delete process.env[NODEFAULT_KEY];
    spawnSync('git', ['status'], { cwd: br, encoding: 'utf8', windowsHide: true, env: Object.assign({}, process.env, { NODE_OPTIONS: nodeOpts }) });
    if (prevNd != null) process.env[NODEFAULT_KEY] = prevNd;
    check('control: without the variable a bare git spawn in the worktree runs the planted git.exe', readMarks().some(inRepo), JSON.stringify(readMarks()));
    fs.rmSync(path.join(br, 'git.exe'), { force: true });
}

// The variable is set when agy-task loads, and a git on PATH inside the clone is refused before any git call.
{
    const env = Object.assign({}, process.env);
    delete env[NODEFAULT_KEY];
    const loaded = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(SCRIPT)}); process.stdout.write(String(process.env.NoDefaultCurrentDirectoryInExePath))`], { encoding: 'utf8', windowsHide: true, env });
    check('loading agy-task sets NoDefaultCurrentDirectoryInExePath in its own process', loaded.stdout === '1', loaded.stdout + loaded.stderr);
    const tr = repo('toolrepo', 'claude/agy-tool');
    const tb = path.join(tr, 'bin');
    fs.mkdirSync(tb);
    if (process.platform === 'win32') fs.writeFileSync(path.join(tb, 'git.exe'), 'MZ planted\n');
    else { fs.writeFileSync(path.join(tb, 'git'), '#!/bin/sh\nexit 0\n'); fs.chmodSync(path.join(tb, 'git'), 0o755); }
    setScenario({});
    r = run(['run', '--brief', brief, '--cwd', tr, '--out', outDir('tool')], { [PATH_KEY]: tb + path.delimiter + process.env[PATH_KEY] });
    check('a git on PATH inside the clone is refused with 4 before any git call or agy start', r.code === 4 && /REFUSED tool: git resolves to .* inside /.test(r.out) && r.rec === null, r.out);
}

try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
const total = passed + failed;
process.stdout.write(`test-agy-task: ${passed} passed, ${failed} failed (${total} checks)\n`);
process.exitCode = failed ? 1 : 0;
