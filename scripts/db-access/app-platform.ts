import { run } from '@opencouncil/seed-pipeline/process';
import * as z from 'zod';

const envSchema = z.looseObject({ key: z.string(), value: z.string().optional(), type: z.string().optional() });
const componentSchema = z.looseObject({ name: z.string(), envs: z.array(envSchema).optional() });
/** Loose: an update replaces the whole spec, so every field that we do not know must go back as it came. */
const specSchema = z.looseObject({
    name: z.string(),
    envs: z.array(envSchema).optional(),
    services: z.array(componentSchema).optional(),
    workers: z.array(componentSchema).optional(),
    jobs: z.array(componentSchema).optional(),
});
const deploymentSchema = z.looseObject({ id: z.string(), spec: specSchema.optional() });
const appSchema = z.looseObject({
    id: z.string(),
    spec: specSchema,
    active_deployment: deploymentSchema.optional(),
    in_progress_deployment: deploymentSchema.optional(),
    pending_deployment: deploymentSchema.optional(),
});
type Spec = z.infer<typeof specSchema>;
type App = z.infer<typeof appSchema>;

/** Every place of the spec that sets one of `keys`. An app can set the same key for itself and for one component. */
function envs(spec: Spec, keys: readonly string[]) {
    return [spec, ...(spec.services ?? []), ...(spec.workers ?? []), ...(spec.jobs ?? [])]
        .flatMap((component) => component.envs ?? [])
        .filter((env) => keys.includes(env.key));
}

/** A copy of the spec with new, encrypted values for settings that the app already has. */
export function withSettings(spec: Spec, values: Record<string, string>): Spec {
    const copy = structuredClone(spec);
    const found = envs(copy, Object.keys(values));
    const missing = Object.keys(values).filter((key) => !found.some((env) => env.key === key));
    if (missing.length) throw new Error(`the app ${spec.name} has no setting ${missing.join(', ')}`);
    for (const env of found) {
        env.value = values[env.key];
        env.type = 'SECRET';
    }
    return copy;
}

/** App Platform through doctl, which holds the access token. `context` names the doctl account. */
export class AppPlatform {
    constructor(private readonly context: string | undefined) {}

    private async doctl(args: string[], input?: string): Promise<string> {
        const result = await run('doctl', [...args, ...(this.context ? ['--context', this.context] : [])], { input, allowFailure: true });
        // With `-o json` doctl prints an API error on stdout. Our input holds the connection, so it is never part of a message.
        if (result.code !== 0) throw new Error(`doctl ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
        return result.stdout;
    }

    async find(name: string): Promise<App> {
        const apps = z.array(appSchema).parse(JSON.parse(await this.doctl(['apps', 'list', '-o', 'json'])));
        const found = apps.filter((app) => app.spec.name === name);
        if (found.length !== 1) throw new Error(`App Platform has ${found.length} apps named ${name}`);
        return found[0];
    }

    /** Before a rotation starts: the app exists, has the settings, and is not deploying. */
    async assertReady(name: string, keys: readonly string[]): Promise<void> {
        const app = await this.find(name);
        withSettings(app.spec, Object.fromEntries(keys.map((key) => [key, ''])));
        if (app.in_progress_deployment || app.pending_deployment) throw new Error(`the app ${name} is deploying now: wait until it is done`);
    }

    /** Change the settings, wait for the deployment, and check that the live deployment has them. */
    async deliver(name: string, values: Record<string, string>): Promise<void> {
        const keys = Object.keys(values);
        const app = await this.find(name);
        await this.doctl(['apps', 'update', app.id, '--spec', '-', '--wait', '-o', 'json'], JSON.stringify(withSettings(app.spec, values)));
        // `--wait` can return before the switch to the new deployment is done.
        for (let i = 0; i < 40; i++) {
            const now = await this.find(name);
            // App Platform gives an encrypted value back in one fixed form, so equal text is the same value.
            const live = now.active_deployment?.spec && envs(now.active_deployment.spec, keys).map((env) => env.value).join('\n');
            if (live === envs(now.spec, keys).map((env) => env.value).join('\n') && now.active_deployment?.id !== app.active_deployment?.id) return;
            if (!now.in_progress_deployment && !now.pending_deployment && i > 3) break;
            await new Promise((resolve) => setTimeout(resolve, 15_000));
        }
        throw new Error(`the app ${name} has the new settings, but its live deployment does not run with them: its last deployment failed or was replaced`);
    }
}
