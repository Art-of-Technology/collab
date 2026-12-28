/** @type {import('next').NextConfig} */
const nextConfig = {
  // Enable standalone output for Docker optimization
  output: 'standalone',
  // Published docs are read from disk at run time (src/lib/docs.ts); standalone output ships only the files it traced.
  outputFileTracingIncludes: { '/**': ['./content/docs/**/*'] },
  // Adding .md to a docs address gives that page as plain Markdown (src/app/docs/raw).
  async rewrites() {
    return [
      { source: '/docs.md', destination: '/docs/raw/index' },
      { source: '/docs/:path(.*)\\.md', destination: '/docs/raw/:path' },
    ];
  },

  webpack: (config, { isServer }) => {
    if (!isServer) {
      // Don't attempt to load these server-only modules on the client
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
        child_process: false,
        path: false,
        os: false,
      };
    }
    return config;
  },
  experimental: {
    // Add bodyParser settings for handling larger file uploads
    serverActions: {
      bodySizeLimit: '10mb',
    },
  },
  // External packages that should be transpiled by the server
  serverExternalPackages: [
    '@prisma/client',
    'bcrypt',
    // Server-only and large: kept out of the bundle so it does not add to the build's memory use.
    '@modelcontextprotocol/server',
    // The server's sanitizer and its DOM library: loaded from node_modules at run time. Bundling the DOM library
    // took the build past its memory limit.
    'isomorphic-dompurify',
    'jsdom',
  ],
  images: {
    // Keep SVG optimization available for callers that have not opted out.
    // Fixed logos use per-image unoptimized to retain gateway identity on raw
    // asset requests; see tests/security/local-svg-images.test.cjs.
    dangerouslyAllowSVG: true,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    // Only our own pictures go through the image service. Pictures from outside use `unoptimized`, so the browser
    // loads them directly.
    remotePatterns: [],
  },
  // Remove old API config as App Router uses different mechanism
}

// Injected content via Sentry wizard below

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withSentryConfig } = require("@sentry/nextjs");

const config = withSentryConfig(
  nextConfig,
  {
    // For all available options, see:
    // https://www.npmjs.com/package/@sentry/webpack-plugin#options

    // Neither CI nor the release build passes a Sentry token, so source maps were made and never uploaded. Making them
    // took the server compile to 2.8 GB of the 3 GB heap the builder allows; without them it peaks at 1.7 GB
    // (measured on 16 Nov 2026 for CLB-516). Switch them on again only together with a token and that memory.
    sourcemaps: { disable: true },

    org: "stech-technology-uk-limited",
    project: "collab",

    // Only print logs for uploading source maps in CI
    silent: !process.env.CI,

    // For all available options, see:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

    // Upload a larger set of source maps for prettier stack traces (increases build time)
    widenClientFileUpload: true,

    // Uncomment to route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
    // This can increase your server load as well as your hosting bill.
    // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
    // side errors will fail.
    // tunnelRoute: "/monitoring",

    // Automatically tree-shake Sentry logger statements to reduce bundle size
    disableLogger: true,

    // Enables automatic instrumentation of Vercel Cron Monitors. (Does not yet work with App Router route handlers.)
    // See the following for more information:
    // https://docs.sentry.io/product/crons/
    // https://vercel.com/docs/cron-jobs
    automaticVercelMonitors: true,
  }
);

module.exports = Object.assign(async (phase) => {
  const { PHASE_PRODUCTION_BUILD } = await import('next/constants.js');
  return {
    ...config,
    // Clean release builds type-check every file without keeping an incremental cache in the 3 GiB heap.
    typescript: {
      tsconfigPath: phase === PHASE_PRODUCTION_BUILD ? 'tsconfig.build.json' : 'tsconfig.json',
    },
  };
}, config);
