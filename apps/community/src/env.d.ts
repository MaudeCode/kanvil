/// <reference types="vite-plus/client" />

interface ImportMetaEnv {
  readonly VITE_CONVEX_URL?: string;
  readonly VITE_CONVEX_SITE_URL?: string;
  readonly VITE_PORTAL_NAME?: string;
  readonly VITE_PORTAL_BRAND_MARK_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
