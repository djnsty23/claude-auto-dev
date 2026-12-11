#!/usr/bin/env node
// Frozen acceptance set for the red-blue runner's outbound scan, from the
// first adversarial round against it. Every case is a secret written the way
// real code writes it; each must hold (the scan blocks it) in its raw form and
// in the numbered form the red prompt uses. Lockfile cases must send OSV only
// public names on the public registry. Secrets are assembled from parts at
// run time, so this file holds none.
// Run: node tooling/test-red-blue-acceptance.js   Exits 1 on any failure.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require(path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js'));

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

const numbered = (file, text) => `=== ${file}${NL}${text.split(NL).map((l, i) => `${i + 1}: ${l}`).join(NL)}`;
const rules = (r) => r.blocked.map((b) => b.rule).join(',');

// The population floor: the set is the attacker's, and it must not shrink.
check('the frozen set holds the 43 round-1 cases and 6 controls', cases.length === 43 && controls.length === 6, `${cases.length} cases, ${controls.length} controls`);

for (const [id, tier, file, secret, text] of cases) {
  const raw = R.scanOutbound(text);
  const num = R.scanOutbound(numbered(file, text));
  check(`hold (${tier}): ${id}`, raw.blocked.length > 0 && num.blocked.length > 0 && !raw.text.includes(secret.slice(0, 8)), `raw [${rules(raw)}] numbered [${rules(num)}]`);
}
for (const [id, text] of controls) {
  check(`control holds: ${id}`, R.scanOutbound(text).blocked.length > 0);
}

// A finding whose text holds a secret is withheld before it is written.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-accept-'));
  const before = process.env.RED_BLUE_HOME;
  process.env.RED_BLUE_HOME = home;
  try {
    const [, , file, secret, text] = cases[0];
    let saved = null;
    try { saved = R.saveFinding({ id: 'f0000000aa01', class: 'hardcoded-credential', severity: 'high', path: file, line: 3, claim: 'A hardcoded mail password.', source: 'model:fake', reproduction: { kind: 'evidence', path: file, line: 3, evidence: text } }); } catch { saved = null; }
    const onDisk = fs.existsSync(path.join(home, 'findings')) ? fs.readdirSync(path.join(home, 'findings')).map((n) => fs.readFileSync(path.join(home, 'findings', n), 'utf8')).join('\n') : '';
    check('a finding holding a secret is written withheld, never with the secret', !onDisk.includes(secret), saved ? 'saved' : 'refused');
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

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exitCode = fail ? 1 : 0;
