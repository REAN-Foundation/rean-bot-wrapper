/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable max-len */
import { ResponseHandler } from '../../utils/response.handler';
import { ErrorHandler } from '../../utils/error.handler';
import { platformServiceInterface } from '../../refactor/interface/platform.interface';
import { scoped, Lifecycle, inject } from 'tsyringe';
import { clientAuthenticator } from '../../services/clientAuthenticator/client.authenticator.interface';
import { ChatMessage } from '../../models/chat.message.model';
import { MessageStatus } from '../../models/message.status';
import { EntityManagerProvider } from '../../services/entity.manager.provider.service';
import { ClientEnvironmentProviderService } from '../../services/set.client/client.environment.provider.service';
import { ContactList } from '../../models/contact.list';
import { BlockList } from '../../models/block.list.model';
import { ConsentInfo } from '../../models/consent.info.model';
import { UserConsent } from '../../models/user.consent.model';
import { ConsentService } from '../../services/consent.service';
import { Registration } from '../../services/registrationsAndEnrollements/patient.registration.service';
import { Logger } from '../../common/logger';
import { UserConsentRepo } from '../../database/repositories/consent/consent.repo';
import { ContactListRepo } from '../../database/repositories/contact.list/contact.list.repo';
import { UserConsentDto } from '../../domain.types/user.consent/user.consent.domain.model';
import { TenantSettingService } from '../../services/tenant.setting/tenant.setting.service';
import { UserLanguage } from '../../services/set.language';
import { BlockUserService } from '../../services/block.user.service';

///////////////////////////////////////////////////////////////////////////////////////

@scoped(Lifecycle.ContainerScoped)
export class ClientWebhookController {

    constructor(
        @inject(ResponseHandler) private responseHandler?: ResponseHandler,
        @inject(ErrorHandler) private errorHandler?: ErrorHandler,
        @inject(EntityManagerProvider) private entityManagerProvider?: EntityManagerProvider,
        @inject(ConsentService) private consentService?: ConsentService,
        @inject(ClientEnvironmentProviderService) private clientEnvironmentProviderService?: ClientEnvironmentProviderService,
        @inject(BlockUserService) private blockUserService?: BlockUserService
    ) {

    }

    apiKey = process.env.REANCARE_API_KEY;

    reanBackendUrl = process.env.REAN_APP_BACKEND_BASE_URL;

    sendMessage = async (req, res) => {
        try {
            const platformMessageService: platformServiceInterface = req.container.resolve(req.params.channel);
            req.body["channel"] = req.params.channel;
            const response = await platformMessageService.sendManualMesage(req.body);
            if (response.statusCode === 200 ||
                response.message_id !== undefined ||
                response.status === 200) {
                this.responseHandler.sendSuccessResponse(res, 200, 'Message sent successfully!', response.body);
            }
            else {
                this.responseHandler.sendFailureResponse(res, 400, 'An error occurred while sending messages!', req);
            }
        }
        catch (error) {
            this.errorHandler.handleControllerError(error, res, req);
        }
    };

    private async checkFirstTimeUser (req, userId)
    {
        let firstTimeUser  = true;
        let patientUserId = null;
        const contactList = await ContactListRepo.findContactByMobileNumber(req.container, userId);
        if (contactList){
            patientUserId  = contactList.patientUserId;
            firstTimeUser = false;
        }
        return [firstTimeUser , patientUserId ];
    }

    private async checkConsentRequired(req: any, userId: string): Promise<boolean> {
        try {
            const userConsent: UserConsentDto | null = await UserConsentRepo.findUserConsentByPlatformId(req.container, userId);
            console.log("userConsent", userConsent);
            if (userConsent) {
                return userConsent.consentGiven !== 'true';
            }

            return true;

        } catch (error) {
            console.error('Error in checkConsentRequired:', error);
            return true;
        }
    }

