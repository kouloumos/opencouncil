import { execSync, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Client } from 'pg'
import { binary } from '@opencouncil/seed-pipeline/process'
import { startTransientPostgres, type TransientPostgres } from '@opencouncil/seed-pipeline/transient-postgres'

function onPath(tool: string): boolean {
    try {
        execSync(`command -v ${tool}`, { stdio: 'ignore' })
        return true
    } catch {
        return false
    }
}

const tools = [binary('initdb'), binary('pg_ctl'), 'ldap2pg']
const ready = tools.every(onPath)
if (!ready && process.env.CI) throw new Error(`the db-access test needs ${tools.filter((tool) => !onPath(tool)).join(', ')} on PATH`)
const maybe = ready ? describe : describe.skip

// The shape that a database has before the first apply: the admin owns everything,
// another role reads through a view, and somebody granted a right by hand.
const BEFORE = `
    CREATE TYPE "Medium" AS ENUM ('email', 'sms');
    CREATE TABLE "User" (id serial PRIMARY KEY, email text NOT NULL, medium "Medium");
    CREATE TABLE "City" (id text PRIMARY KEY);
    CREATE VIEW notis_users AS SELECT id FROM "User";
    CREATE FUNCTION two() RETURNS int LANGUAGE sql AS 'SELECT 2';
    GRANT USAGE ON SCHEMA public TO notis_reader;
    GRANT SELECT ON notis_users TO notis_reader;
    GRANT SELECT ON "User" TO stranger;`

const FILE = `
databases:
  app_db:
    owner: app_owner
    readers: [notis_reader]
    logins:
      web: { app: web-app, settings: { DATABASE_URL: { query: connect_timeout=5 } } }
  dev_db:
    owner: dev_owner
    extensions: [citext]
    logins:
      dev_anna:
`

