import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");

execFileSync("convex", ["codegen", "--system-udfs", "--typecheck=disable"], {
  cwd: appRoot,
  stdio: "inherit",
});

// `convex codegen --system-udfs` runs offline without a deployment and omits the
// component references generated from `convex/convex.config.ts`. Append the exact
// Convex Auth v2 component exports that `convex dev` generates so offline builds
// and tests stay strongly typed without cloud credentials.
const apiJsPath = resolve(appRoot, "convex/_generated/api.js");
const apiJs = readFileSync(apiJsPath, "utf8");
if (!apiJs.includes("componentsGeneric")) {
  writeFileSync(
    apiJsPath,
    apiJs
      .replace(
        'import { anyApi } from "convex/server";',
        'import { anyApi, componentsGeneric } from "convex/server";',
      )
      .replace(
        "export const internal = anyApi;",
        "export const internal = anyApi;\nexport const components = componentsGeneric();",
      ),
  );
}

const apiDtsPath = resolve(appRoot, "convex/_generated/api.d.ts");
const apiDts = readFileSync(apiDtsPath, "utf8");
if (!apiDts.includes("export declare const components:")) {
  writeFileSync(
    apiDtsPath,
    `${apiDts.trimEnd()}\nexport declare const components: {\n` +
      `  auth: import("@convex-dev/auth/_generated/component").ComponentApi<"auth">;\n` +
      `  authEmail: import("@convex-dev/auth/components/email/_generated/component.js").ComponentApi<"authEmail">;\n` +
      `  authPasskey: import("@convex-dev/auth/components/passkey/_generated/component.js").ComponentApi<"authPasskey">;\n` +
      `  authGithub: import("@convex-dev/auth/components/github/_generated/component.js").ComponentApi<"authGithub">;\n` +
      `  authGoogle: import("@convex-dev/auth/components/google/_generated/component.js").ComponentApi<"authGoogle">;\n` +
      `};\n`,
  );
}