    async sendSuccessMessage(chatMessageRepository, messageStatusRepository, res, statuses) {
        try {
            const { id, status, timestamp } = statuses[0];
            const date = new Date(parseInt(timestamp) * 1000);
            console.log(id);

            // Retrieve message info
            let messageInfo = await chatMessageRepository.findOne({ where: { responseMessageID: id } });
            if (!messageInfo) {
                await this.sleep(2000); // Retry after delay
                messageInfo = await chatMessageRepository.findOne({ where: { responseMessageID: id } });
            }

            if (!messageInfo) {
                console.log("Message info not found");
                return this.responseHandler.sendFailureResponse(res, 404, "Message info not found.");
            }

            console.log(messageInfo.id);

            const messageStatusObj: Partial<MessageStatus> = {
                chatMessageId : messageInfo.id,
                messageStatus : status,
                channel       : messageInfo.platform,
            };

            const existingMessageStatus = await messageStatusRepository.findOne({ where: { chatMessageId: messageInfo.id } });
            if (["sent", "read", "delivered", "replied", "failed"].includes(status)) {
                const statusVariableName = status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();
                messageStatusObj[`message${statusVariableName}Timestamp`] = date;
                await this.handleStatusUpdate(existingMessageStatus, messageStatusObj, messageStatusRepository, res, `Message ${status} successfully!`, `${status} timestamp entered in the database`);

            }
            else {
                this.responseHandler.sendSuccessResponse(res, 200, "Notification received successfully!", "");
            }

        } catch (error) {
            console.error("Error trace:", error.trace || error);
            console.error("While sending success response:", error);
        }
    }

    // Helper method to update or create message status
    private async handleStatusUpdate(
        existingMessageStatus,
        messageStatusObj,
        messageStatusRepository,
        res,
        successMessage,
        logMessage
    ) {
        if (existingMessageStatus) {
            await messageStatusRepository.update(messageStatusObj, { where: { chatMessageId: messageStatusObj.chatMessageId } });
        } else {
            await messageStatusRepository.create(messageStatusObj);
        }
        Logger.instance().log(logMessage);
        this.responseHandler.sendSuccessResponse(res, 200, successMessage, "");
    }

