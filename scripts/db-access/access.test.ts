/** @jest-environment node */
import crypto from 'crypto';
import path from 'path';
import { ldap2pgConfig, logins, parseAccess, readAccess } from './access';
import { withSettings } from './app-platform';
import { scramVerifier } from './password';
import { chooseLogins, settingUrl } from './rotate';
import type { LoginState } from './server';

const state = (name: string, s: Partial<LoginState> = {}): LoginState => ({ name, enabled: false, lockedAt: null, sessions: 0, powers: [], databases: [], ...s });

describe('the access file', () => {
    test('the file of the repo is valid', () => {
        expect(logins(readAccess(path.join(__dirname, 'access.yml'))).map((l) => l.name)).toContain('staging_app');
    });

    test.each([
        ['a login in two databases', 'databases: {one: {owner: o1, logins: {app: }}, two: {owner: o2, logins: {app: }}}', /app_a is in the access file more than once/],
        ['an owner that two databases share', 'databases: {one: {owner: o, logins: {}}, two: {owner: o, logins: {}}}', /more than once/],
        ['an owner that is a reader elsewhere', 'databases: {one: {owner: o1, logins: {}}, two: {owner: o2, readers: [o1], logins: {}}}', /more than once/],
        ['a name that needs quotes', 'databases: {one: {owner: "o; DROP", logins: {}}}', /lower-case/],
        ['an app without settings', 'databases: {one: {owner: o, logins: {l: {app: x}}}}', /both/],
        ['an unknown key', 'databases: {one: {owner: o, logins: {l: {password: x}}}}', /password/],
    ])('refuses %s', (_, text, message) => {
        expect(() => parseAccess(text)).toThrow(message);
    });

    test('ldap2pg keeps an open login open, and makes a new one locked', () => {
        const config = JSON.stringify(ldap2pgConfig(parseAccess('databases: {one: {owner: o, logins: {app: }}}'), new Set(['app_b'])));
        expect(config).toContain('{"name":"app_a","parent":"o","options":"NOLOGIN","config":{"role":"o"}}');
        expect(config).toContain('{"name":"app_b","parent":"o","options":"LOGIN","config":{"role":"o"}}');
    });
});

describe('the connection of a setting', () => {
    const admin = 'postgresql://admin:secret@db.example.org:25060/defaultdb?sslmode=require';
    test('goes through the pool, or direct, and never has the admin in it', () => {
        expect(settingUrl(admin, 'one', { pool: 'onepool', query: 'pool_timeout=60' }, 'app_a', 'pw')).toBe('postgresql://app_a:pw@db.example.org:25061/onepool?sslmode=require&pool_timeout=60');
        expect(settingUrl(admin, 'one', {}, 'app_a', 'pw')).toBe('postgresql://app_a:pw@db.example.org:25060/one?sslmode=require');
    });
});

describe('the next login', () => {
    test('is the one that is not in use', () => {
        expect(chooseLogins('app', [state('app_a', { enabled: true }), state('app_b')])).toMatchObject({ current: { name: 'app_a' }, next: { name: 'app_b' } });
    });
    test('is the one that was locked first, when both are locked', () => {
        const [early, late] = [new Date(1000), new Date(2000)];
        expect(chooseLogins('app', [state('app_a', { lockedAt: late }), state('app_b', { lockedAt: early })])).toMatchObject({ current: null, next: { name: 'app_b' } });
    });
    test('after an interrupted run, is the one without connections', () => {
        expect(chooseLogins('app', [state('app_a', { enabled: true }), state('app_b', { enabled: true, sessions: 3 })])).toMatchObject({ current: { name: 'app_b' }, next: { name: 'app_a' } });
    });
    test('is a question for a person when connections do not decide it', () => {
        const both = [state('app_a', { enabled: true }), state('app_b', { enabled: true })];
        expect(() => chooseLogins('app', both)).toThrow(/--in-use/);
        expect(chooseLogins('app', both, 'app_a')).toMatchObject({ current: { name: 'app_a' }, next: { name: 'app_b' } });
        expect(() => chooseLogins('app', both, 'other')).toThrow(/app_a or app_b/);
    });
});

describe('the settings of an app', () => {
    const spec = {
        name: 'web', region: 'fra', envs: [{ key: 'DB', value: 'old', scope: 'RUN_TIME' }, { key: 'OTHER', value: 'EV[1:x:y]', type: 'SECRET' }],
        services: [{ name: 's', http_port: 3000, envs: [{ key: 'DB', value: 'old' }] }],
    };
    test('change in every place that sets them, and nothing else does', () => {
        expect(withSettings(spec, { DB: 'new' })).toEqual({
            name: 'web', region: 'fra', envs: [{ key: 'DB', value: 'new', scope: 'RUN_TIME', type: 'SECRET' }, { key: 'OTHER', value: 'EV[1:x:y]', type: 'SECRET' }],
            services: [{ name: 's', http_port: 3000, envs: [{ key: 'DB', value: 'new', type: 'SECRET' }] }],
        });
        expect(spec.envs[0].value).toBe('old');
    });
    test('must exist already', () => expect(() => withSettings(spec, { TYPO: 'x' })).toThrow(/no setting TYPO/));
});

test('the verifier is the one of RFC 7677', () => {
    // User "user", password "pencil": the server signature of the RFC's exchange proves the server key.
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    const serverKey = Buffer.from(scramVerifier('pencil', salt).split(':')[2], 'base64');
    const message = 'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    expect(crypto.createHmac('sha256', serverKey).update(message).digest('base64')).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
});
