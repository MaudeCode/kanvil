import auth from "@convex-dev/auth/convex.config.js";
import authEmail from "@convex-dev/auth/components/email/convex.config.js";
import authGithub from "@convex-dev/auth/components/github/convex.config.js";
import authGoogle from "@convex-dev/auth/components/google/convex.config.js";
import authPasskey from "@convex-dev/auth/components/passkey/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    COMMUNITY_GITHUB_CLIENT_ID: v.optional(v.string()),
    COMMUNITY_GITHUB_CLIENT_SECRET: v.optional(v.string()),
    COMMUNITY_GOOGLE_CLIENT_ID: v.optional(v.string()),
    COMMUNITY_GOOGLE_CLIENT_SECRET: v.optional(v.string()),
  },
});

app.use(auth);
app.use(authEmail);
app.use(authPasskey);
app.use(authGithub, {
  httpPrefix: "/oauth/github",
  env: {
    CLIENT_ID: app.env.COMMUNITY_GITHUB_CLIENT_ID,
    CLIENT_SECRET: app.env.COMMUNITY_GITHUB_CLIENT_SECRET,
  },
});
app.use(authGoogle, {
  httpPrefix: "/oauth/google",
  env: {
    CLIENT_ID: app.env.COMMUNITY_GOOGLE_CLIENT_ID,
    CLIENT_SECRET: app.env.COMMUNITY_GOOGLE_CLIENT_SECRET,
  },
});

export default app;
