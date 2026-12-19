import type { TestConvex, TestConvexForDataModel } from "convex-test";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import { vi } from "vite-plus/test";
import { api } from "../convex/_generated/api";
import type { DataModel } from "../convex/_generated/dataModel";
import {
  insertOAuthTicket,
  registerConvexAuthComponents,
  runGithubOauthCallback,
  sessionIdentity,
} from "./register-convex-auth.mjs";

export const communityConvexModules = import.meta.glob([
  "../convex/**/*.ts",
  "!../convex/**/*.test.ts",
]);

export { insertOAuthTicket, runGithubOauthCallback, sessionIdentity };

export function registerConvexAuth(t: TestConvex<SchemaDefinition<GenericSchema, boolean>>): void {
  if (!process.env.CONVEX_CLOUD_URL) {
    process.env.CONVEX_CLOUD_URL = "https://community-convex.example.test";
  }
  registerConvexAuthComponents(t);
}

export async function flushScheduledAuthMail(
  t: Pick<TestConvexForDataModel<DataModel>, "finishInProgressScheduledFunctions">,
  until?: () => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (vi.isFakeTimers()) {
      const savedNow = Date.now();
      vi.advanceTimersByTime(1);
      vi.setSystemTime(savedNow);
    } else {
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 5 : 10));
    }
    await t.finishInProgressScheduledFunctions();
    if (!until || until()) return;
  }
}

export function extractMagicLinkUrl(text: string): string | null {
  const match = /https?:\/\/[^\s"'<>]+sign-in-with-link[^\s"'<>]*/.exec(text);
  return match?.[0] ?? null;
}

export function extractMagicLinkCode(text: string): string | null {
  const rawUrl = extractMagicLinkUrl(text);
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.searchParams.get("code");
  } catch {
    return null;
  }
}

let ipCounter = 1;

function nextTestIp(): string {
  const octet = ((ipCounter++ - 1) % 250) + 1;
  return `198.51.100.${octet}`;
}

export async function signInMemberWithMagicLink(
  t: TestConvexForDataModel<DataModel>,
  email: string,
  sentLinks: readonly string[],
  options?: { ip?: string; displayName?: string },
) {
  const beforeCount = sentLinks.length;
  const started = await t
    .withRequestMetadata({ ip: options?.ip ?? nextTestIp() })
    .mutation(api.auth.sendEmailMagicLink, { email });
  if (!started.success) {
    throw new Error(`sendEmailMagicLink failed for ${email}: ${started.userError.error}`);
  }
  await flushScheduledAuthMail(t, () => sentLinks.length > beforeCount);
  const linkUrl = sentLinks[sentLinks.length - 1];
  if (sentLinks.length <= beforeCount || !linkUrl) {
    throw new Error(`Expected magic link email for ${email}`);
  }
  const emailCode = extractMagicLinkCode(linkUrl);
  if (!emailCode) {
    throw new Error(`Magic link URL did not contain code: ${linkUrl}`);
  }
  const completed = await t.mutation(api.auth.signInWithEmailMagicLink, {
    emailCode,
    browserBinding: started.browserBinding,
  });
  if (completed.status !== "complete") {
    throw new Error(`signInWithEmailMagicLink failed for ${email}: ${completed.userError.error}`);
  }
  const identity = sessionIdentity(completed.tokens);
  const client = t.withIdentity(identity);
  const participant = options?.displayName
    ? await client.mutation(api.participants.updateDisplayName, {
        displayName: options.displayName,
      })
    : await client.mutation(api.auth.ensureParticipant, {});
  return {
    authUserId: completed.tokens.userId,
    sessionId: identity.subject,
    accessToken: completed.tokens.accessToken,
    refreshToken: completed.tokens.refreshToken,
    tokens: completed.tokens,
    identity,
    client,
    participant,
  };
}
