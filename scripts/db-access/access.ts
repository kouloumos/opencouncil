import fs from 'fs';
import { load } from 'js-yaml';
import * as z from 'zod';

/** The names go into SQL, file names, and URLs, so they stay plain. */
const roleName = z.string().regex(/^[a-z][a-z0-9_]{0,60}$/, 'use lower-case letters, digits, and _');

const settingSchema = z.strictObject({
    /** The connection pool of the cluster. Without it the setting connects to the database directly. */
    pool: z.string().optional(),
    /** Extra parameters of the connection URL, next to sslmode. */
    query: z.string().optional(),
});

const loginSchema = z.strictObject({
    app: z.string().optional(),
    settings: z.record(z.string(), settingSchema).default({}),
}).refine((login) => (login.app === undefined) === (Object.keys(login.settings).length === 0), 'name both `app` and `settings`, or neither');

const databaseSchema = z.strictObject({
    owner: roleName,
    readers: z.array(roleName).default([]),
    extensions: z.array(roleName).default([]),
    logins: z.record(roleName, loginSchema.nullable().transform((login) => login ?? { settings: {} })),
});

const accessSchema = z.strictObject({ databases: z.record(z.string(), databaseSchema) });

export type Setting = z.infer<typeof settingSchema>;
export type Login = { name: string; database: string; owner: string; app?: string; settings: Record<string, Setting> };
export type Access = z.infer<typeof accessSchema>;
export type Database = Access['databases'][string];

/** The two server logins behind one login of the file. */
export function pair(login: string): [string, string] {
    return [`${login}_a`, `${login}_b`];
}

export function logins(access: Access): Login[] {
    return Object.entries(access.databases).flatMap(([database, d]) =>
        Object.entries(d.logins).map(([name, login]) => ({ name, database, owner: d.owner, ...login })));
}

export function parseAccess(text: string): Access {
    const access = accessSchema.parse(load(text));
    // A reader can read several databases. An owner or a login that two databases share would reach both.
    const own = [...Object.values(access.databases).map((d) => d.owner), ...logins(access).flatMap((login) => pair(login.name))];
    const readers = Object.values(access.databases).flatMap((d) => d.readers);
    const twice = own.find((name, i) => own.indexOf(name) !== i || readers.includes(name));
    if (twice) throw new Error(`${twice} is in the access file more than once: each owner and each login belongs to one database`);
    return access;
}

export function readAccess(file: string): Access {
    return parseAccess(fs.readFileSync(file, 'utf8'));
}

/**
 * The configuration of ldap2pg, which creates the roles and grants the rights.
 * ldap2pg also compares LOGIN, but `rotate` and `lock` decide that, so `enabled`
 * names the logins that can sign in now. A login that does not exist yet is made
 * without LOGIN and without a password: only `rotate` opens it.
 *
 * ldap2pg drops a role that it manages and does not find in its rules. It manages
 * only the names of the file here, so it never drops one.
 */
export function ldap2pgConfig(access: Access, enabled: ReadonlySet<string>): object {
    const databases = Object.entries(access.databases);
    const readers = [...new Set(databases.flatMap(([, d]) => d.readers))];
    return {
        version: 6,
        postgres: {
            databases_query: databases.map(([name]) => name),
            // An app can make more schemas, as a seed reset does. They belong to the owner, which objectDifferences checks.
            schemas_query: ['public'],
            managed_roles_query: [
                // PUBLIC: every role may connect to a new database until this is revoked.
                'public',
                ...readers,
                ...databases.map(([, d]) => d.owner),
                ...logins(access).flatMap((login) => pair(login.name)),
            ],
        },
        privileges: {
            owner: ['__connect__', '__temporary__', { type: 'CREATE', on: 'DATABASE' }, '__usage_on_schemas__', '__create_on_schemas__'],
            reader: ['__connect__', '__usage_on_schemas__'],
        },
        rules: [
            ...readers.map((name) => ({ roles: [{ name, options: 'NOLOGIN' }] })),
            ...databases.map(([database, d]) => ({
                roles: [
                    { name: d.owner, options: 'NOLOGIN' },
                    // `role` makes each session act as the owner, so a table belongs to the owner whichever login made it.
                    ...Object.keys(d.logins).flatMap(pair).map((name) => ({
                        name, parent: d.owner, options: enabled.has(name) ? 'LOGIN' : 'NOLOGIN', config: { role: d.owner },
                    })),
                ],
                grant: [
                    { privilege: 'owner', role: d.owner, databases: database, schemas: 'public' },
                    ...d.readers.map((role) => ({ privilege: 'reader', role, databases: database, schemas: 'public' })),
                ],
            })),
        ],
    };
}
