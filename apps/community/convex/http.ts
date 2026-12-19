import { httpRouter } from "convex/server";
import { serveAttachment, serveAttachmentOptions } from "./attachments";
import { handleOneClickUnsubscribe } from "./notifications";
import { COMMUNITY_ATTACHMENTS_BASE_PATH, COMMUNITY_NOTIFICATIONS_BASE_PATH } from "./policy";

const http = httpRouter();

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
