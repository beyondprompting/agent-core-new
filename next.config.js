/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  env: {
    // Same rule as app/lib/qa-visual/server/enabled.ts, readable by client components
    // (the QA Visual tab). Evaluated when the app is started or built.
    NEXT_PUBLIC_QA_VISUAL_ENABLED:
      process.env.NODE_ENV === "development" ||
      process.env.QA_VISUAL_ENABLED === "true"
        ? "true"
        : "false",
  },
};

module.exports = nextConfig;
