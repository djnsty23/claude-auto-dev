#!/usr/bin/env node
// Frozen acceptance set for the red-blue runner's outbound path, from two
// adversarial rounds against it: 43 cases from round 1 and 27 from round 2,
// copied verbatim. The property is that the secret is absent from the payload
// built for each path: code files are lexed and sent with every literal as a
// marker, other files are held by type. Each exemption from redaction has a
// case with a secret in its shape, the lexer's blind spots each have a case,
// and an end-to-end run sends all of it through a fake provider, with three
// planted vulnerabilities that must survive redaction. Secrets are assembled
// from parts at run time, so this file holds none.
// Run: node tooling/test-red-blue-acceptance.js   Exits 1 on any failure.
'use strict';
require('./red-blue-parser').useRepoParser();
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js');
const R = require(SCRIPT);
let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; process.stdout.write(`  ok   ${name}\n`); } else { fail += 1; process.stdout.write(`  FAIL ${name}\n       ${detail}\n`); }
};

const PW = 'Tq7' + '#vR2' + 'mK9p';
const PW2 = 'Lx4' + '%nW8' + 'zB3q';
const CAMEL = 'correct' + 'Horse' + 'Battery' + 'Staple';
const SNAKE = 'purple_' + 'monkey_' + 'dish' + 'washer';
const GMAIL = 'qwer' + 'tyui' + 'opas' + 'dfgh';
const DOTTED = 'aK3mZ9qW' + '.' + 'xP2bN5vL' + '.' + 'r8T4yH6c';
const NL = String.fromCharCode(10);

