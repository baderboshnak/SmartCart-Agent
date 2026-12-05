import type { NextConfig } from 'next';

// The project root is explicit so unrelated lockfiles in parent folders are ignored.
const projectRoot = process.cwd();
const checkoutBrowserFiles = [
  './node_modules/@sparticuz/chromium/bin/**/*',
  // Playwright resolves this manifest at runtime, beyond Next.js file tracing.
  './node_modules/playwright-core/browsers.json'
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  logging: {
    browserToTerminal: false,
    // SmartCart summarizes these routes and records the individual steps in its own log.
    incomingRequests: { ignore: [/^\/api\/(?:agent|cart|sessions|voice\/(?:token|trace))(?:\?|$)/u] }
  },
  turbopack: { root: projectRoot },
  outputFileTracingRoot: projectRoot,
  // Server-only SDKs stay as Node.js modules instead of being bundled.
  serverExternalPackages: ['mongodb', '@google/genai', 'playwright', 'playwright-core', '@sparticuz/chromium'],
  outputFileTracingIncludes: {
    '/api/checkout/login': checkoutBrowserFiles,
    '/api/checkout/transfer': checkoutBrowserFiles
  },
  async headers() {
    return [{
      source: '/(.*)',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'same-origin' },
        { key: 'X-Frame-Options', value: 'DENY' }
      ]
    }];
  }
};

export default nextConfig;
