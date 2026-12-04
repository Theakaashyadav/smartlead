import type { NextConfig } from 'next';
const config: NextConfig = {
  output: 'standalone',
  outputFileTracingExcludes: {
    '/*': ['./data/**/*', '.env.admin-phone', '.env.hostinger', '.env.sheet-preview'],
  },
  outputFileTracingIncludes: {
    '/*': ['.puppeteerrc.cjs', 'scripts/whatsapp-creative-ocr.mjs', ...(process.env.WHATSAPP_LOGIN_MODE && process.env.WHATSAPP_LOGIN_MODE !== 'socket' ? ['node_modules/.cache/puppeteer/**/*'] : []), 'src/generated/mongo/**/*', 'src/generated/demo/**/*', ...['tesseract.js','tesseract.js-core','bmp-js','idb-keyval','is-url','node-fetch','regenerator-runtime','wasm-feature-detect','zlibjs','@tesseract.js-data/eng','@tesseract.js-data/hin'].map(name=>`node_modules/${name}/**/*`)],
  },
  logging: { incomingRequests: false, browserToTerminal: false },
  serverExternalPackages: ['baileys', 'pino', 'whatsapp-rust-bridge', 'whatsapp-web.js', 'puppeteer', 'pdfkit', 'exceljs', 'mongodb', 'tesseract.js', 'tesseract.js-core'],
  async headers() { return [{source:'/(.*)', headers:[
    {key:'X-Content-Type-Options',value:'nosniff'},
    {key:'Referrer-Policy',value:'no-referrer'},
    {key:'X-Frame-Options',value:'DENY'},
    {key:'Permissions-Policy',value:'camera=(), microphone=(), geolocation=()'},
    {key:'Strict-Transport-Security',value:'max-age=31536000; includeSubDomains'}
  ]}]; }
};
export default config;
