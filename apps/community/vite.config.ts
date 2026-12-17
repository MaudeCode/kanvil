import { defineConfig, type Plugin } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { findLeakedViteEnvVars } from "./scripts/deploy-policy.ts";

function refuseLeakedViteSecrets(): Plugin {
  return {
    name: "kanvil-community-refuse-leaked-vite-secrets",
    buildStart() {
      const leaked = findLeakedViteEnvVars(process.env);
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
