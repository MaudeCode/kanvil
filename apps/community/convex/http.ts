import { httpRouter } from "convex/server";
import { authComponent, createAuth } from "./auth";
import { communityAuthBasePath } from "./auth.config";
import { readCommunityAuthConfig } from "./authEnv";

const http = httpRouter();

authComponent.registerRoutesLazy(http, createAuth, {
  basePath: communityAuthBasePath,
  cors: true,
  trustedOrigins: () => [...readCommunityAuthConfig().trustedOrigins],
});

export default http;
