import { defineConfig, type Plugin } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { findLeakedViteEnvVars, loadDotenvFiles } from "./scripts/deploy-policy.ts";

function refuseLeakedViteSecrets(): Plugin {
  return {
    name: "kanvil-community-refuse-leaked-vite-secrets",
    configResolved(config) {
      const envDir = config.envDir || config.root;
      const dotenvVars = loadDotenvFiles(envDir, config.mode);
      const resolvedEnv: Record<string, string | undefined> = { ...dotenvVars };
      for (const [key, value] of Object.entries(config.env)) {
        if (typeof value === "string") resolvedEnv[key] = value;
      }
      Object.assign(resolvedEnv, process.env);
      const leaked = findLeakedViteEnvVars(resolvedEnv);
      if (leaked.length > 0) {
        throw new Error(
          `Refusing to build @kanvil/community with secret-like VITE_* variables: ${leaked.join(", ")}`,
        );
      }
    },
  };
}

export default defineConfig({
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  plugins: [refuseLeakedViteSecrets(), react(), tailwindcss()],
});