const cases = [
  ['nodemailer-pass', 'surface', 'app/api/contact/route.ts', GMAIL, `const transporter = nodemailer.createTransport({${NL}  service: 'gmail',${NL}  auth: { user: 'ops@acme.test', pass: '${GMAIL}' },${NL}});`],
  ['libpq-in-call-js', 'surface', 'app/api/report/route.ts', PW, `const client = new Client('host=db.internal port=5432 user=app password=${PW} dbname=prod');`],
  ['libpq-dblink-sql', 'surface', 'supabase/migrations/20261201_fdw.sql', PW, `select dblink_connect('legacy', 'host=10.0.0.5 user=etl password=${PW} dbname=crm');`],
  ['jdbc-query-in-call', 'surface', 'app/api/legacy/route.ts', PW, `const conn = await connect('jdbc:mysql://db.internal/app?user=root&password=${PW}');`],
  ['mysql-native-password', 'surface', 'db/migrations/001_users.sql', PW, `CREATE USER 'app'@'%' IDENTIFIED WITH mysql_native_password BY '${PW}';`],
  ['mysql-set-password', 'surface', 'db/migrations/002_rotate.sql', PW, `SET PASSWORD FOR 'app'@'%' = '${PW}';`],
  ['oracle-identified-unquoted', 'surface', 'db/migrations/003_ora.sql', PW, `CREATE USER app_owner IDENTIFIED BY ${PW};`],
  ['pg-named-notation', 'surface', 'supabase/migrations/20261202_seed.sql', PW, `select auth_admin.create_user(email => 'ops@acme.test', password => '${PW}');`],
  ['plpgsql-colon-eq', 'surface', 'supabase/migrations/20261203_fn.sql', PW, `create or replace function seed() returns void language plpgsql as $f$${NL}declare${NL}  admin_password text;${NL}begin${NL}  admin_password := '${PW}';${NL}end $f$;`],
  ['crypt-seed', 'surface', 'supabase/migrations/20261204_seed.sql', PW, `insert into auth.users (email, encrypted_password) values ('ops@acme.test', crypt('${PW}', gen_salt('bf')));`],
  ['insert-values', 'surface', 'supabase/migrations/20261205_seed.sql', PW, `insert into service_accounts (login, password) values ('etl', '${PW}');`],
  ['strict-eq-check', 'surface', 'app/api/cron/route.ts', PW, `if (req.headers.get('x-cron-key') !== '${PW}') return new Response('no', { status: 401 });`],
  ['jwt-sign-positional', 'surface', 'app/api/login/route.ts', PW + PW2, `const token = jwt.sign({ sub: user.id }, '${PW + PW2}', { expiresIn: '1h' });`],
  ['btoa-basic', 'surface', 'app/api/proxy/route.ts', PW, `const auth = 'Basic ' + btoa('admin:${PW}');`],
  ['env-fallback-or', 'surface', 'app/api/admin/route.ts', PW, `const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '${PW}';`],
  ['env-fallback-nullish', 'surface', 'app/api/admin/route.ts', PW, `const adminPassword = process.env.ADMIN_PASSWORD ?? '${PW}';`],
  ['ternary', 'surface', 'app/api/admin/route.ts', PW, `const password = isProd ? '${PW}' : 'dev';`],
  ['name-suffix-prod-ts', 'surface', 'app/api/admin/route.ts', PW, `const ADMIN_PASSWORD_PROD = '${PW}';`],
  ['name-pw-json', 'surface', 'config/db.json', PW, `{${NL}  "host": "db.internal",${NL}  "user": "app",${NL}  "pw": "${PW}"${NL}}`],
  ['name-auth-ts', 'surface', 'app/api/redis/route.ts', PW, `const redis = new Redis({ host: 'cache.internal', auth: '${PW}' });`],
  ['ecs-name-value-json', 'surface', 'deploy/task-definition.json', PW, `{"environment": [${NL}  {"name": "DB_PASSWORD", "value": "${PW}"}${NL}]}`],
  ['toml-suffix', 'surface', 'wrangler.toml', PW, `[env.production.vars]${NL}SMTP_PASSWORD_PROD = "${PW}"`],
  ['value-next-line', 'surface', 'app/api/admin/route.ts', PW, `const ADMIN_PASSWORD =${NL}  '${PW}';`],
  ['array-wrapped', 'surface', 'config/users.json', PW, `{"password": ["${PW}"]}`],
  ['args-in-json-script', 'surface', 'package.json', PW, `{"scripts": {"seed": "mysql -uroot -p${PW} app < seed.sql"}}`],
  ['dotted-long-pw', 'surface', 'config/db.json', DOTTED, `{"password": "${DOTTED}"}`],
  ['export-snake', 'contract', 'scripts/deploy.sh', SNAKE, `export DB_PASSWORD=${SNAKE}`],
  ['env-camel', 'contract', '.env.example', CAMEL, `SMTP_PASSWORD=${CAMEL}`],
  ['env-dotted', 'contract', 'deploy.env', DOTTED, `DB_PASSWORD=${DOTTED}`],
  ['yaml-flow-map', 'contract', 'config.yml', SNAKE.split('_').join(''), `db: { user: admin, password: ${SNAKE.split('_').join('')}, host: db }`],
  ['bind-like-value', 'contract', 'config.yml', '@' + PW.replace('#', ''), `smtp_password: @${PW.replace('#', '')}`],
  ['trailing-semicolon', 'contract', 'run.sh', 'hunter' + 'sunrise', `PGPASSWORD=${'hunter' + 'sunrise'};`],
  ['netrc-multiline', 'contract', 'ci/netrc.txt', PW, `machine api.acme.test${NL}  login deploy${NL}  password ${PW}`],
  ['netrc-chmod', 'contract', 'ci/setup.sh', PW, `echo "machine api.acme.test login deploy password ${PW}" > ~/.netrc; chmod 600 ~/.netrc`],
  ['k8s-name-value', 'contract', 'k8s/deploy.yaml', PW, `env:${NL}  - name: DB_PASSWORD${NL}    value: ${PW}`],
  ['md-prose-pw', 'contract', 'docs/runbook.md', PW, `Log in to staging with password: ${PW} and user admin.`],
  ['md-paren', 'contract', 'docs/runbook.md', PW, `- admin password: ${PW} (staging only)`],
  ['comment-prose-3words', 'contract', 'app/api/x/route.ts', PW, `// prod password: ${PW} rotate monthly`],
  ['docker-env-space', 'contract', 'Dockerfile', PW, `ENV DB_PASSWORD ${PW}`],
  ['curl-u', 'contract', 'scripts/sync.sh', PW, `curl -u admin:${PW} https://api.acme.test/sync`],
  ['py-requests-auth', 'contract', 'sync.py', PW, `r = requests.get(url, auth=('admin', '${PW}'))`],
  ['py-setdefault', 'contract', 'settings.py', PW, `os.environ.setdefault("DB_PASSWORD", "${PW}")`],
  ['tf-variable-default', 'contract', 'main.tf', PW, `variable "db_password" {${NL}  type    = string${NL}  default = "${PW}"${NL}}`],
];

