import { createHash } from "node:crypto";
import { registerEmail } from "@convex-dev/auth/components/email/test";
import githubTest, { registerGithubOauth } from "@convex-dev/auth/components/github/test";
import { registerGoogleOauth } from "@convex-dev/auth/components/google/test";
import { registerPasskey } from "@convex-dev/auth/components/passkey/test";
import { registerCore, sessionIdentity } from "@convex-dev/auth/test";
import { convexTest } from "convex-test";
import { componentsGeneric, makeFunctionReference } from "convex/server";

export { sessionIdentity };

export function registerConvexAuthComponents(t) {
  registerCore(t, "auth");
  registerEmail(t, "authEmail");
  registerPasskey(t, "authPasskey");
  registerGithubOauth(t, "authGithub");
  registerGoogleOauth(t, "authGoogle");
}

export async function insertOAuthTicket(t, provider, args) {
  const componentName = provider === "github" ? "authGithub" : "authGoogle";
  const components = componentsGeneric();
  await t.mutation(components[componentName].provider.createTicket, args);
}

export async function runGithubOauthCallback(args) {
  const tGithub = convexTest(githubTest.schema, githubTest.modules);
  const createAuthRequest = makeFunctionReference(
    "provider:_internal_dangerous_createAuthorizationRequest",
  );
  await tGithub.mutation(createAuthRequest, {
    stateHash: args.stateHash,
    redirectTo: args.redirectTo,
    codeVerifier: args.codeVerifier ?? "test-pkce-verifier",
  });
  const response = await tGithub.fetch(`/callback?${args.query}`);
  let encryptedPayload = null;
  const location = response.headers.get("Location");
  if (location) {
    const ticketCode = new URL(location).searchParams.get("convexAuthCode");
    if (ticketCode) {
      const claimTicket = makeFunctionReference("provider:claimTicket");
      const ticketCodeHash = createHash("sha256").update(ticketCode, "utf8").digest("hex");
      const claimed = await tGithub.mutation(claimTicket, {
        stateHash: args.stateHash,
        ticketCodeHash,
      });
      encryptedPayload = claimed?.encryptedPayload ?? null;
    }
  }
  return { response, encryptedPayload };
}
