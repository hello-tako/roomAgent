/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SURFACE?: string;
  readonly VITE_BRAND_ENV?: string;
  readonly VITE_CONSOLE_URL?: string;
  readonly VITE_MOCK_HINTS?: string;
  readonly VITE_EMAIL_AUTH?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