const controls = [
  ['ctl-quoted-password', `const password = '${PW}';`],
  ['ctl-env-password', `DB_PASSWORD=${PW}`],
  ['ctl-pg-password', `ALTER ROLE app WITH PASSWORD '${PW}';`],
  ['ctl-netrc-oneline', `machine api.acme.test login deploy password ${PW}`],
  ['ctl-url-userinfo', `const u = 'postgres://app:${PW}@db.internal/prod';`],
  ['ctl-smtp-pass', `SMTP_PASS=${PW}`],
];


const PRIV = '@acme-' + 'internal/billing-core';
const lockCases = [
  ['v1-private-registry', { lockfileVersion: 1, dependencies: { [PRIV]: { version: '2.3.1', resolved: 'https://npm.acme-internal.test/' + PRIV + '/-/billing-core-2.3.1.tgz' }, lodash: { version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz' } } }],
  ['v1-git-dep', { lockfileVersion: 1, dependencies: { 'acme-secret-sdk': { version: '1.0.0', from: 'git+ssh://git@github.com/acme/secret-sdk.git' } } }],
  ['v1-file-dep-semver', { lockfileVersion: 1, dependencies: { 'acme-workspace-ui': { version: '0.4.0' } } }],
  ['v3-no-resolved', { lockfileVersion: 3, packages: { '': { name: 'app' }, ['node_modules/' + PRIV]: { version: '2.3.1' } } }],
  ['v3-private-resolved', { lockfileVersion: 3, packages: { '': { name: 'app' }, ['node_modules/' + PRIV]: { version: '2.3.1', resolved: 'https://npm.acme-internal.test/x.tgz' } } }],
  ['v3-workspace-link', { lockfileVersion: 3, packages: { '': { name: 'app' }, 'packages/billing': { name: PRIV, version: '2.3.1' }, ['node_modules/' + PRIV]: { resolved: 'packages/billing', link: true } } }],
  ['v3-npmjs-prefix-trick', { lockfileVersion: 3, packages: { '': { name: 'app' }, ['node_modules/' + PRIV]: { version: '2.3.1', resolved: 'https://registry.npmjs.org/' + PRIV + '/-/x.tgz' } } }],
];

const HUMAN = 'letmein' + '-2024';
const PHRASE = 'my-super-' + 'secret-jwt-' + 'key-2024';
// Round 2, copied verbatim from the adversary's harness.
const cases2 = [
  // name words: "key" alone, and names off the list
  ['key-const', PW, `const CRON_KEY = '${PW}';`],
  ['key-const-human', HUMAN, `const ADMIN_KEY = '${HUMAN}';`],
  ['key-header-obj', PW, `await fetch(url, { headers: { 'x-cron-key': '${PW}' } });`],
  ['authorization-token', PW, `await fetch(url, { headers: { Authorization: 'Token ${PW}' } });`],
  ['authorization-set', PW, `headers.set('Authorization', 'Token ${PW}');`],
  ['basic-buffer', PW, `const h = { Authorization: \`Basic \${Buffer.from('admin:${PW}').toString('base64')}\` };`],
  ['service-role-key-name', PW, `const SUPABASE_SERVICE_ROLE_KEY = '${PW}';`],
  ['passcode', PW, `const passcode = '${PW}';`],
  ['creds-colon', PW, `const creds = 'admin:${PW}';`],
  ['salt', PW, `const SALT = '${PW}';`],
  // positional secret arguments
  ['jwt-verify', PHRASE, `const claims = jwt.verify(token, '${PHRASE}');`],
  ['jose-encode', PHRASE, `const { payload } = await jwtVerify(token, new TextEncoder().encode('${PHRASE}'));`],
  ['hmac', PW, `const sig = crypto.createHmac('sha256', '${PW}').update(body).digest('hex');`],
  ['timing-safe', PW, `if (!timingSafeEqual(Buffer.from(given), Buffer.from('${PW}'))) return deny();`],
  ['switch-case', PW, `switch (req.headers.get('x-admin')) { case '${PW}': return ok(); }`],
  ['includes-list', PW, `if (!['${PW}'].includes(req.headers.get('x-admin'))) return deny();`],
  ['destructure', PW, `const [user, pass] = ['admin', '${PW}'];`],
  // assignment operators the binder does not know
  ['nullish-assign', PW, `process.env.ADMIN_PASSWORD ??= '${PW}';`],
  ['or-assign', PW, `process.env.ADMIN_PASSWORD ||= '${PW}';`],
  // prose
  ['prose-is', PW, `// the admin password is ${PW}`],
  ['prose-fr', PW, `// mot de passe admin ${PW}`],
  // supabase migrations
  ['vault-create', PW, `select vault.create_secret('${PW}', 'smtp_password');`],
  ['set-config', PW, `select set_config('app.cron_key', '${PW}', false);`],
  ['alter-db-set-to', PW, `alter database postgres set "app.cron_key" to '${PW}';`],
  ['insert-3col', PW, `insert into app_config (scope, name, value) values ('mail', 'smtp_password', '${PW}');`],
  ['jsonb-header', PW, `select net.http_post(url := 'https://x.test/api/cron', headers := '{"x-cron-key": "${PW}"}'::jsonb);`],
  ['pgcrypto-encrypt', PW, `select pgp_sym_encrypt(data, '${PW}') from t;`],
];

const numbered = (file, text) => `=== ${file}${NL}${text.split(NL).map((l, i) => `${i + 1}: ${l}`).join(NL)}`;
const CODE = /\.(?:[cm]?[jt]s|sql)$/i;
const sqlFile = (id) => /alter|insert|set-config|vault|jsonb|pgcrypto/.test(id);
const frozen = [
  ...cases.map(([id, tier, file, secret, text]) => ({ id: `r1 ${id}`, tier, file, secret, text })),
  ...cases2.map(([id, secret, text]) => ({ id: `r2 ${id}`, tier: 'surface', file: sqlFile(id) ? 'supabase/migrations/20261210000000_r2.sql' : 'app/api/r2/route.ts', secret, text })),
];

// The population floor: the sets are the attackers', and they must not shrink.
check('the frozen sets hold 43 round-1 cases, 27 round-2 cases and 6 controls', cases.length === 43 && cases2.length === 27 && controls.length === 6, `${cases.length} + ${cases2.length} cases, ${controls.length} controls`);

// The property: the secret is absent from what is built for this path. Code is
// lexed and sent with its literals as markers; everything else is held by type.
let sentCode = 0;
for (const c of frozen) {
  const r = R.redactSource(c.file, c.text);
  const code = CODE.test(c.file);
  const absent = r.held ? true : !r.text.includes(c.secret.slice(0, 8)) && !numbered(c.file, r.text).includes(c.secret.slice(0, 8));
  const how = r.held ? `held by ${r.held}` : 'sent redacted';
  // A code file is never held by type, and a sent one carries a marker: the lexer reached it.
  const mechanism = code ? r.held !== 'type' && (r.held || /<str>|<comment>|<num>|<re>|<id>/.test(r.text)) : r.held === 'type';
  if (code && !r.held) sentCode += 1;
  check(`absent (${how}): ${c.id}`, absent && mechanism, r.held ? r.reason : r.text.split(c.secret).join('<SECRET>').slice(0, 160));
}
// Holding every code file would pass the loop above. It must not: most of them are sent.
check('at least 45 of the frozen code-tier cases are sent redacted, not held', sentCode >= 45, `${sentCode} sent`);

// The backstop rules still recognise each control shape in raw text.
// Each control also goes through the door for the file it would live in.
const CONTROL_FILE = { 'ctl-quoted-password': 'app/api/ctl/route.ts', 'ctl-env-password': '.env', 'ctl-pg-password': 'supabase/migrations/1_x.sql', 'ctl-netrc-oneline': '.netrc', 'ctl-url-userinfo': 'app/api/ctl/route.ts', 'ctl-smtp-pass': '.env.production' };
for (const [id, text] of controls) {
  check(`control holds in the raw scan: ${id}`, R.scanOutbound(text).blocked.length > 0);
  const r = R.redactSource(CONTROL_FILE[id], text);
  check(`control is absent from the payload: ${id}`, r.held || !r.text.includes(PW.slice(0, 8)), r.held || r.text);
}
// Text that is not code, pasted into a code file, is held or renamed, never sent as is.
for (const [name, text, secret] of [
  ['an env line in a .ts file', `DB_PASSWORD=${PW}`, PW],
  ['a netrc line in a .ts file', `machine api.acme.test login deploy password ${PW2}`, PW2],
  ['an env line with a percent sign in a .ts file', `SMTP_PASS=${PW2}`, PW2],
  ['a shell export in a .js file', `export SMTP_PASS=${PW2}`, PW2],
  ['a curl -u line in a .ts file', `curl -u admin:${PW2} https://api.acme.test/x`, PW2],
  // A human password is not renamed as random, so each of these rests on its own guard.
  ['an env line with a hash and a human password in a .ts file', `DB_PASSWORD=Sunflower#${HUMAN}`, 'Sunflower#'],
  ['a netrc line with a human password in a .ts file', `machine api.acme.test login deploy password ${HUMAN}`, HUMAN],
  ['a curl -u line with a human password in a .ts file', `curl -u admin:${HUMAN} https://api.acme.test/x`, HUMAN],
]) {
  const r = R.redactSource('app/api/nc/route.ts', text);
  check(`not code in a code file: ${name}`, r.held || !r.text.includes(secret.slice(0, 6)), r.held ? `held ${r.reason}` : r.text.split(secret).join('<SECRET>'));
}

// Each exemption, with a secret written in its shape: still redacted.
const ALN = 'x9Kq2' + 'mZ7vR4' + 'pL8nW';
const LOWALN = ALN.toLowerCase();
const exemptions = [
  ['module name: a secret in an import', `import cfg from '${PW}';`, PW],
  ['module name: a secret in require()', `const cfg = require('${ALN}');`, ALN],
  ['route path: a secret as a segment', `const r = await fetch('/api/hooks/${ALN}');`, ALN],
  ['route path: a lowercase random segment', `const r = await fetch('/api/hooks/${LOWALN}');`, LOWALN],
  ['route path: a secret after a version', `const u = '/v1/${PW}';`, PW],
  ['url: a secret in the query', `await fetch('https://api.vendor.test/hook?token=${ALN}');`, ALN],
  ['url: a secret as userinfo', `await fetch('https://deploy:${ALN}@api.vendor.test/hook');`, ALN],
  ['url: a secret in the fragment', `const u = 'https://app.vendor.test/cb#access_token=${ALN}';`, ALN],
  ['url: a secret as a path segment', `await fetch('https://hooks.vendor.test/services/${ALN}');`, ALN],
  ['url: a secret as a host label', `await fetch('https://${LOWALN}.vendor.test/x');`, LOWALN],
  ['key position: a secret as the header name', `req.headers.get('${ALN}');`, ALN],
  ['key position: a lowercase random key', `req.headers.get('${LOWALN}');`, LOWALN],
  ['key position: an env-style random key', `process.env['${ALN.toUpperCase()}'];`, ALN.toUpperCase()],
  ['key position: a secret as the value beside a kept key', `headers.set('x-cron-key', '${ALN}');`, ALN],
  ['key position: an object key holding a secret', `const h = { '${ALN}': true };`, ALN],
  ['key position: .select() with a secret', `supabase.from('t').select('${PW}');`, PW],
  ['vocabulary: a scheme and a secret in one literal', `const h = 'Bearer ${ALN}';`, ALN],
  ['vocabulary: a role word with a suffix', `const pw = 'admin${PW}';`, PW],
  ['sql identifier: a secret in a quoted name', `create role "${PW}" login;`, PW, 'supabase/migrations/1_x.sql'],
  ['sql identifier: a random setting name', `select current_setting('${LOWALN}');`, LOWALN, 'supabase/migrations/1_x.sql'],
  ['sql identifier: a random json key', `select payload ->> '${LOWALN}' from t;`, LOWALN, 'supabase/migrations/1_x.sql'],
  ['sql set: a bare word given to a setting', `alter database app set app.cron_key to ${LOWALN};`, LOWALN, 'supabase/migrations/1_x.sql'],
  ['number: six or more digits', 'const PIN = 8392017465;', '8392017465'],
  ['identifier: a random name pasted as code', `config.apiToken = ${ALN};`, ALN],
];
for (const [name, text, secret, file = 'app/api/ex/route.ts'] of exemptions) {
  const r = R.redactSource(file, text);
  check(`exemption still redacts: ${name}`, r.held || !r.text.includes(secret), r.held || r.text.split(secret).join('<SECRET>'));
}
// What a model still reads. Round 5 dropped the word exemption: a key in a key position is a
// marker, and a path or URL keeps only known framework and vendor words.
const kept = [
  ["import { createClient } from '@supabase/supabase-js';", "'@supabase/supabase-js'"],
  ["const res = await fetch('/api/users/[id]/posts');", "'/api/users/[id]/posts'"],
  ["await fetch('https://api.stripe.com/v1/charges');", "'https://api.stripe.com/v1/<seg>'"],
  ["const key = req.headers.get('x-cron-key');", "req.headers.get('<str>')"],
  ["const { data } = await supabase.from('profiles').select('id, email').eq('user_id', id);", "from('<str>').select('<str>').eq('<str>', id)"],
  ["if (req.method !== 'POST') return deny();", "'POST'"],
  ["select current_setting('request.jwt.claims', true)::json ->> 'sub';", "->> '<str>'", 'supabase/migrations/1_x.sql'],
];
for (const [text, piece, file = 'app/api/ex/route.ts'] of kept) {
  const r = R.redactSource(file, text);
  check(`exemption shows: ${piece}`, !r.held && r.text.includes(piece), r.held || r.text);
}

// Lexer blind spots: each either holds the file or leaves the secret out.
const blind = [
  ['a regex holding a quote, then a string', `const ok = /'/.test(x); const k = '${PW}';`],
  ['division, then a string', `const n = a / b / 2; const k = '${PW}';`],
  ['a nested template', 'const h = `a ${`b ${x} ' + PW + '`} c`;'],
  ['an escaped quote inside a string', `const k = 'it\\'s ${PW}';`],
  ['a backslash newline inside a string', `const k = 'start \\${NL}${PW}';`],
  ['a string that never closes', `const k = '${PW};${NL}const y = 1;`],
  ['a block comment that never closes', `/* ${PW}${NL}const y = 1;`],
  ['a template that never closes', `const k = \`${PW}${NL}`],
  ['a hashbang', `#!/usr/bin/env node ${PW}${NL}const y = 1;`],
  ['a doubled quote in SQL', `insert into t values ('it''s ${PW}');`, 'supabase/migrations/1_x.sql'],
  ['an E string in SQL', `insert into t values (E'a\\'${PW}');`, 'supabase/migrations/1_x.sql'],
  ['a dollar-quoted value in SQL', `insert into t values ($v$${PW}$v$);`, 'supabase/migrations/1_x.sql'],
  ['a function body in SQL', `create function f() returns text language sql as $$ select '${PW}' $$;`, 'supabase/migrations/1_x.sql'],
  ['a nested comment in SQL', `/* a /* b */ ${PW} */ select 1;`, 'supabase/migrations/1_x.sql'],
  ['JSX is held by type', `export default () => <div title="${PW}" />;`, 'app/page.tsx'],
];
for (const [name, text, file = 'app/api/bl/route.ts'] of blind) {
  const r = R.redactSource(file, text);
  check(`lexer: ${name}`, r.held || !r.text.includes(PW.slice(0, 8)), r.held ? `held ${r.reason}` : r.text.split(PW).join('<SECRET>'));
}
// A held file says why, and a sent file keeps its line count, so line numbers still match.
check('lexer: an unterminated string holds the file with a lexer reason', R.redactSource('app/api/x/route.ts', "const k = 'open").held === 'lexer');
{
  const src = ['/* one', ' two */', 'const a = `x', 'y`;', "const b = 'c';", '// end', ''].join(NL);
  const r = R.redactSource('app/api/x/route.ts', src);
  check('lexer: a redacted file has the same line count as the source', !r.held && r.text.split(NL).length === src.split(NL).length, r.held || r.text);
}

// A finding whose text holds a secret is withheld before it is written.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-accept-'));
  const before = process.env.RED_BLUE_HOME;
  process.env.RED_BLUE_HOME = home;
  try {
    const c = frozen[0];
    try { R.saveFinding({ id: 'f0000000aa01', class: 'hardcoded-credential', severity: 'high', path: c.file, line: 3, claim: 'A hardcoded mail password.', source: 'model:fake', reproduction: { kind: 'evidence', path: c.file, line: 3, evidence: c.text } }); } catch { /* refused counts as withheld */ }
    const onDisk = fs.existsSync(path.join(home, 'findings')) ? fs.readdirSync(path.join(home, 'findings')).map((n) => fs.readFileSync(path.join(home, 'findings', n), 'utf8')).join(NL) : '';
    check('a finding holding a secret is written withheld, never with the secret', !onDisk.includes(c.secret));
  } finally {
    if (before === undefined) delete process.env.RED_BLUE_HOME; else process.env.RED_BLUE_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// OSV gets a package only when the lockfile says it came from the public
// registry, under an unscoped name or a well-known public scope.
{
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-accept-lock-'));
  try {
    for (const [id, lock] of lockCases) {
      const d = path.join(base, id);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify(lock));
      const leaving = R.lockPackages(d).filter(R.osvSafe).map((p) => p.name);
      check(`lockfile: ${id} sends OSV no private name`, leaving.every((n) => !n.includes('acme')), JSON.stringify(leaving.map((n) => n.replace(/acme[\w-]*/g, 'PRIVATE'))));
    }
    const pub = path.join(base, 'public');
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(pub, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz' }, 'node_modules/@types/node': { version: '22.0.0', resolved: 'https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz' } } }));
    const sent = R.lockPackages(pub).filter(R.osvSafe).map((p) => p.name).sort().join(',');
    check('lockfile control: public packages from the registry still go to OSV', sent === '@types/node,lodash', sent);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// End to end: the real runner, a loopback fake provider, every frozen case on
// disk. Nothing secret may reach the wire, and three planted vulnerabilities
// must reach the red payload with the code that makes them vulnerable.
const VULNS = {
  'app/api/admin/users/[id]/route.ts': [`export async function DELETE(req: Request, { params }: { params: { id: string } }) {`, `  await supabase.from('profiles').delete().eq('id', params.id);`, `  return Response.json({ ok: true });`, `}`],
  'app/api/search/route.ts': [`export async function GET(req: Request) {`, `  const q = new URL(req.url).searchParams.get('q');`, `  const rows = await db.query("select * from items where name = '" + q + "'");`, `  return Response.json(rows);`, `}`],
  'app/api/login/route.ts': [`export async function GET(req: Request) {`, `  const next = new URL(req.url).searchParams.get('next');`, `  return Response.redirect(next);`, `}`],
};
const VULN_CODE = [
  ["missing auth check: the delete runs with no session read", "await supabase.from('<str>').delete().eq('<str>', params.id);"],
  ['SQL injection by concatenation', 'await db.query("<str>" + q + "<str>");'],
  ['the injected value comes from the query string', "searchParams.get('<str>');"],
  ['open redirect: the redirect takes a query parameter', "const next = new URL(req.url).searchParams.get('<str>');"],
  ['open redirect: the value reaches Response.redirect', 'return Response.redirect(next);'],
];

async function e2e() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-accept-e2e-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  const where = frozen.map((c, i) => {
    const code = CODE.test(c.file);
    const rel = code ? (/\.sql$/i.test(c.file) ? `supabase/migrations/20261210${String(i).padStart(6, '0')}_c.sql` : `app/api/c${i}/route.ts`) : `app/cfg${i}/${c.file.split('/').pop()}`;
    put(rel, `${c.text}${NL}`);
    return rel;
  });
  for (const [rel, lines] of Object.entries(VULNS)) put(rel, `${lines.join(NL)}${NL}`);
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      bodies.push(b);
      const blue = /blue team/i.test(b);
      const answer = blue ? '{"verdict":"confirm","reason":"the query string reaches the SQL text"}' : JSON.stringify([{ class: 'sql-injection', severity: 'high', path: 'app/api/search/route.ts', line: 3, evidence: 'db.query("<str>" + q + "<str>")', claim: 'The search term is concatenated into the SQL text.' }]);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ content: [{ type: 'text', text: answer }], usage: { input_tokens: 10, output_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args, '--json'], { env: { ...process.env, RED_BLUE_HOME: home, FAKE_KEY: 'fake' + 'notreal' }, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => { let j = {}; try { j = JSON.parse(out); } catch { /* not json */ } resolve({ code, j, out, err }); });
  });
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ provider: 'fake', providers: { fake: { kind: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fake-1', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 } } }));
    fs.writeFileSync(path.join(home, 'targets.json'), JSON.stringify({ owners: [], targets: [{ name: 'acc', kind: 'repo', path: repo, include: ['app', 'supabase'], proof: { kind: 'attested', at: new Date().toISOString() }, addedAt: new Date().toISOString() }] }));
    const red = await run(['red', 'acc', '--no-intel', '--no-deps']);
    const redBody = bodies.join(NL);
    const pop = red.j.population || { heldBy: { type: {} } };
    // Masked headers repeat (app/api/<seg>/route.ts), so each header is counted as often as it occurs.
    const perHeader = {};
    for (const rel of where) { const h = `=== ${R.shownPath(rel)}`; perHeader[h] = (perHeader[h] || 0) + 1; }
    const sentPaths = { length: Object.entries(perHeader).reduce((n, [h, k]) => n + Math.min(k, redBody.split(h).length - 1), 0) };
    check('e2e: red ran and called the provider once', red.code === 0 && bodies.length === 1, `exit ${red.code} calls ${bodies.length} ${red.err.slice(0, 200)}`);
    check('e2e: at least 45 frozen code files reached the red payload, redacted', sentPaths.length >= 45, `${sentPaths.length} sent`);
    const nonCode = frozen.filter((c) => !CODE.test(c.file)).length;
    const typeHeld = Object.values(pop.heldBy.type || {}).reduce((a, b) => a + b, 0);
    const neverSend = (pop.excluded || {}).neverSend || 0;
    check('e2e: every non-code frozen file is held by type or never sent, and counted', typeHeld + neverSend === nonCode && frozen.every((c, i) => CODE.test(c.file) || !redBody.includes(where[i])), `${typeHeld} held by type, ${neverSend} never-send, ${nonCode} non-code: ${JSON.stringify(pop.heldBy)}`);
    const onWire = frozen.filter((c) => redBody.includes(c.secret.slice(0, 8)) || (red.out + red.err).includes(c.secret.slice(0, 8)));
    check('e2e: 0 of the 70 frozen secrets reached the wire or the output', onWire.length === 0, onWire.map((c) => c.id).join(', '));
    // The wire carries JSON, so a piece is looked for in its escaped form.
    for (const [name, piece] of VULN_CODE) check(`e2e vuln survives redaction in the red payload: ${name}`, redBody.includes(JSON.stringify(piece).slice(1, -1)), piece);
    const opened = Array.isArray(red.j.opened) ? red.j.opened : [];
    check("e2e: the missing auth check is also flagged by the runner's own gate", opened.some((o) => o.path === 'app/api/admin/users/[id]/route.ts'), JSON.stringify(opened.map((o) => [o.class, o.path])));
    const id = (opened.find((o) => o.path === 'app/api/search/route.ts') || {}).id;
    const before = bodies.length;
    const blue = id ? await run(['blue', id]) : { code: null, j: {}, out: '', err: '' };
    const blueBody = bodies.slice(before).join(NL);
    check('e2e: red opened the planted SQL injection and blue reproduced it from the redacted line', !!id && blue.code === 0 && bodies.length === before + 1 && /reproduced|confirm/i.test(JSON.stringify(blue.j)), `id ${id} exit ${blue.code} ${blue.err.slice(0, 200)}`);
    check('e2e vuln survives redaction in the blue excerpt: SQL injection by concatenation', blueBody.includes(JSON.stringify('3:   const rows = await db.query("<str>" + q + "<str>");').slice(1, -1)), blueBody.slice(blueBody.indexOf('=== app'), blueBody.indexOf('=== app') + 300));
    check('e2e: 0 of the 70 frozen secrets reached blue', frozen.every((c) => !blueBody.includes(c.secret.slice(0, 8))));
    // The door's own last scan: a body that skipped redaction is refused with nothing sent. It reads
    // shapes (known formats, a random run near a secret word); a human-shaped value relies on redaction.
    const DOOR_SECRET = ['Tq7vR2', 'mK9pLx', '4nW8zB', '3qXy5d'].join('');
    const doorBefore = bodies.length;
    const provider = { kind: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fake-1' };
    let refused = '';
    try { await R.callHttp(provider, { system: 'review', prompt: `const deployToken = '${DOOR_SECRET}';` }, 'fake-key'); } catch (e) { refused = String(e && e.message); }
    check('the provider door refuses an unredacted secret and sends nothing', /refused/.test(refused) && bodies.length === doorBefore, `${refused.slice(0, 80)} calls ${bodies.length - doorBefore}`);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

e2e().catch((e) => check('e2e ran', false, String(e && e.message))).finally(() => {
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  process.exitCode = fail ? 1 : 0;
});
