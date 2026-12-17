import { httpRouter } from "convex/server";
import { serveAttachment, serveAttachmentOptions } from "./attachments";
import { authComponent, createAuth } from "./auth";
import { communityAuthBasePath } from "./auth.config";
import { readCommunityAuthConfig } from "./authEnv";
import { handleOneClickUnsubscribe } from "./notifications";
import { COMMUNITY_ATTACHMENTS_BASE_PATH, COMMUNITY_NOTIFICATIONS_BASE_PATH } from "./policy";

const http = httpRouter();

authComponent.registerRoutesLazy(http, createAuth, {
  basePath: communityAuthBasePath,
  cors: true,
  trustedOrigins: () => [...readCommunityAuthConfig().trustedOrigins],
});

http.route({
  pathPrefix: `${COMMUNITY_ATTACHMENTS_BASE_PATH}/`,
  method: "GET",
  handler: serveAttachment,
});

http.route({
  pathPrefix: `${COMMUNITY_ATTACHMENTS_BASE_PATH}/`,
  method: "OPTIONS",
  handler: serveAttachmentOptions,
});

http.route({
  path: `${COMMUNITY_NOTIFICATIONS_BASE_PATH}/unsubscribe`,
  method: "POST",
  handler: handleOneClickUnsubscribe,
});

export default http;