    receiveMessage = async (req, res) => {
        console.log("receiveMessage webhook");
        try {

            const clientEnvironmentProviderService = req.container.resolve(ClientEnvironmentProviderService);
            const clientName = await clientEnvironmentProviderService.getClientEnvironmentVariable("Name");
            console.log("Client Name:", clientName);
            const entityManagerProvider = req.container.resolve(EntityManagerProvider);
            const chatMessageRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService,clientName)).getRepository(ChatMessage);
            const messageStatusRepostiory = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService, clientName)).getRepository(MessageStatus);
            const clientAuthenticatorService: clientAuthenticator = req.container.resolve(req.params.channel + '.authenticator');
            await clientAuthenticatorService.authenticate(req,res);
            let userPlatformId = null;
            let platformUserName = null;
            const platformMessageService: platformServiceInterface = req.container.resolve(req.params.channel);
            platformMessageService.res = res;
            if (req.params.channel === "telegram"){
                [userPlatformId ,platformUserName] = await this.getTelegramUserID(req.body);
            }
            else if (req.params.channel === "REAN_SUPPORT" ||
                    req.params.channel === "SNEHA_SUPPORT"){
                userPlatformId = req.body.phoneNumber.toString();
            }
            if (req.body.statuses) {
                this.sendSuccessMessage(chatMessageRepository, messageStatusRepostiory, res,req.body.statuses);

                // console.log("request.body", req.body);
            }
            else {
                const consentRequirement = await TenantSettingService.isConsentEnabled(
                    clientName,
                    this.apiKey,
                    this.reanBackendUrl
                );
                console.log("Consent feature is ", consentRequirement);
                const validChannels = ["REAN_SUPPORT", "slack", "SNEHA_SUPPORT", "api"];
                if (!validChannels.includes(req.params.channel)) {
                    this.responseHandler.sendSuccessResponse(res, 200, 'Message received successfully!', "");
                }
                const [firstTimeUser,patientUSerId ]  = await this.checkFirstTimeUser(req, userPlatformId);
                if (consentRequirement && req.params.channel === "telegram"){
                    console.log("Processing the consent message for telegram");
                    await this.handleConsentMessage(req, res,req.body,"inline_keyboard",req.params.channel,firstTimeUser, platformMessageService);
                }
                else if (req.params.channel === "api"){
                    const response = await platformMessageService.handleMessage(req.body, req.params.channel);
                    return res.status(200).send(response);
                }
                else {
                    await this.handelRequestWithoutConsent(
                        firstTimeUser,
                        patientUSerId,
                        req,
                        entityManagerProvider,
                        userPlatformId,
                        platformUserName,
                        req.body,
                        platformMessageService);
                }
            }
        }
        catch (error) {
            console.log("in error", error);
            this.errorHandler.handleControllerError(error, res, req);

        }
    };

    async  handelRequestWithoutConsent(
        firstTimeUser,
        patientUserId,
        req,
        entityManagerProvider,
        userPlatformId,
        platformUserName,
        reqVariable,
        platformMessageService: platformServiceInterface) {
        try {
            const registrationService: Registration = req.container.resolve(Registration);
            const validChannels = ["telegram","Telegram","whatsappMeta","whatsappWati","Whatsapp","REAN_SUPPORT","SNEHA_SUPPORT"];
            if (validChannels.includes(req.params.channel) && (firstTimeUser || !patientUserId)) {
                const results = await registrationService.getPatientUserId(req.params.channel, userPlatformId, platformUserName);
                await registrationService.wrapperRegistration(entityManagerProvider,userPlatformId, platformUserName,req.params.channel,results.patientUserId);
            }
            await platformMessageService.handleMessage(reqVariable, req.params.channel);
        } catch (error) {
            console.log("[WebhookController] Error in handelRequestWithoutConsent:", error);
        }
    }

    private async handleConsentMessage(req: any, res: any, handleReqVariable, buttonKeyName, channel, firstTimeUser,
        platformMessageService: platformServiceInterface) {
        try {
            const clientEnvironmentProviderService = await req.container.resolve(ClientEnvironmentProviderService);
            const clientName = await  clientEnvironmentProviderService.getClientEnvironmentVariable("Name");
            console.log(clientName);
            console.log("Here in handle consent Message");
            const entityManagerProvider = req.container.resolve(EntityManagerProvider);
            const consentRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService, clientName)).getRepository(ConsentInfo);
            const [userId, consentReply, languageCode] = await this.getUserIdAndLanguagecode(handleReqVariable, channel, req);
            let consentRequired = true;

            console.log("Handling the consent message flow", userId, consentReply, languageCode, firstTimeUser);

            // Check if consent is required
            if (firstTimeUser || consentReply === "consent_no") {
                consentRequired = true;
            } else {
                consentRequired = await this.checkConsentRequired(req, userId);
            }

            // NEW: For first-time users, show language selection first
            if (firstTimeUser && !consentReply) {
                this.consentService.sendLanguageSelectionMessage(req, userId, buttonKeyName);
            }

            // Handle language selection callback
            else if (consentReply && consentReply.startsWith("language_select-")) {
                this.consentService.handleConsentRequest(req, userId, consentReply, languageCode, consentRepository, res, buttonKeyName);
            }

            // Handle consent flow (existing logic)
            else {
                if (consentRequired && consentReply !== "consent_yes") {
                    this.consentService.handleConsentRequest(req, userId, consentReply, languageCode, consentRepository, res, buttonKeyName);
                }
                else {
                    platformMessageService.handleMessage(handleReqVariable, req.params.channel);
                }
            }
        } catch (error) {
            console.log("Error in handleConsentMessage", error);
        }
    }

    async getUserIdAndLanguagecode(reqBody, channel, req) {
        try {
            const clientEnvironmentProviderService = req.container.resolve(ClientEnvironmentProviderService);
            let userId = null;
            let consentReply  = null;
            let languageCode = await clientEnvironmentProviderService.getClientEnvironmentVariable("DefaultLanguage");
            if (channel === "whatsappMeta"){
                if (reqBody.messages[0].type === 'interactive'){
                    const interactiveType = reqBody.messages[0].interactive.type;
                    consentReply = reqBody.messages[0]?.interactive[interactiveType]?.id;

                    if (consentReply) {

                        // Handle both language_select-{code} and consent_changeLanguge-{code}
                        if (consentReply.includes("-")) {
                            languageCode = consentReply.split("-")[1];
                        }
                    }

                    if (!languageCode) {
                        languageCode = await clientEnvironmentProviderService.getClientEnvironmentVariable("DefaultLanguage");
                    }

                    userId = reqBody.messages[0].from;
                } else {
                    userId = reqBody.messages[0].from;
                }
            } else if (channel === "telegram") {
                if (reqBody.callback_query) {
                    consentReply = reqBody.callback_query.data;

                    // Handle both language_select-{code} and consent_changeLanguge-{code}
                    if (consentReply && consentReply.includes("-")) {
                        languageCode = consentReply.split("-")[1];
                    }
                    if (!languageCode){
                        languageCode = await clientEnvironmentProviderService.getClientEnvironmentVariable("DefaultLanguage");
                    }

                    userId = reqBody.callback_query.message.chat.id;
                } else {
                    userId = reqBody.message.chat.id;
                }
            }
            const userLanguageService = req.container.resolve(UserLanguage);
            const storedLanguage = await userLanguageService.getPreferredLanguageofSession(userId);

            if (storedLanguage && storedLanguage !== "null") {
                languageCode = storedLanguage;
            }

            return [userId, consentReply, languageCode];
        } catch (error) {
            console.log("Error in getUserIdAndLanguagecode", error);
        }
    }

    async getTelegramUserID(reqBody)
    {
        try {
            let userId = null;
            let userName = null;
            if (reqBody.callback_query){
                userId = reqBody.callback_query.message.chat.id?.toString();
                userName = reqBody.callback_query.message.chat.first_name;
            }
            else {
                userId = reqBody.message.chat.id?.toString();
                userName = reqBody.message.chat.first_name;

            }
            return [userId ,userName];
        }
        catch (error) {
            console.log("While getting telegram ID", error);

        }

    }

    authenticateMetaWhatsappWebhook = async (req, res) => {
        console.log("meta whatsapp webhook verification");
        try {
            this.responseHandler.sendSuccessResponseForWhatsappAPI(res,200,req);
        }
        catch (error) {
            console.log("in error", error);
            this.errorHandler.handleControllerError(error, res, req);
        }

    };

    receiveMessageMetaWhatsapp = async (req, res) => {
        try {
            let logMessage = '';
            const clientEnvironmentProviderService = req.container.resolve(ClientEnvironmentProviderService);
            const entityManagerProvider = req.container.resolve(EntityManagerProvider);
            const clientName = await clientEnvironmentProviderService.getClientEnvironmentVariable("Name");
            const chatMessageRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService,clientName)).getRepository(ChatMessage);
            const messageStatusRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService, clientName)).getRepository(MessageStatus);
            const clientAuthenticatorService: clientAuthenticator = req.container.resolve(req.params.channel + '.authenticator');
            await clientAuthenticatorService.authenticate(req,res);
            const statuses = req.body.entry[0].changes[0].value.statuses;
            const platformMessageService: platformServiceInterface = req.container.resolve(req.params.channel);
            const consentActivation = await TenantSettingService.isConsentEnabled(
                clientName,
                this.apiKey,
                this.reanBackendUrl
            );
            let userPlatformId = null;
            let platformUserName = null;
            if (statuses) {
                logMessage = `Handling the ${statuses[0].status} for Meta Whatsapp for message with id: ${statuses[0].id}`;
                Logger.instance().log(logMessage);
                if (statuses[0].status === "failed") {
                    console.log(req.body);
                    console.log(statuses[0].errors[0].title);
                }
                await this.sendSuccessMessage(chatMessageRepository, messageStatusRepository, res,statuses);
            }
            else {
                logMessage = `Processing recieve message WhatsApp Meta webhook for ${clientName}`;
                Logger.instance().log(logMessage);
                if (req.params.channel !== "REAN_SUPPORT" &&
                req.params.channel !== "slack" &&
                req.params.channel !== "SNEHA_SUPPORT") {
                    this.responseHandler.sendSuccessResponse(res, 200, 'Message received successfully!', "");
                }
                if (req.params.channel === "whatsappMeta"){
                    userPlatformId = req.body.entry[0].changes[0].value.messages[0].from;
                    platformUserName = req.body.entry[0].changes[0].value.contacts[0].profile.name;
                    const isBlocked = await this.blockUserService.isUserBlocked(req, userPlatformId);
                    if (isBlocked) {
                        console.log(`User ${userPlatformId} is blocked. `);
                        return;
                    }
                }
                const [firstTimeUser ,ehrSystemCode ]  = await this.checkFirstTimeUser(req, userPlatformId);
                if (consentActivation &&  req.params.channel === "whatsappMeta"){
                    console.log("Processing the consent message for whatsapp");
                    await this.handleConsentMessage(req, res,req.body.entry[0].changes[0].value, "interactivebuttons", req.params.channel,firstTimeUser, platformMessageService);
                }
                else {
                    this.handelRequestWithoutConsent(firstTimeUser,ehrSystemCode,req,entityManagerProvider,userPlatformId, platformUserName, req.body.entry[0].changes[0].value, platformMessageService);
                }
            }
        }
        catch (error) {
            console.log("in error", error);
            this.errorHandler.handleControllerError(error, res, req);
        }
    };

    receiveMessageWatiWhatsapp = async (req, res) =>{
        try {
            const clientEnvironmentProviderService = req.container.resolve(ClientEnvironmentProviderService);
            const entityManagerProvider = req.container.resolve(EntityManagerProvider);
            const clientName = await clientEnvironmentProviderService.getClientEnvironmentVariable("Name");
            const chatMessageRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService, clientName)).getRepository(ChatMessage);
            const messageStatusRepository = (await entityManagerProvider.getEntityManager(clientEnvironmentProviderService, clientName)).getRepository(MessageStatus);
            console.log("Wati Client Name:", clientName);
            if (req.body.statusString === "SENT" && req.body.type === "template"){
                this.responseHandler.sendSuccessResponse(res, 200, "Sent status read", "");
                await this.sleep(5000);
                const whatsappMessageId = req.body.whatsappMessageId;
                await chatMessageRepository.update({ responseMessageID: whatsappMessageId }, { where: { responseMessageID: req.body.localMessageId } })
                    .then(() => { console.log("DB Updated with Whatsapp Response ID"); })
                    .catch(error => console.log("error on update", error));

            } else if (req.body.statusString === "SENT" && req.body.owner === false) {
                this.responseHandler.sendSuccessResponse(res, 200, 'Message received successfully!', "");
                const clientAuthenticatorService: clientAuthenticator = req.container.resolve(req.params.channel + '.authenticator');
                await clientAuthenticatorService.authenticate(req, res);
                const platformMessageService: platformServiceInterface = req.container.resolve(req.params.channel);
                platformMessageService.handleMessage(req.body, req.params.channel);
            } else {

                // Logs have been added to track the status will be removed in next release
                console.log(req.body.statusString);

                // Will handle the status strings here to update in the DB
                const statuses = [{
                    "id"        : req.body.whatsappMessageId,
                    "status"    : req.body.statusString.toLowerCase(),
                    "timestamp" : req.body.timestamp,
                }];
                await this.sendSuccessMessage(chatMessageRepository, messageStatusRepository, res, statuses);
            }
        } catch (error) {
            console.log("error in Wati message handler", error);
            this.errorHandler.handleControllerError(error, res, req);
        }
    };

    receiveMessageOldNumber = async (req, res) => {
        console.log("receiveMessageold webhook");
        try {
            this.responseHandler.sendSuccessResponse(res, 200, 'Message received successfully!', "");
            if (req.body.statuses) {

                // status = sent, received & read
            }
            else {
                // eslint-disable-next-line max-len
                // const response_message = "We have migrated REAN Health Guru to a new number. Click this link to chat with REAN Health Guru. Link: https://api.whatsapp.com/send/?phone=15712152682&text=Hey&app_absent=0";
                const platformMessageService: platformServiceInterface = req.container.resolve('whatsapp');
                platformMessageService.handleMessage(req.body, req.params.client);
            }
        }
        catch (error) {
            console.log("in error", error);
            this.errorHandler.handleControllerError(error, res, req);
        }
    };

    sleep = async (ms) => {
        return new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    };

    updateBlockStatus = async (req, res) => {
        try {

            const taskId = req.params.task_id;
            const status = req.query.block_status;

            const blockStatus =
                status === true ||
                status === "true" ||
                status === "blocked";

            const clientEnvironmentProviderService = req.container.resolve(ClientEnvironmentProviderService);
            const entityManagerProvider = req.container.resolve(EntityManagerProvider);

            const clientName = await clientEnvironmentProviderService.getClientEnvironmentVariable("Name");

            const entityManager = await entityManagerProvider.getEntityManager(
                clientEnvironmentProviderService,
                clientName
            );

            const contactListRepository = entityManager.getRepository(ContactList);
            const blockListRepository = entityManager.getRepository(BlockList);
            const contact = await contactListRepository.findOne({
                where: { cmrChatTaskID: taskId }
            });

            if (!contact) {
                return this.responseHandler.sendFailureResponse(res, 404, "Contact not found for task", req);
            }

            const userPlatformId = contact.mobileNumber;

            if (blockStatus) {

                const existingUser = await blockListRepository.findOne({
                    where: { userPlatformID: userPlatformId }
                });

                if (!existingUser) {
                    await blockListRepository.create({
                        userPlatformID: userPlatformId
                    });
                }

                Logger.instance().log(`User ${userPlatformId} added to block list`);

            } else {

                await blockListRepository.destroy({
                    where: { userPlatformID: userPlatformId }
                });

                Logger.instance().log(`User ${userPlatformId} removed from block list`);
            }

            return this.responseHandler.sendSuccessResponse(
                res,
                200,
                "Block status updated successfully",
                ""
            );

        } catch (error) {
            console.log("Error updating block status", error);
            this.errorHandler.handleControllerError(error, res, req);
        }
    };

}
