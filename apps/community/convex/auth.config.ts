import { getAuthConfigProvider } from "@convex-dev/better-auth/auth-config";
import type { AuthConfig } from "convex/server";

export const communityAuthBasePath = "/api/community-auth";

export function createCommunityAuthConfig(convexSiteUrl?: string): AuthConfig {
  if (convexSiteUrl) {
    const normalized = convexSiteUrl.replace(/\/+$/, "");
    return {
      providers: [
        {
          type: "customJwt",
          issuer: normalized,
          applicationID: "convex",
          algorithm: "RS256",
          jwks: `${normalized}${communityAuthBasePath}/convex/jwks`,
        },
      ],
    };
  }
  return {
    providers: [getAuthConfigProvider({ basePath: communityAuthBasePath })],
  };
}

export default createCommunityAuthConfig();
