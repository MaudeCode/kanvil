import { convexAuthProvider } from "@convex-dev/auth/server";
import type { AuthConfig } from "convex/server";

export function createCommunityAuthConfig(): AuthConfig {
  if (!process.env.CONVEX_CLOUD_URL) {
    return { providers: [] };
  }
  return {
    providers: [convexAuthProvider()],
  };
}

export default createCommunityAuthConfig();
