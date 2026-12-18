import { APIRequestContext, request } from '@playwright/test';
import { BotClient, resolveClient } from '../../config/clients';
import { ConfigurationManager } from '../../config/configuration.manager';

///////////////////////////////////////////////////////////////////////////

export type CleanupOutcome =
    | 'deleted'             
    | 'nothing-to-delete'   
    | 'not-confirmed'       
    | 'failed';             

export type CleanupResult = {
    client: string;
    result: CleanupOutcome;
    remark: string;
};

export type CleanupTiming = {
    initialWaitMs   : number;   
    checkIntervalMs : number;   
    maxChecks       : number;
    requestTimeoutMs: number;
};

type Reply = {
    kind  : 'accepted' | 'user-not-found' | 'retry' | 'rejected';
    remark: string;
};

const DEFAULT_TIMING: CleanupTiming = {
    initialWaitMs    : 120000,
    checkIntervalMs  : 60000,
    maxChecks        : 5,
    requestTimeoutMs : 30000,
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const errorText = (body: string): string => {
    try {
        return String(JSON.parse(body)?.error ?? '');
    } catch {
        return '';
    }
};

const toReply = (status: number, body: string): Reply => {
    const remark = `HTTP ${status}`;
    if (status === 200) {
        return { kind: 'accepted', remark: 'Still in the bot database' };
    }
    if (status === 429) {
        return { kind: 'retry', remark };
    }
    if (status === 404) {
        const error = errorText(body);
        if (error.startsWith('No user found')) {
            return { kind: 'user-not-found', remark: '' };
        }
        if (error.startsWith('No patient user id')) {
            return { kind: 'rejected', remark: 'No linked ReanCare patient' };
        }
    }
    return { kind: 'rejected', remark };
};

export class TestDataCleanupService {

    public static run = async (timing: CleanupTiming = DEFAULT_TIMING): Promise<CleanupResult[]> => {
        const clients = ConfigurationManager.ClientKeys()
            .map((key) => resolveClient(key))
            .filter((client): client is BotClient => client !== undefined);
        const results = new Map<string, CleanupResult>();
        const pending = new Map<BotClient, string>();

        const finish = (client: BotClient, result: CleanupOutcome, remark = '') => {
            pending.delete(client);
            results.set(client.client, { client: client.client, result, remark });
        };

        const context = await request.newContext({
            baseURL          : ConfigurationManager.BaseUrl(),
            extraHTTPHeaders : { 'x-api-key': ConfigurationManager.ApiKey() },
        });

        try {
            console.log(`[cleanup] Deleting test users of ${clients.length} client(s)...`);
            await wait(timing.initialWaitMs);

            for (const client of clients) {
                const reply = await TestDataCleanupService.requestDeletion(context, client, timing.requestTimeoutMs);
                if (reply.kind === 'user-not-found') {
                    finish(client, 'nothing-to-delete');
                } else if (reply.kind === 'rejected') {
                    finish(client, 'failed', reply.remark);
                } else {
                    pending.set(client, reply.remark);
                }
            }

            for (let check = 1; check <= timing.maxChecks && pending.size > 0; check++) {
                await wait(timing.checkIntervalMs);
                for (const client of [...pending.keys()]) {
                    const reply = await TestDataCleanupService.requestDeletion(context, client, timing.requestTimeoutMs);
                    if (reply.kind === 'user-not-found') {
                        finish(client, 'deleted');
                    } else {
                        pending.set(client, reply.remark);
                    }
                }
                console.log(`[cleanup] Check ${check}/${timing.maxChecks}: ${pending.size} client(s) pending.`);
            }

            for (const [client, remark] of [...pending]) {
                finish(client, 'not-confirmed', remark);
            }
        } finally {
            await context.dispose();
        }

        return clients.map((client) => results.get(client.client)!);
    };

    public static report = (results: CleanupResult[]): void => {
        for (const { client, result, remark } of results) {
            const text = `${client}: ${result}${remark ? ` (${remark})` : ''}`;
            console.log(`[cleanup] ${text}`);
            if (result === 'not-confirmed' || result === 'failed') {
                TestDataCleanupService.warn(text);
            }
        }
    };

    public static warn = (text: string): void => {
        console.log(process.env.GITHUB_ACTIONS
            ? `::warning title=Test data cleanup::${text}`
            : `[cleanup] WARNING: ${text}`);
    };

    private static requestDeletion = async (
        context: APIRequestContext,
        { client, platformId }: BotClient,
        timeout: number
    ): Promise<Reply> => {
        const urlPath = `${client}/users/${encodeURIComponent(platformId)}/history`;
        const url = `${ConfigurationManager.BaseUrl()}${urlPath}`;
        try {
            const response = await context.delete(urlPath, { timeout });
            console.log(`[cleanup] DELETE ${url} -> HTTP ${response.status()}`);
            return toReply(response.status(), await response.text());
        } catch {
            console.log(`[cleanup] DELETE ${url} -> no response`);
            return { kind: 'retry', remark: 'No response' };
        }
    };

}
