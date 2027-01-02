/**
 * Database access: who may use which database, as access.yml says.
 * See docs/guides/database-access.md.
 *
 *   npm run db-access -- status            what the server has, and how it differs from the file
 *   npm run db-access -- apply             show the differences, ask, then make the server match
 *   npm run db-access -- rotate <login>    a new password, without an interruption
 *   npm run db-access -- lock <login>      emergency: refuse a login and end its connections, at once
 *   npm run db-access -- unlock <login>    take a lock back
 *
 * DB_ADMIN_URL is the direct connection of a role that can create roles. This command
 * does not read .env, so that the admin connection does not end up in one.
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline/promises';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { withClient } from '@opencouncil/seed-pipeline/catalog';
import { formatError } from '@opencouncil/seed-pipeline/errors';
import { type Access, logins, pair, readAccess } from './access';
import { AppPlatform } from './app-platform';
import { type Delivery, rotate } from './rotate';
import { applyDifferences, assertDatabases, closeLogin, databaseUrl, declaredNames, type Difference, isProviderRole, ldap2pg, type LoginState, objectDifferences, openLoginAgain, readLogins } from './server';

const print = (line = '') => console.log(line);

function adminUrl(): string {
    const url = process.env.DB_ADMIN_URL;
    if (!url) throw new Error('set DB_ADMIN_URL to the direct connection of a role that can create roles');
    if (!/^postgres(ql)?:\/\//.test(url) || !URL.canParse(url)) throw new Error('DB_ADMIN_URL is not a postgresql:// URL, or a special character in it needs percent-encoding');
    return url;
}

type Plan = { roles: string[]; objects: { database: string; owner: string; differences: Difference[] }[] };

async function plan(url: string, access: Access): Promise<Plan> {
    await withClient(url, (client) => assertDatabases(client, access));
    const roles = await ldap2pg(url, access, false);
    const objects = [];
    for (const [database, d] of Object.entries(access.databases)) {
        objects.push({ database, owner: d.owner, differences: await withClient(databaseUrl(url, database), (client) => objectDifferences(client, d)) });
    }
    return { roles, objects };
}

const size = (p: Plan) => p.roles.length + p.objects.reduce((n, o) => n + o.differences.length, 0);

function printPlan(p: Plan): void {
    if (size(p) === 0) return print('The server matches the file.');
    print(`${size(p)} differences from the file:`);
    for (const line of p.roles) print(`  ${line}`);
    for (const { database, owner, differences } of p.objects) {
        const moves = differences.filter((d) => d.sql.startsWith('ALTER'));
        // The first time this is every table, so the long list becomes one line.
        if (moves.length > 20) print(`  ${database}: ${moves.length} tables, views, types, and routines do not belong to ${owner}`);
        for (const d of differences) if (!(moves.length > 20 && moves.includes(d))) print(`  ${database}: ${d.text}`);
    }
}

function describe(s: LoginState): string {
    const state = s.enabled ? 'open' : s.lockedAt ? `locked ${s.lockedAt.toISOString().slice(0, 16).replace('T', ' ')}` : 'never used';
    return `${s.name.padEnd(28)} ${state.padEnd(24)} ${String(s.sessions).padStart(3)} connections${s.powers.length ? `  ${s.powers.join(', ')}` : ''}`;
}

async function status(url: string, access: Access): Promise<number> {
    const states = await withClient(url, readLogins);
    for (const login of logins(access)) {
        print(`${login.database} / ${login.name} (acts as ${login.owner}${login.app ? `, used by the app ${login.app}` : ''})`);
        for (const name of pair(login.name)) {
            const state = states.find((s) => s.name === name);
            print(`  ${state ? describe(state) : `${name.padEnd(28)} not created yet`}`);
        }
    }
    const declared = declaredNames(access);
    const others = states.filter((s) => !declared.has(s.name) && !isProviderRole(s.name) && (s.enabled || s.lockedAt));
    print('\nLogins that the file does not name:');
    for (const s of others) print(`  ${describe(s)}\n    may connect to: ${s.databases.join(', ') || 'nothing'}`);
    print();
    const p = await plan(url, access);
    printPlan(p);
    return size(p);
}

async function confirm(question: string): Promise<boolean> {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        // Without a person at the keyboard the input ends, and the question would never get an answer.
        const ended = new Promise<string>((resolve) => prompt.once('close', () => resolve('')));
        return (await Promise.race([prompt.question(`${question} Type yes: `), ended])).trim() === 'yes';
    } finally {
        prompt.close();
    }
}

async function apply(url: string, access: Access, yes: boolean): Promise<void> {
    const before = await plan(url, access);
    printPlan(before);
    if (size(before) === 0) return;
    if (!yes && !(await confirm('Make the server match the file?'))) return print('\nNothing changed.');
    await ldap2pg(url, access, true);
    for (const [database, d] of Object.entries(access.databases)) {
        await withClient(databaseUrl(url, database), async (client) =>
            applyDifferences(client, d.owner, await objectDifferences(client, d)));
    }
    const after = await plan(url, access);
    print(`\nApplied. ${size(after) === 0 ? 'The server matches the file.' : ''}`);
    if (size(after) > 0) {
        printPlan(after);
        throw new Error('the server still differs from the file');
    }
}

/** A person's login has no app: the connection goes into a file that only this user can read. */
function toFile(file: string): Delivery {
    return {
        check: async () => {
            if (fs.existsSync(file)) throw new Error(`${file} exists: name a new file`);
            fs.accessSync(path.dirname(path.resolve(file)), fs.constants.W_OK);
        },
        deliver: async (urls) => {
            fs.writeFileSync(file, Object.entries(urls).map(([key, url]) => `${key}="${url}"\n`).join(''), { mode: 0o600, flag: 'wx' });
            print(`saved the connection in ${file}`);
        },
        keepsConnections: false,
    };
}

