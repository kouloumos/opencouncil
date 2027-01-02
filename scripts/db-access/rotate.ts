import { Client } from 'pg';
import { withClient } from '@opencouncil/seed-pipeline/catalog';
import { libpqCompatibleUrl } from '@opencouncil/db/connection-url';
import { type Login, pair, type Setting } from './access';
import { newPassword, scramVerifier } from './password';
import { closeLogin, databaseUrl, type LoginState, openLogin, readLogins } from './server';

/** A pool learns a new password, and forgets an old one, about once a minute. */
const POOL_MEMORY_MS = 120_000;
/** DigitalOcean serves the pools of a cluster on the port after the database's own. */
const poolPort = (port: string) => String(Number(port) + 1);

export type Delivery = {
    /** Throws when the destination cannot take a new connection now. Runs before anything changes. */
    check(): Promise<void>;
    /** Hand over the connections, and return when the consumer runs with them. */
    deliver(urls: Record<string, string>): Promise<void>;
    /** An app keeps connections open, so the old login closes only after the new one shows some. */
    keepsConnections: boolean;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The connection URL of a setting, for one login. */
export function settingUrl(adminUrl: string, database: string, setting: Setting, user: string, password: string): string {
    const url = new URL(databaseUrl(adminUrl, setting.pool ?? database));
    url.username = user;
    url.password = password;
    if (setting.pool) url.port = poolPort(url.port);
    for (const [key, value] of new URLSearchParams(setting.query ?? '')) url.searchParams.set(key, value);
    return url.toString();
}

/** null when the sign-in works, else why not. */
async function signInError(url: string): Promise<string | null> {
    const client = new Client({ connectionString: libpqCompatibleUrl(url), connectionTimeoutMillis: 5000 });
    client.on('error', () => {});
    try {
        await client.connect();
        await client.query('SELECT 1');
        return null;
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    } finally {
        await client.end().catch(() => {});
    }
}

/**
 * Which of the two logins the consumer uses now (null: none yet), and which one comes next.
 * Both can be open when an earlier run stopped halfway. The one with connections is then
 * in use. When that does not decide it, only a person can, with `--in-use`.
 */
export function chooseLogins(login: string, states: readonly LoginState[], inUse?: string): { current: LoginState | null; next: LoginState } {
    const two = pair(login).map((name) => {
        const state = states.find((s) => s.name === name);
        if (!state) throw new Error(`the server has no login ${name}: run \`apply\` first`);
        return state;
    });
    if (inUse !== undefined) {
        const current = two.find((s) => s.name === inUse);
        if (!current) throw new Error(`--in-use takes ${two.map((s) => s.name).join(' or ')}`);
        return { current, next: two.find((s) => s !== current)! };
    }
    const open = two.filter((s) => s.enabled);
    const used = open.length === 2 ? open.filter((s) => s.sessions > 0) : open;
    if (open.length === 2 && used.length !== 1) {
        throw new Error(`${two.map((s) => s.name).join(' and ')} can both sign in, because an earlier run stopped halfway, and ${used.length ? 'both have' : 'neither has'} connections. Find out which one is in use, then run again with --in-use <login>`);
    }
    const current = used[0] ?? null;
    if (current) return { current, next: two.find((s) => s !== current)! };
    // Both are locked: take the one that was locked first, which a pool has forgotten for the longest time.
    const [next] = [...two].sort((a, b) => (a.lockedAt?.getTime() ?? 0) - (b.lockedAt?.getTime() ?? 0));
    return { current: null, next };
}

/**
 * Move a consumer to its other login, with a new password. The old login works until
 * the consumer runs with the new one. Each step can fail or be interrupted: the old
 * login then still works, and the next run starts again with a new password.
 */
export async function rotate(o: { adminUrl: string; login: Login; delivery: Delivery; inUse?: string; log: (line: string) => void }): Promise<void> {
    const { adminUrl, login, delivery, log } = o;
    await delivery.check();
    const { current, next } = chooseLogins(login.name, await withClient(adminUrl, readLogins), o.inUse);
    log(current ? `${login.name} uses ${current.name} now; ${next.name} is next` : `no login of ${login.name} is open; ${next.name} is next`);

    if (!next.enabled && next.lockedAt) {
        // Opened too early, the login would let its old password in through a pool that still remembers it.
        const wait = POOL_MEMORY_MS - (Date.now() - next.lockedAt.getTime());
        if (wait > 0) {
            log(`waiting ${Math.ceil(wait / 1000)} s: ${next.name} was locked a moment ago, and a pool can still know its old password`);
            await sleep(wait);
        }
    }
    const password = newPassword();
    await withClient(adminUrl, (client) => openLogin(client, next.name, scramVerifier(password)));

    const settings = Object.keys(login.settings).length ? login.settings : { DATABASE_URL: {} };
    const urls = Object.fromEntries(Object.entries(settings).map(([key, setting]) => [key, settingUrl(adminUrl, login.database, setting, next.name, password)]));
    log(`waiting until ${next.name} can sign in everywhere (a pool takes up to a minute)`);
    const deadline = Date.now() + 2 * POOL_MEMORY_MS;
    for (const [key, url] of Object.entries(urls)) {
        for (let error = await signInError(url); error !== null; error = await signInError(url)) {
            if (Date.now() > deadline) {
                await withClient(adminUrl, (client) => closeLogin(client, next.name, { forgetPassword: true }));
                throw new Error(`${next.name} cannot sign in the way ${key} does (${error}), so nothing moved and ${next.name} is locked again`);
            }
            await sleep(2000);
        }
    }

    log(`handing ${Object.keys(urls).join(' and ')} over`);
    const stillOpen = `Nothing is locked${current ? `: ${current.name} still works` : ''}. Fix the cause and run \`rotate ${login.name}\` again`;
    try {
        await delivery.deliver(urls);
    } catch (error) {
        throw new Error(`${login.name} did not take the new connection. ${stillOpen}`, { cause: error });
    }
    if (delivery.keepsConnections) {
        for (let i = 0; !(await withClient(adminUrl, readLogins)).find((s) => s.name === next.name)?.sessions; i++) {
            if (i >= 30) throw new Error(`${login.name} has the new connection but no open connection as ${next.name}. ${stillOpen}`);
            await sleep(2000);
        }
    }
    if (current) {
        const ended = await withClient(adminUrl, (client) => closeLogin(client, current.name, { forgetPassword: true }));
        log(`locked ${current.name} and ended its ${ended} connections`);
    }
    log(`${login.name} uses ${next.name}`);
}
