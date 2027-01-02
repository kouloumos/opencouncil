import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Client } from 'pg';
import { withClient } from '@opencouncil/seed-pipeline/catalog';
import { quoteIdent, quoteLiteral } from '@opencouncil/seed-pipeline/normalize';
import { run } from '@opencouncil/seed-pipeline/process';
import { type Access, type Database, ldap2pgConfig, logins, pair } from './access';

/** The same server and login, another database. */
export function databaseUrl(adminUrl: string, database: string): string {
    const url = new URL(adminUrl);
    url.pathname = `/${encodeURIComponent(database)}`;
    return url.toString();
}

export type LoginState = {
    name: string;
    enabled: boolean;
    /** When `lock` or `rotate` closed it. */
    lockedAt: Date | null;
    /** Open connections to any database. */
    sessions: number;
    /** More than a right to sign in: what makes a login worth a second look. */
    powers: string[];
    databases: string[];
};

const LOGINS_SQL = `
    SELECT r.rolname AS name, r.rolcanlogin AS enabled,
           CASE WHEN r.rolcanlogin OR NOT isfinite(r.rolvaliduntil) THEN NULL ELSE r.rolvaliduntil END AS "lockedAt",
           (SELECT count(*)::int FROM pg_stat_activity a WHERE a.usename = r.rolname) AS sessions,
           array_remove(ARRAY[CASE WHEN r.rolsuper THEN 'superuser' END, CASE WHEN r.rolcreaterole THEN 'creates roles' END,
               CASE WHEN r.rolcreatedb THEN 'creates databases' END, CASE WHEN r.rolreplication THEN 'replicates' END,
               CASE WHEN r.rolbypassrls THEN 'bypasses row security' END], NULL) AS powers,
           ARRAY(SELECT d.datname::text FROM pg_database d
                 WHERE NOT d.datistemplate AND d.datallowconn AND has_database_privilege(r.oid, d.oid, 'CONNECT') ORDER BY 1) AS databases
    FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY r.rolname`;

/** DigitalOcean's own roles, for its monitoring and its backups. Their rights are not ours to take. */
export const isProviderRole = (name: string) => name.startsWith('_');

/** Every role of the server. A role without LOGIN that no login is a pair of is a group, and the callers leave it out. */
export async function readLogins(client: Client): Promise<LoginState[]> {
    return (await client.query<LoginState>(LOGINS_SQL)).rows;
}

/** The databases of the file must all be on the server, so a file never lands on the wrong one. */
export async function assertDatabases(client: Client, access: Access): Promise<void> {
    const { rows } = await client.query<{ name: string }>('SELECT datname AS name FROM pg_database');
    const missing = Object.keys(access.databases).filter((name) => !rows.some((row) => row.name === name));
    if (missing.length) throw new Error(`this server has no database ${missing.join(', ')}: is it the right server? Create a new database first, then apply`);
}

/** Objects outside the system schemas that no extension owns. An extension belongs to the role that installed it. */
const OBJECTS_SQL = `
    SELECT 1 AS step, 'SCHEMA' AS kind, quote_ident(n.nspname) AS object, n.nspowner AS owner, NULL::aclitem[] AS acl
    FROM pg_namespace n
    WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'public')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 2, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
           format('%I.%I', n.nspname, c.relname), c.relowner, c.relacl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      -- 'a' and 'i': the sequence of a column follows its table.
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                      AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
    UNION ALL
    SELECT 3, CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, format('%I.%I', n.nspname, t.typname), t.typowner, NULL
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND t.typtype IN ('e', 'd', 'r', 'c') AND (t.typrelid = 0 OR c.relkind = 'c')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 4, 'ROUTINE', p.oid::regprocedure::text, p.proowner, NULL
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`;

export type Difference = { text: string; sql: string; as: 'admin' | 'owner' };

/**
 * What ldap2pg does not look at: extensions that only the admin can install, objects
 * that somebody other than the owner owns (everything, the first time), and rights on
 * them that the file gives to nobody. The rights of a reader are left alone, because
 * the migrations grant those.
 */
export async function objectDifferences(client: Client, { owner, readers, extensions }: Database): Promise<Difference[]> {
    const installed = (await client.query<{ name: string }>('SELECT extname AS name FROM pg_extension')).rows.map((r) => r.name);
    // Qualified names in the regprocedure output.
    await client.query("SET search_path = pg_catalog");
    const moves = await client.query<{ kind: string; object: string; current: string }>(`
        SELECT kind, object, pg_get_userbyid(owner) AS current FROM (${OBJECTS_SQL}) o
        WHERE pg_get_userbyid(owner) <> $1 ORDER BY step, object`, [owner]);
    const grants = await client.query<{ kind: string; object: string; grantee: string | null; rights: string }>(`
        SELECT kind, object, grantee, string_agg(DISTINCT privilege, ', ') AS rights FROM (
            SELECT 2 AS step, 'TABLE' AS kind, o.object, CASE a.grantee WHEN 0 THEN NULL ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type AS privilege
            FROM (${OBJECTS_SQL}) o, aclexplode(o.acl) a WHERE o.step = 2 AND a.grantee <> o.owner AND o.kind <> 'SEQUENCE'
            UNION ALL
            SELECT 2, 'SEQUENCE', o.object, CASE a.grantee WHEN 0 THEN NULL ELSE pg_get_userbyid(a.grantee) END, a.privilege_type
            FROM (${OBJECTS_SQL}) o, aclexplode(o.acl) a WHERE o.kind = 'SEQUENCE' AND a.grantee <> o.owner
            UNION ALL
            SELECT 1, 'DATABASE', quote_ident(d.datname), pg_get_userbyid(a.grantee), a.privilege_type
            FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = current_database() AND a.grantee NOT IN (0, d.datdba)
        ) g WHERE grantee IS NULL OR grantee <> ALL ($1) GROUP BY kind, object, grantee ORDER BY kind, object, grantee`, [[owner, ...readers]]);
    return [
        ...extensions.filter((name) => !installed.includes(name)).map((name): Difference => ({
            text: `the extension ${name} is not installed`, sql: `CREATE EXTENSION ${quoteIdent(name)} SCHEMA public`, as: 'admin',
        })),
        ...moves.rows.map((r): Difference => ({
            text: `${r.kind.toLowerCase()} ${r.object} belongs to ${r.current}`,
            sql: `ALTER ${r.kind} ${r.object} OWNER TO ${quoteIdent(owner)}`, as: 'admin',
        })),
        ...grants.rows.filter((r) => r.grantee === null || !isProviderRole(r.grantee)).map((r): Difference => ({
            text: `${r.grantee ?? 'every role'} has ${r.rights} on ${r.kind.toLowerCase()} ${r.object}`,
            sql: `REVOKE ALL ON ${r.kind} ${r.object} FROM ${r.grantee === null ? 'PUBLIC' : quoteIdent(r.grantee)}`, as: r.kind === 'DATABASE' ? 'admin' : 'owner',
        })),
    ];
}

