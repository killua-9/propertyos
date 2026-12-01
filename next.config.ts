import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Document uploads go through server actions (max 20 MB per file).
  experimental: { serverActions: { bodySizeLimit: "21mb" } },
};

export default nextConfig;