function toApp(app: string, keys: string[], context: string | undefined): Delivery {
    const platform = new AppPlatform(context);
    return { check: () => platform.assertReady(app, keys), deliver: (urls) => platform.deliver(app, urls), keepsConnections: true };
}

/** One login of the server, or both behind a login of the file. */
function namesBehind(access: Access, name: string): string[] {
    return logins(access).some((login) => login.name === name) ? pair(name) : [name];
}

async function lock(url: string, access: Access, name: string): Promise<void> {
    await withClient(url, async (client) => {
        const admin = (await client.query<{ name: string }>('SELECT current_user AS name')).rows[0].name;
        const states = await readLogins(client);
        for (const login of namesBehind(access, name)) {
            if (login === admin) throw new Error(`${login} is the admin that runs this command: change its password in the control panel of the server`);
            const state = states.find((s) => s.name === login);
            if (!state) throw new Error(`the server has no login ${login}`);
            if (!state.enabled) {
                print(`${login} was locked already`);
                continue;
            }
            print(`locked ${login} and ended its ${await closeLogin(client, login, { forgetPassword: false })} connections`);
        }
    });
}

const argument = { type: 'string', demandOption: true } as const;

yargs(hideBin(process.argv))
    .scriptName('db-access')
    .option('file', { type: 'string', default: path.join(__dirname, 'access.yml'), defaultDescription: 'scripts/db-access/access.yml', describe: 'The access file' })
    .command('status', 'Every login, its open connections, and how the server differs from the file', (y) => y.option('check', { type: 'boolean', default: false, describe: 'Exit 1 when the server differs' }),
        async (argv) => {
            const differences = await status(adminUrl(), readAccess(argv.file));
            if (argv.check && differences > 0) process.exitCode = 1;
        })
    .command('apply', 'Show the differences, ask, then make the server match the file', (y) => y.option('yes', { type: 'boolean', default: false, describe: 'Do not ask' }),
        async (argv) => apply(adminUrl(), readAccess(argv.file), argv.yes))
    .command('rotate <login>', 'Give a login of the file a new password without an interruption', (y) => y.positional('login', { ...argument, describe: 'A login of the access file' })
        .option('save', { type: 'string', describe: 'For a login without an app: the new file that gets the connection' })
        .option('in-use', { type: 'string', describe: 'After an interrupted run: the one of the two logins that is in use' })
        .option('doctl-context', { type: 'string', default: process.env.DOCTL_CONTEXT, defaultDescription: 'DOCTL_CONTEXT, then the current one', describe: 'The doctl account that owns the app' }),
        async (argv) => {
            const login = logins(readAccess(argv.file)).find((l) => l.name === argv.login);
            if (!login) throw new Error(`the access file has no login ${argv.login}`);
            if (login.app && argv.save) throw new Error(`${login.name} belongs to the app ${login.app}, which gets the connection: leave out --save`);
            if (!login.app && !argv.save) throw new Error(`${login.name} has no app: say where the connection goes with --save <file>`);
            const delivery = login.app ? toApp(login.app, Object.keys(login.settings), argv.doctlContext) : toFile(argv.save!);
            await rotate({ adminUrl: adminUrl(), login, delivery, inUse: argv.inUse, log: print });
        })
    .command('lock <login>', 'Refuse a login and end its connections, at once', (y) => y.positional('login', { ...argument, describe: 'A login of the access file, or any login of the server' }),
        async (argv) => lock(adminUrl(), readAccess(argv.file), argv.login))
    .command('unlock <login>', 'Open one login of the server again, with the password that it had', (y) => y.positional('login', { ...argument, describe: 'The exact name on the server' }),
        async (argv) => {
            await withClient(adminUrl(), (client) => openLoginAgain(client, argv.login));
            print(`${argv.login} can sign in again`);
        })
    .demandCommand(1)
    .strict()
    .fail((message, error) => {
        console.error(error ? formatError(error) : message);
        process.exit(1);
    })
    .parse();
