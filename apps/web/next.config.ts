import { loadEnvConfig } from "@next/env";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { NextConfig } from "next";

loadEnvConfig(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR?.trim() || ".next",
  allowedDevOrigins: ["127.0.0.1"],
  transpilePackages: [
    "@promptlab/contracts",
    "@promptlab/db",
    "@promptlab/providers",
  ],
  // pdfjs loads its fake worker with a dynamic import relative to its own
  // file; bundling it into a server chunk breaks that import and every PDF
  // upload fails as SOURCE_PDF_INVALID. Load it from node_modules instead.
  serverExternalPackages: ["pdfjs-dist"],
  poweredByHeader: false,
  reactStrictMode: true,
  webpack(config) {
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

export default nextConfig;
