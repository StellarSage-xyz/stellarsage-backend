// Script files only from this origin, no inline scripts. Styles may be inline because wallet
// dialogs style themselves that way. Wallet hosts: WalletConnect/Reown relays, the Albedo popup's
// site, and HOT Wallet's widget (hot-labs.org) with its relay (h4n.app), as in @hot-wallet/sdk.
export function securityHeaders(config) {
  const connect = [
    "'self'", new URL(config.horizonUrl).origin, new URL(config.rpcUrl).origin,
    'https://*.walletconnect.com', 'wss://*.walletconnect.com', 'https://*.walletconnect.org', 'wss://*.walletconnect.org',
    'https://*.reown.com', 'https://*.web3modal.org', 'https://h4n.app', ...config.cspConnectExtra,
  ];
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com https://fonts.reown.com",
    `connect-src ${connect.join(' ')}`,
    'frame-src https://verify.walletconnect.com https://verify.walletconnect.org https://albedo.link https://hot-labs.org',
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
  const headers = {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups', // some wallets sign in a popup
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
  return (_req, res, next) => { res.set(headers); next(); };
}
