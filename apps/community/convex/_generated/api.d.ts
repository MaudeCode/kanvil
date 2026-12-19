/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import type * as access from "../access.js";
import type * as attachmentActions from "../attachmentActions.js";
import type * as attachments from "../attachments.js";
import type * as auth from "../auth.js";
import type * as authEnv from "../authEnv.js";
import type * as authMail from "../authMail.js";
import type * as authz from "../authz.js";
import type * as canonical from "../canonical.js";
import type * as comments from "../comments.js";
import type * as crons from "../crons.js";
import type * as exampleContent from "../exampleContent.js";
import type * as http from "../http.js";
import type * as imageSanitizer from "../imageSanitizer.js";
import type * as mail from "../mail.js";
import type * as merges from "../merges.js";
import type * as moderation from "../moderation.js";
import type * as notificationActions from "../notificationActions.js";
import type * as notifications from "../notifications.js";
import type * as participants from "../participants.js";
import type * as participantsHelpers from "../participantsHelpers.js";
import type * as policy from "../policy.js";
import type * as portal from "../portal.js";
import type * as redaction from "../redaction.js";

/**
 * A utility for referencing Convex functions in your app's API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
declare const fullApi: ApiFromModules<{
  access: typeof access;
  attachmentActions: typeof attachmentActions;
  attachments: typeof attachments;
  auth: typeof auth;
  authEnv: typeof authEnv;
  authMail: typeof authMail;
  authz: typeof authz;
  canonical: typeof canonical;
  comments: typeof comments;
  crons: typeof crons;
  exampleContent: typeof exampleContent;
  http: typeof http;
  imageSanitizer: typeof imageSanitizer;
  mail: typeof mail;
  merges: typeof merges;
  moderation: typeof moderation;
  notificationActions: typeof notificationActions;
  notifications: typeof notifications;
  participants: typeof participants;
  participantsHelpers: typeof participantsHelpers;
  policy: typeof policy;
  portal: typeof portal;
  redaction: typeof redaction;
}>;
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;
export declare const components: {
  auth: import("@convex-dev/auth/_generated/component").ComponentApi<"auth">;
  authEmail: import("@convex-dev/auth/components/email/_generated/component.js").ComponentApi<"authEmail">;
  authPasskey: import("@convex-dev/auth/components/passkey/_generated/component.js").ComponentApi<"authPasskey">;
  authGithub: import("@convex-dev/auth/components/github/_generated/component.js").ComponentApi<"authGithub">;
  authGoogle: import("@convex-dev/auth/components/google/_generated/component.js").ComponentApi<"authGoogle">;
};
