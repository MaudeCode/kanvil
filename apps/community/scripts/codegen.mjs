import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");

execFileSync("convex", ["codegen", "--system-udfs", "--typecheck=disable"], {
  cwd: appRoot,
  stdio: "inherit",
});

// `convex codegen --system-udfs` runs offline without a deployment and omits the
// component reference generated from `convex/convex.config.ts`. Append the exact
// Better Auth component export that `convex dev` generates so offline builds and
// tests stay strongly typed without cloud credentials.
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
    `${apiDts.trimEnd()}\nexport declare const components: {\n  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;\n};\n`,
  );
}