/** All or nothing for each database. A table that an app holds locked stops it after 10 seconds, with nothing changed. */
export async function applyDifferences(client: Client, owner: string, differences: readonly Difference[]): Promise<void> {
    await client.query('BEGIN');
    try {
        await client.query("SET LOCAL lock_timeout = '10s'");
        // In one message: each statement locks its table until the commit, so a round trip for each would block the app for long.
        const batch = (as: Difference['as']) => client.query(differences.filter((d) => d.as === as).map((d) => d.sql).join(';\n'));
        await batch('admin');
        // After the move, the owner is the one who granted.
        await client.query(`SET LOCAL ROLE ${quoteIdent(owner)}`);
        await batch('owner');
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

/** Run ldap2pg and return its changes, one line each. Without `real` it only says what it would do. */
export async function ldap2pg(adminUrl: string, access: Access, real: boolean): Promise<string[]> {
    const states = await withClient(adminUrl, readLogins);
    const config = ldap2pgConfig(access, new Set(states.filter((s) => s.enabled).map((s) => s.name)));
    const url = new URL(adminUrl);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-access-'));
    try {
        const file = path.join(dir, 'ldap2pg.yml');
        // JSON is YAML.
        fs.writeFileSync(file, JSON.stringify(config));
        const result = await run('ldap2pg', ['--config', file, ...(real ? ['--real'] : [])], {
            isolatedEnv: true,
            allowFailure: true,
            env: {
                PGHOST: url.searchParams.get('host') ?? url.hostname,
                PGPORT: url.port,
                PGUSER: decodeURIComponent(url.username),
                PGPASSWORD: decodeURIComponent(url.password),
                // ldap2pg refuses to start from a database that it does not manage.
                PGDATABASE: Object.keys(access.databases)[0],
                PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
                // The admin of a managed server is not a superuser. Without this it cannot end the sessions of a login that it made, or give tables to its owner.
                PGOPTIONS: '-c createrole_self_grant=set,inherit',
            },
        });
        const lines = `${result.stdout}\n${result.stderr}`.split('\n');
        if (result.code !== 0) throw new Error(`ldap2pg stopped with exit ${result.code}:\n${lines.filter((l) => /level=ERROR|ERROR/.test(l)).join('\n') || lines.slice(-10).join('\n')}`);
        // ldap2pg works through a Go map, so its order differs in each run. Sorted, two runs can be compared.
        return lines.filter((line) => /\bCHANGE\b/.test(line))
            .map((line) => line.replace(/^.*?\bmsg=/, '').replace(/^.*?\bCHANGE\s+/, '').replace(/"/g, '').replace(/^Would /, ''))
            .sort();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Let a login sign in with a new password. The server gets a verifier, so the password does not reach its log. */
export async function openLogin(client: Client, name: string, verifier: string): Promise<void> {
    await client.query(`ALTER ROLE ${quoteIdent(name)} LOGIN PASSWORD ${quoteLiteral(verifier)} VALID UNTIL 'infinity'`);
}

/**
 * Refuse new connections, then end the open ones. NOLOGIN does this at once, also
 * behind a connection pool. A removed password alone does not: the pool remembers
 * the old one for about a minute and signs in with it. VALID UNTIL records when.
 * Returns how many connections it ended.
 */
export async function closeLogin(client: Client, name: string, o: { forgetPassword: boolean }): Promise<number> {
    const at = (await client.query<{ now: string }>('SELECT now()::text AS now')).rows[0].now;
    await client.query(`ALTER ROLE ${quoteIdent(name)} NOLOGIN ${o.forgetPassword ? 'PASSWORD NULL ' : ''}VALID UNTIL ${quoteLiteral(at)}`);
    const { rows } = await client.query<{ n: number }>('SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE usename = $1', [name]);
    return rows[0].n;
}

/** The names of the file: owners, readers, and both logins of each pair. */
export function declaredNames(access: Access): Set<string> {
    return new Set([
        ...Object.values(access.databases).flatMap((d) => [d.owner, ...d.readers]),
        ...logins(access).flatMap((login) => pair(login.name)),
    ]);
}

/** Take a `lock` back. The login has the password that it had, so this is for a lock that was a mistake. */
export async function openLoginAgain(client: Client, name: string): Promise<void> {
    await client.query(`ALTER ROLE ${quoteIdent(name)} LOGIN VALID UNTIL 'infinity'`);
}
