import { ConfigurationManager } from './config/configuration.manager';
import { AnswerEvaluatorFactory } from './modules/evaluation/answer.evaluator.factory';
import { StorageService } from './modules/storage/storage.service';
import { TestDataCleanupService } from './services/cleanup/test.data.cleanup.service';

////////////////////////////////////////////////////////////////////////////

export class Application {

    private static _started = false;

    public static start = async (): Promise<void> => {
        console.log('[sequence] Application.start(): calling ConfigurationManager.loadConfigurations()...');
        ConfigurationManager.loadConfigurations();

        const dataSources = ConfigurationManager.TestDataSources();
        console.log(`[sequence] Application.start(): ${dataSources.length} test data source(s) to download for TEST_ENV '${ConfigurationManager.TestEnv()}'.`);

        await StorageService.downloadAll();
        console.log('[sequence] Application.start(): all test data downloaded.');

        await AnswerEvaluatorFactory.create().prepare();
        console.log('[sequence] Application.start(): answer evaluator ready.');

        Application._started = true;
    };

    public static stop = async (): Promise<void> => {
        console.log('[sequence] Application.stop(): called.');
        await Application.cleanupTestData();
    };

    // Never throws: an error in global teardown would mark the whole run as failed.
    private static cleanupTestData = async (): Promise<void> => {
        try {
            if (ConfigurationManager.TestDataRetentionPolicy() === 'Retain') {
                console.log('[cleanup] Test data retained.');
                return;
            }
            // Playwright runs global teardown even when global setup failed.
            if (!Application._started) {
                console.log('[cleanup] Skipped: global setup did not finish, so no tests ran.');
                return;
            }
            TestDataCleanupService.report(await TestDataCleanupService.run());
        } catch (error) {
            TestDataCleanupService.warn(`Cleanup stopped unexpectedly (${(error as Error)?.name ?? 'unknown error'})`);
        }
    };

}
