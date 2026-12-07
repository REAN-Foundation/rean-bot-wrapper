import { GetLocation } from "./find.nearest.location.service";
import { dialoflowMessageFormatting } from "./Dialogflow.service";
import { inject, Lifecycle, scoped } from "tsyringe";
import { ClickUpTask } from "./clickup/clickup.task";
import { ClientEnvironmentProviderService } from './set.client/client.environment.provider.service';
import { EntityManagerProvider } from "./entity.manager.provider.service";
import { ChatMessage } from "../models/chat.message.model";
import { ContactList } from "../models/contact.list";
import { UserInfo } from "../models/user.info.model";

@scoped(Lifecycle.ContainerScoped)
export class LogsQAService {

    private retryNumber = 0;

    constructor(
        @inject(dialoflowMessageFormatting) private DialogflowServices?: dialoflowMessageFormatting,
        @inject(GetLocation) private getLocation?: GetLocation,
        @inject(ClickUpTask) private clickUpTask?: ClickUpTask,
        @inject(EntityManagerProvider) private entityManagerProvider?: EntityManagerProvider,
        // eslint-disable-next-line max-len
        @inject(ClientEnvironmentProviderService) private EnvironmentProviderService?: ClientEnvironmentProviderService
    ){}

    // One promise chain per user, so a user's ClickUp logs run in order and never in parallel.
    // Running in parallel could create two ClickUp tasks for a new user (both would see no cmrChatTaskID).
    private static pendingLogs = new Map<string, Promise<void>>();

    // Logs the exchange to ClickUp without making the caller wait for it.
    // The DB snapshot is started immediately, so a follow-up message from the user
    // cannot be mistaken for the one this response answered.
    // Never throws: callers don't await it, so errors are handled here.
    // The try/catch covers synchronous throws (e.g. getClientName() with no client set);
    // the .catch() handlers cover errors inside the async work.
    logMessagesInBackground(response_format): void {
        try {
            const queueKey = `${this.EnvironmentProviderService.getClientName()}:${response_format.sessionId}`;

            // Attach the catch now: if this rejects while an earlier job is still running,
            // an unattached rejection would be reported as unhandled.
            const logData = this.collectLogData(response_format).catch(error => {
                console.log("[LogsQA] Failed to read data for ClickUp logging", error);
                return null;
            });

            const previous = LogsQAService.pendingLogs.get(queueKey) ?? Promise.resolve();
            const job: Promise<void> = previous
                .then(async () => {
                    const data = await logData;
                    if (data) {
                        await this.postToClickUp(data);
                    }
                })
                .catch(error => console.log("[LogsQA] ClickUp logging failed", error))
                .finally(() => {
                    if (LogsQAService.pendingLogs.get(queueKey) === job) {
                        LogsQAService.pendingLogs.delete(queueKey);
                    }
                });
            LogsQAService.pendingLogs.set(queueKey, job);
        } catch (error) {
            console.log("[LogsQA] Could not start ClickUp logging", error);
        }
    }

    // Awaitable version: logs the exchange and resolves once ClickUp is updated.
    async logMesssages(response_format ){
        const data = await this.collectLogData(response_format);
        if (data) {
            await this.postToClickUp(data);
        }
    }

    // Reads everything needed for the ClickUp log from the DB, at the moment the response is sent.
    private async collectLogData(response_format) {
        const userId = response_format.sessionId;
        const entityManager = await this.entityManagerProvider.getEntityManager(this.EnvironmentProviderService);
        const chatMessageRepository = entityManager.getRepository(ChatMessage);
        const userInfoRepository = entityManager.getRepository(UserInfo);
        const contactListRepository = entityManager.getRepository(ContactList);

        const [responseChatMessage, personContactList, personUserInfo] = await Promise.all([
            chatMessageRepository.findAll({ where: { userPlatformID: userId , direction: 'In' } }),
            contactListRepository.findOne({ where: { mobileNumber: userId } }),
            userInfoRepository.findOne({ where: { userPlatformID: userId } })
        ]);

        if (responseChatMessage.length < 1) {
            return null;
        }

        let userName = null;
        let userAge = null;
        let userGender = null;
        if (personContactList){
            userName = personContactList.dataValues.username;
            userAge = personUserInfo?.dataValues.userAge;
            userGender = personUserInfo?.dataValues.userGender;
        }
        const description = `**User Details**\n\n- **User Mobile Number**: ${userId}\n- **Name**: ${userName}\n- **Age**: ${userAge}\n- **Gender**: ${userGender}`;

        return {
            userId,
            userName,
            description,
            responseChatMessage,
            messageContentIn  : responseChatMessage[responseChatMessage.length - 1].messageContent,
            messageContentOut : response_format.messageText,
            intent            : response_format.intent,
            sensitivity       : response_format.sensitivity
        };
    }

    private async postToClickUp(data) {
        const entityManager = await this.entityManagerProvider.getEntityManager(this.EnvironmentProviderService);
        const contactList = entityManager.getRepository(ContactList);

        // Read the task ID now rather than in collectLogData: an earlier queued log for this user
        // may have just created the task.
        const personContactList = await contactList.findOne({ where: { mobileNumber: data.userId } });
        const cmrTaskID = personContactList?.dataValues.cmrChatTaskID ?? null;

        let taskId = await this.postingOnClickup(`Client : ` + data.messageContentIn,  cmrTaskID , data.responseChatMessage, data.userName, '', data.description);
        taskId = await this.postingOnClickup(`Bot : ` + data.messageContentOut + `\nIntent Name : ${data.intent}`, taskId, data.responseChatMessage, data.userName, data.intent, null, data.sensitivity);
        await contactList.update({
            cmrChatTaskID : taskId
        },
        {
            where : {
                mobileNumber : data.userId
            }
        });
        console.log("support channel Id is updated");
    }

    async postingOnClickup(comment,cmrTaskId, responseChatMessage, userName, intent = '', description = null, sensitivity = null){
        intent = intent?.toLocaleLowerCase();
        if (cmrTaskId){
            // eslint-disable-next-line max-len
            await this.clickUpTask.postCommentOnTask(cmrTaskId,comment);
            let sensitivityValue = null;
            let prevSensitivityValue = null;
            if (sensitivity){
                sensitivityValue = await this.sensitivityMapper(sensitivity);
                prevSensitivityValue = await this.clickUpTask.getTaskPriority(cmrTaskId);
                if (sensitivityValue && prevSensitivityValue && sensitivityValue > prevSensitivityValue) {
                    sensitivityValue = prevSensitivityValue;
                }
            }
            await this.clickUpTask.updateTask(cmrTaskId,sensitivityValue,description,userName, intent);
            await this.clickUpTask.updateTag(cmrTaskId, intent);
            console.log("Updating old clickUp task");
            return cmrTaskId;
        }
        else
        {
            const taskID = await this.clickUpTask.createTask(responseChatMessage, userName, description, null, intent);
            await this.clickUpTask.postCommentOnTask(taskID,comment);
            console.log("Creating new clickUp task");
            return taskID;
        }

    }
    
    async sensitivityMapper(sensitivity_flag: string) {
        const sensitivityPriorityMap: Record<string, number> = {
            "Critical / Urgent"  : 1,
            "High Sensitivity"   : 2,
            "Sensitive but Safe" : 3,
            "Not sensitive"      : 4
        };

        const normalizedFlag = sensitivity_flag?.trim();

        return sensitivityPriorityMap[normalizedFlag] ?? null;
    }

}
