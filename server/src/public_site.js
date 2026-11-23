import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { installCommerceEmailPolish, mountCommercePolish } from './commerce_polish.js';
import { installCheckoutUiPatch } from './checkout_ui_patch.js';
import { installCustomerPortalUiPatch } from './customer_portal_ui_patch.js';
import { installOrderReferenceEmailPatch } from './email_order_ref_patch.js';
import { installPurchaseSuccessUiPatch } from './purchase_success_ui_patch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.resolve(here, '..', 'public');
const indexPath = path.join(publicRoot, 'index.html');
const fallbackPath = path.join(publicRoot, 'fallback.html');
const CANONICAL_HOST = 'saidhere.app';
const RENDER_HOST = 'saidhere-api-9ab3.onrender.com';
const APPLE_APP_SITE_ASSOCIATION = {
  applinks: {
    apps: [],
    details: [
      {
        appID: '7MB2M6PX4Y.com.9ab3.saidhere',
        paths: ['/t/*', '/w/*'],
      },
    ],
  },
};

function noStore(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  return res;
}

function sendIndex(_req, res) {
  noStore(res);
  return res.sendFile(indexPath);
}

function sendAppleAssociation(res) {
  res.set('Cache-Control', 'public, max-age=300');
  return res.status(200).type('application/json').send(JSON.stringify(APPLE_APP_SITE_ASSOCIATION));
}

// Android App Links must be served by the exact domain in the Android manifest.
// Google Play re-signs release bundles, so use its *app signing* certificate,
// never a build/upload/debug fingerprint or a hard-coded placeholder.
function androidAssetLinks() {
  const candidates = String(process.env.ANDROID_APP_SIGNING_SHA256 || '')
    .split(/[\\s,;]+/)
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const fingerprints = [...new Set(candidates)]
    .filter((value) => /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  if (!fingerprints.length) return null;
  return [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'app.saidhere.said_here',
      sha256_cert_fingerprints: fingerprints,
    },
  }];
}

function renderAppFallback(res, appHref, userAgent = '') {
  const template = fs.readFileSync(fallbackPath, 'utf8');
  // Keep the NFC destination intact when someone taps "Open this Wall".
  // Chrome on Android can use an explicit intent before App Link verification
  // is configured; iOS uses the registered saidhere:// URL scheme.
  const url = new URL(appHref);
  const route = url.hostname + url.pathname;
  const androidHref = `intent://nfc.saidhere.app/${route}#Intent;scheme=https;package=app.saidhere.said_here;end`;
  const handoffHref = /Android/i.test(userAgent) ? androidHref : appHref;
  const html = template.replace('href="saidhere://"', `href="${handoffHref}"`);
  res.type('html');
  noStore(res);
  return res.send(html);
}

export function mountCanonicalWebRedirect(app) {
  installCommerceEmailPolish();
  installOrderReferenceEmailPatch();

  app.use((req, res, next) => {
    const host = String(req.hostname || '').toLowerCase();
    const pathName = req.path || '/';

    if (
      pathName === '/admin' || pathName.startsWith('/admin/') ||
      pathName === '/my-walls' || pathName.startsWith('/my-walls/') ||
      pathName === '/shop' || pathName.startsWith('/shop/') ||
      pathName === '/purchase' || pathName.startsWith('/purchase/')
    ) {
      noStore(res);
    }

    const keepLegacyHost =
      pathName === '/health' ||
      pathName === '/api' ||
      pathName.startsWith('/api/') ||
      pathName === '/admin' ||
      pathName.startsWith('/admin/');

    if (host === RENDER_HOST && !keepLegacyHost) {
      return res.redirect(308, `https://${CANONICAL_HOST}${req.originalUrl}`);
    }
    return next();
  });

  installCheckoutUiPatch(app);
  installCustomerPortalUiPatch(app);
  installPurchaseSuccessUiPatch(app);

  // These routes are deliberately registered before the legacy commerce and
  // purchase-success mounts in index.js, so they become the customer-facing flow
  // while the existing Stripe webhook remains the payment source of truth.
  mountCommercePolish(app);
}

export function mountPublicSite(app) {
  // Explicit route: express.static ignores dotfiles, including .well-known.
  // Keep this route redirect-free for both saidhere.app and nfc.saidhere.app.
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    const statements = androidAssetLinks();
    if (!statements) {
      res.set('Cache-Control', 'no-store');
      return res.status(503).type('application/json').send(JSON.stringify({
        error: 'Android App Links not configured: set ANDROID_APP_SIGNING_SHA256 to the Play app-signing certificate fingerprint.',
      }));
    }
    res.set('Cache-Control', 'public, max-age=300');
    return res.status(200).type('application/json').send(JSON.stringify(statements));
  });

  app.get('/.well-known/apple-app-site-association', (_req, res) => sendAppleAssociation(res));
  app.get('/apple-app-site-association', (_req, res) => sendAppleAssociation(res));

  app.get('/analytics-events.js', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    return res.sendFile(path.join(publicRoot, 'analytics-events.js'));
  });

  app.get('/', sendIndex);
  app.get(['/privacy', '/privacy/'], (_req, res) => {
    noStore(res);
    return res.sendFile(path.join(publicRoot, 'privacy', 'index.html'));
  });
  app.get(['/support', '/support/'], (_req, res) => {
    noStore(res);
    return res.sendFile(path.join(publicRoot, 'support', 'index.html'));
  });

  app.get(['/child-safety', '/child-safety/'], (_req, res) => {
    noStore(res);
    return res.sendFile(path.join(publicRoot, 'child-safety', 'index.html'));
  });

  app.get('/t/:token', (req, res) => {
    const token = encodeURIComponent(req.params.token || '');
    return renderAppFallback(res, `saidhere://t/${token}`, req.get('user-agent') || '');
  });
  app.get('/w/:slug', (req, res) => {
    const slug = encodeURIComponent(req.params.slug || '');
    return renderAppFallback(res, `saidhere://w/${slug}`, req.get('user-agent') || '');
  });

  app.use(express.static(publicRoot, {
    dotfiles: 'ignore',
    fallthrough: true,
    index: false,
    maxAge: '1h',
  }));
}