// Stands in for App Platform: keeps one app in a file, encrypts a new value as
// App Platform does, and fails its deployment when the file `deploy-fails` exists.
const DOCTL = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const file = path.join(__dirname, 'app.json'), args = process.argv.slice(2);
const app = JSON.parse(fs.readFileSync(file, 'utf8'));
if (args[0] === 'apps' && args[1] === 'list') console.log(JSON.stringify([app]));
else if (args[0] === 'apps' && args[1] === 'update') {
    app.spec = JSON.parse(fs.readFileSync(0, 'utf8'));
    for (const env of app.spec.envs) if (env.type === 'SECRET' && !env.value.startsWith('EV[')) {
        const url = env.value;
        env.value = 'EV[' + Buffer.from(url).toString('base64') + ']';
    }
    const fails = fs.existsSync(path.join(__dirname, 'deploy-fails'));
    if (!fails) app.active_deployment = { id: 'd' + Date.now(), spec: app.spec };
    fs.writeFileSync(file + '.new', JSON.stringify(app));
    fs.renameSync(file + '.new', file);
    if (fails) { console.error('deployment failed'); process.exit(1); }
} else process.exit(2);
`

maybe('db-access', () => {
    let root = ''
    let bin = ''
    let cluster: TransientPostgres
    let said = ''
    const as = (user: string, database: string, password = '') =>
        `postgresql://${user}:${password}@localhost:${cluster.port}/${database}?host=${new URL(cluster.url('x')).searchParams.get('host')}`

    async function sql<T extends Record<string, unknown>>(url: string, statement: string): Promise<T[]> {
        const client = new Client({ connectionString: url })
        client.on('error', () => {})
        try {
            await client.connect()
            return (await client.query<T>(statement)).rows
        } finally {
            await client.end().catch(() => {})
        }
    }

    function dbAccess(...args: string[]): Promise<{ code: number | null; out: string }> {
        return new Promise((resolve) => {
            const child = spawn(path.resolve('node_modules/.bin/tsx'), ['scripts/db-access/cli.ts', '--file', path.join(root, 'access.yml'), ...args], {
                env: { ...process.env, DB_ADMIN_URL: as('admin', 'postgres'), PATH: `${bin}:${process.env.PATH}` },
            })
            let out = ''
            child.stdin.end()
            child.stdout.on('data', (chunk) => (out += chunk))
            child.stderr.on('data', (chunk) => (out += chunk))
            child.on('close', (code) => {
                said += out
                resolve({ code, out })
            })
        })
    }

    /** What the live deployment of the app connects with. */
    const appUrl = () => {
        const env = JSON.parse(fs.readFileSync(path.join(bin, 'app.json'), 'utf8')).active_deployment.spec.envs[0].value as string
        return env.startsWith('EV[') ? Buffer.from(env.slice(3, -1), 'base64').toString() : env
    }

    /** The app: it keeps one connection open, and opens another when a deployment brings new settings. */
    function startApp() {
        const counts = { written: 0, failed: [] as string[] }
        let running = true
        const done = (async () => {
            let url = ''
            let client: Client | undefined
            while (running) {
                try {
                    if (appUrl() !== url) {
                        url = appUrl()
                        const old = client
                        client = new Client({ connectionString: url })
                        client.on('error', () => {})
                        await client.connect()
                        await old?.end()
                    }
                    await client!.query(`INSERT INTO "City" VALUES (gen_random_uuid()::text)`)
                    counts.written++
                } catch (error) {
                    counts.failed.push(String(error))
                }
                await new Promise((resolve) => setTimeout(resolve, 20))
            }
            await client?.end().catch(() => {})
        })()
        return { counts, stop: async () => { running = false; await done } }
    }

    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'db-access-test-'))
        bin = path.join(root, 'bin')
        fs.mkdirSync(bin)
        fs.writeFileSync(path.join(bin, 'doctl'), DOCTL, { mode: 0o755 })
        fs.writeFileSync(path.join(root, 'access.yml'), FILE)
        cluster = await startTransientPostgres({ dir: path.join(root, 'pg') })
        // The admin of a managed server creates roles and is no superuser. Everybody else needs a password.
        fs.writeFileSync(path.join(cluster.dataDir, 'pg_hba.conf'), 'local all seed,admin trust\nlocal all all scram-sha-256\n')
        await sql(cluster.url('postgres'), 'SELECT pg_reload_conf()')
        await sql(cluster.url('postgres'), 'CREATE ROLE admin LOGIN CREATEROLE CREATEDB')
        await sql(as('admin', 'postgres'), `SET createrole_self_grant = 'set, inherit'; CREATE ROLE notis_reader; CREATE ROLE notis LOGIN PASSWORD 'notis' IN ROLE notis_reader; CREATE ROLE stranger LOGIN PASSWORD 'stranger'; CREATE ROLE _provider LOGIN`)
        for (const database of ['app_db', 'dev_db']) await sql(as('admin', 'postgres'), `CREATE DATABASE ${database}`)
        await sql(as('admin', 'app_db'), BEFORE)
        await sql(as('admin', 'app_db'), 'GRANT CONNECT ON DATABASE app_db TO _provider')
        const spec = { name: 'web-app', envs: [{ key: 'DATABASE_URL', value: as('admin', 'app_db') }, { key: 'KEY', type: 'SECRET', value: 'EV[other]' }] }
        fs.writeFileSync(path.join(bin, 'app.json'), JSON.stringify({ id: 'app-1', spec, active_deployment: { id: 'd0', spec } }))
    }, 120_000)

    afterAll(async () => {
        await cluster?.stop()
        if (root) fs.rmSync(root, { recursive: true, force: true })
    })

    test('status shows the differences and changes nothing', async () => {
        const first = await dbAccess('status', '--check')
        expect(first).toMatchObject({ code: 1 })
        expect(first.out).toMatch(/app_db: table public\."User" belongs to admin/)
        expect(first.out).toMatch(/app_db: stranger has SELECT on table public\."User"/)
        expect(first.out).toMatch(/stranger .*open/)
        expect((await dbAccess('status', '--check')).out).toBe(first.out)
    })

    test('apply makes the server match the file, and a second run finds nothing to do', async () => {
        expect(await dbAccess('apply', '--yes')).toMatchObject({ code: 0 })
        expect((await dbAccess('apply', '--yes')).out.trim()).toBe('The server matches the file.')
        expect(await sql(as('notis', 'app_db', 'notis'), 'SELECT count(*)::int AS n FROM notis_users')).toEqual([{ n: 0 }])
        await expect(sql(as('notis', 'app_db', 'notis'), 'SELECT * FROM "User"')).rejects.toThrow(/permission denied/)
        await expect(sql(as('stranger', 'app_db', 'stranger'), 'SELECT 1')).rejects.toThrow(/permission denied for database/)
        await expect(sql(as('web_a', 'app_db'), 'SELECT 1')).rejects.toThrow(/not permitted to log in|password/)
        // The monitoring of a managed server keeps its right.
        expect(await sql(as('admin', 'app_db'), `SELECT has_database_privilege('_provider', 'app_db', 'CONNECT') AS kept`)).toEqual([{ kept: true }])
    })

    test('rotate moves an app to its other login while it writes', async () => {
        const app = startApp()
        try {
            expect(await dbAccess('rotate', 'web')).toMatchObject({ code: 0 })
            const old = appUrl()
            expect(new URL(old).username).toBe('web_a')
            expect(await dbAccess('rotate', 'web')).toMatchObject({ code: 0 })
            expect(new URL(appUrl()).username).toBe('web_b')
            await expect(sql(old, 'SELECT 1')).rejects.toThrow(/not permitted to log in|password/)
        } finally {
            await app.stop()
        }
        expect(app.counts.failed).toEqual([])
        expect(app.counts.written).toBeGreaterThan(20)
        expect(JSON.parse(fs.readFileSync(path.join(bin, 'app.json'), 'utf8')).spec.envs[1].value).toBe('EV[other]')
    })

    test('a migration of the app keeps the server as the file says', async () => {
        await sql(appUrl(), `CREATE TABLE "Later" (id int); CREATE OR REPLACE VIEW notis_users AS SELECT id, medium FROM "User"; CREATE SCHEMA seed_keep; CREATE TABLE seed_keep.kept (id int)`)
        expect(await dbAccess('status', '--check')).toMatchObject({ code: 0 })
        await expect(sql(appUrl().replace('/app_db', '/dev_db'), 'SELECT 1')).rejects.toThrow(/permission denied for database/)
    })

    test('a right that somebody gives by hand is found, and apply takes it away', async () => {
        await sql(as('admin', 'app_db'), 'GRANT SELECT ON "User" TO stranger; GRANT CONNECT ON DATABASE app_db TO stranger; GRANT INSERT ON "City" TO PUBLIC; CREATE TABLE by_hand (id int)')
        const { code, out } = await dbAccess('status', '--check')
        expect(code).toBe(1)
        expect(out).toMatch(/4 differences/)
        expect(out).toMatch(/stranger has SELECT on table public\."User"/)
        expect(out).toMatch(/stranger has CONNECT on database app_db/)
        expect(out).toMatch(/every role has INSERT on table public\."City"/)
        expect(out).toMatch(/table public\.by_hand belongs to admin/)
        expect((await dbAccess('apply')).out).toMatch(/Nothing changed/)
        expect(await dbAccess('apply', '--yes')).toMatchObject({ code: 0 })
        expect(await dbAccess('status', '--check')).toMatchObject({ code: 0 })
    })

    test('a deployment that fails leaves the app on its login, and the next run recovers', async () => {
        const app = startApp()
        try {
            const before = appUrl()
            // Not a moment ago, so that this test does not wait for a pool to forget it.
            await sql(as('admin', 'postgres'), `ALTER ROLE web_a VALID UNTIL '2020-01-01'`)
            fs.writeFileSync(path.join(bin, 'deploy-fails'), '')
            const failed = await dbAccess('rotate', 'web')
            expect(failed.code).toBe(1)
            expect(failed.out).toMatch(/web_b still works/)
            expect(appUrl()).toBe(before)
            fs.rmSync(path.join(bin, 'deploy-fails'))
            expect(await dbAccess('rotate', 'web')).toMatchObject({ code: 0 })
            expect(new URL(appUrl()).username).toBe('web_a')
        } finally {
            await app.stop()
        }
        expect(app.counts.failed).toEqual([])
    })

    test('a person gets the connection in a file, and only for their own database', async () => {
        const file = path.join(root, 'anna.env')
        expect(await dbAccess('rotate', 'dev_anna', '--save', file)).toMatchObject({ code: 0 })
        expect(fs.statSync(file).mode & 0o777).toBe(0o600)
        const url = /^DATABASE_URL="(.*)"\n$/.exec(fs.readFileSync(file, 'utf8'))![1]
        await sql(url, 'CREATE TABLE mine (id int, name citext)')
        expect(await sql(url, 'SELECT count(*)::int AS n FROM mine')).toEqual([{ n: 0 }])
        await expect(sql(url.replace('/dev_db', '/app_db'), 'SELECT 1')).rejects.toThrow(/permission denied for database/)
        expect((await dbAccess('rotate', 'dev_anna', '--save', file)).out).toMatch(/exists/)
    })

    test('lock ends the connections at once, and unlock takes it back', async () => {
        const client = new Client({ connectionString: as('notis', 'app_db', 'notis') })
        client.on('error', () => {})
        await client.connect()
        expect((await dbAccess('lock', 'notis')).out).toMatch(/locked notis and ended its 1 connections/)
        await expect(client.query('SELECT 1')).rejects.toThrow()
        await expect(sql(as('notis', 'app_db', 'notis'), 'SELECT 1')).rejects.toThrow(/not permitted to log in|password/)
        expect(await dbAccess('unlock', 'notis')).toMatchObject({ code: 0 })
        expect(await sql(as('notis', 'app_db', 'notis'), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
        expect((await dbAccess('lock', 'web')).out).toMatch(/locked web_a .*\n?web_b was locked already/)
        expect(await dbAccess('lock', 'admin')).toMatchObject({ code: 1 })
        expect(await dbAccess('status', '--check')).toMatchObject({ code: 0 })
    })

    test('no command printed a password, and the server log has none', () => {
        const passwords = [appUrl(), /"(.*)"/.exec(fs.readFileSync(path.join(root, 'anna.env'), 'utf8'))![1]].map((url) => new URL(url).password)
        const log = fs.readFileSync(path.join(cluster.dataDir, '..', 'postgres.log'), 'utf8')
        for (const password of passwords) {
            expect(password).toHaveLength(32)
            expect(said).not.toContain(password)
            expect(log).not.toContain(password)
        }
    })

    test('a file for another server is refused', async () => {
        fs.writeFileSync(path.join(root, 'access.yml'), FILE.replace('app_db', 'not_here'))
        expect((await dbAccess('apply', '--yes')).out).toMatch(/this server has no database not_here/)
    })
})
