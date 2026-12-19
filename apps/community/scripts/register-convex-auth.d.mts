import type { TestConvex, TestConvexForDataModel } from "convex-test";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import type { DataModel } from "../convex/_generated/dataModel";

export declare function sessionIdentity(tokens: { accessToken: string }): { subject: string };

export declare function registerConvexAuthComponents(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
): void;

export declare function insertOAuthTicket(
  t: TestConvexForDataModel<DataModel>,
  provider: "github" | "google",
  args: {
    stateHash: string;
    ticketCodeHash: string;
    encryptedPayload: string;
  },
): Promise<void>;

export declare function runGithubOauthCallback(args: {
  stateHash: string;
  redirectTo: string;
  query: string;
  codeVerifier?: string;
}): Promise<{ response: Response; encryptedPayload: string | null }>;
