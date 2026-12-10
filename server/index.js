import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import multer from 'multer';
import crypto from 'crypto';
import { v2 as cloudinary } from 'cloudinary';
import { importLink, splitPastedLinks, suggestPrice, fetchImage } from './importer.js';
import { createNotifier, pushEnabled, pushPublicKey, emailEnabled, emailOrderPlaced, emailOrderUpdate, emailPasswordReset, passwordResetUrl } from './notify.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const prisma = new PrismaClient();
const notifier = createNotifier(prisma);
const PORT = process.env.PORT || 5000;
// Login tokens are signed with this secret — a guessable value would let anyone forge an admin login.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32 || JWT_SECRET === 'your_secure_jwt_secret_here') {
  console.error('❌ JWT_SECRET is missing or too weak. Set a random value of 32+ characters in your environment (e.g. Render → Environment).');
  process.exit(1);
}

// Image storage: Cloudinary when CLOUDINARY_URL is set (permanent, survives redeploys),
// otherwise the local public/uploads folder (fine for development only — Render wipes it).
cloudinary.config(true); // re-read CLOUDINARY_URL now that dotenv has loaded it
cloudinary.config({ secure: true });
const cloudinaryEnabled = Boolean(process.env.CLOUDINARY_URL && cloudinary.config().cloud_name);
// Hosts like Render wipe the server's disk on every redeploy/restart, so a photo saved there is
// lost within days. There, uploads are refused until Cloudinary is set up, instead of vanishing.
const diskIsTemporary = Boolean(process.env.RENDER || process.env.VERCEL);
const photoStorageMissing = !cloudinaryEnabled && diskIsTemporary;
console.log(cloudinaryEnabled
  ? `🖼️  Image uploads → Cloudinary (${cloudinary.config().cloud_name})`
  : photoStorageMissing
    ? '⛔ CLOUDINARY_URL not set — photo uploads are OFF (this host deletes saved files). Add CLOUDINARY_URL to turn them on.'
    : '⚠️  CLOUDINARY_URL not set — uploads are saved locally (fine for development only).');

const uploadsDir = path.join(__dirname, '../public/uploads');
if (!cloudinaryEnabled && !fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const uploadToCloudinary = (buffer, folder = 'chari/products') => new Promise((resolve, reject) => {
  const stream = cloudinary.uploader.upload_stream(
    {
      folder,
      resource_type: 'image',
      timeout: 60000, // never hang a request on a slow upload
      // Cap stored originals at 2000px so phone photos don't eat the free quota.
      transformation: [{ width: 2000, height: 2000, crop: 'limit' }],
    },
    (error, result) => (error ? reject(error) : resolve(result))
  );
  stream.end(buffer);
});

// Delivery URL: auto WebP/AVIF + auto quality, max 1200px — much lighter on mobile data.
const optimizedImageUrl = (publicId) => cloudinary.url(publicId, {
  secure: true,
  transformation: [{ width: 1200, crop: 'limit', fetch_format: 'auto', quality: 'auto' }],
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB max file size
  fileFilter: (req, file, cb) => {
    const extname = /^\.(jpe?g|png|webp|gif|avif)$/.test(path.extname(file.originalname).toLowerCase());
    const mimetype = /^image\/(jpeg|png|webp|gif|avif)$/.test(file.mimetype);
    if (extname && mimetype) {
      return cb(null, true);
    }
    cb(new Error('Only image files (JPG, PNG, WEBP, GIF, AVIF) are allowed'));
  }
});

// Customers attaching a screenshot to "Request an item": smaller limit, images only.
const requestPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const okExt = /^\.(jpe?g|png|webp|avif)$/.test(path.extname(file.originalname).toLowerCase());
    const okType = /^image\/(jpeg|png|webp|avif)$/.test(file.mimetype);
    if (okExt && okType) return cb(null, true);
    cb(new Error('Please choose a photo (JPG, PNG or WEBP).'));
  },
});
// Only links to photos we stored ourselves can be attached to a request.
const isOurRequestPhoto = (url) => {
  const value = String(url || '');
  if (/^\/uploads\/req-[a-z0-9-]+\.(jpe?g|png|webp|avif)$/i.test(value)) return true;
  const cloud = cloudinary.config().cloud_name;
  return Boolean(cloud) && value.startsWith(`https://res.cloudinary.com/${cloud}/image/upload/`) && value.includes('/chari/requests/');
};

// "Food & Snacks" → "food-snacks" (must match src/utils/categories.js)
const slugify = (value) => String(value || '').toLowerCase().replace(/&/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// ── Deals ──────────────────────────────────────────────────────────────
// A deal set in Admin (dealPrice + dealEndsAt) replaces the price until it ends,
// then the normal price comes back by itself — no one has to remember to undo it.
const isDealActive = (p) =>
  p.dealPrice != null && p.dealEndsAt != null && new Date(p.dealEndsAt) > new Date() && p.dealPrice < p.price;
const effectivePrice = (p) => (isDealActive(p) ? p.dealPrice : p.price);
// One option (e.g. Size) can give each choice its own price. Choices without one use the normal
// price; during a deal every choice gets the same % off.
const choicePrice = (p, picked = {}) => {
  const option = (Array.isArray(p.options) ? p.options : []).find((o) => o?.prices && Object.keys(o.prices).length);
  const own = option ? Number(option.prices[picked[option.name]]) : 0;
  const now = effectivePrice(p);
  if (!(own > 0) || own === p.price) return now;
  return Math.round(now * (own / p.price) * 100) / 100;
};

// Product as the shop and Admin see it. `price` is what customers pay right now;
// `listPrice` / `listWasPrice` are the normal prices Admin edits.
const formatProduct = (p) => {
  const onDeal = isDealActive(p);
  const { sourceUrl, ...rest } = p; // where the admin buys it — not for shoppers
  return {
    ...rest,
    price: onDeal ? p.dealPrice : p.price,
    // During a deal the crossed-out price is the normal price, so "−25%" means what the admin set.
    originalPrice: onDeal ? p.price : p.originalPrice,
    listPrice: p.price,
    listWasPrice: p.originalPrice,
    onDeal,
    dealEndsAt: onDeal ? p.dealEndsAt : null,
    images: p.gallery && p.gallery.length > 0 ? p.gallery : [p.image],
    categorySlug: slugify(p.category),
    justLanded: p.badge === 'New',
    specifications: p.specs || [],
    // Stars only when real customers have reviewed it (new products default to 4.8 in the database).
    rating: p.reviewsCount > 0 ? p.rating : 0,
    reviewCount: p.reviewsCount,
  };
};

// Render sits behind a proxy — trust it so req.ip is the visitor's real address.
app.set('trust proxy', 1);

// The visitor's real address, for rate limits and sign-in lockouts. On Render every request
// arrives through Cloudflare, so req.ip is a Cloudflare edge address that changes from request to
// request and is shared by many visitors. Cloudflare puts the real visitor address in
// CF-Connecting-IP and overwrites any value a visitor sends, so it can't be faked. Off Render
// (local tests), req.ip is used as before.
const BEHIND_CLOUDFLARE = Boolean(process.env.RENDER) || process.env.TRUST_CF_CONNECTING_IP === 'true';
const IP_PATTERN = /^[0-9a-f.:]{3,45}$/i;
const clientIp = (req) => {
  if (BEHIND_CLOUDFLARE) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (IP_PATTERN.test(cf)) return cf;
  }
  return req.ip;
};

// One-line security events (JSON) for the Render logs: failed sign-ins, lockouts, blocked requests.
// Emails are masked, and no passwords, tokens or full addresses are written.
const maskEmail = (email) => String(email || '').replace(/^(.)(.*)(@.*)$/, (_, a, b, c) => `${a}${'*'.repeat(Math.min(b.length, 6))}${c}`);
const securityLog = (event, req, extra = {}) => {
  console.warn(JSON.stringify({ security: event, at: new Date().toISOString(), request_id: req.id, ip: clientIp(req), path: req.path, ...extra }));
};

// Simple in-memory limiter: blocks repeated guessing of passwords and order codes.
const rateLimit = ({ windowMs, max, message }) => {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const key = clientIp(req);
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      if (entry.count === max + 1) securityLog('rate_limited', req);
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ success: false, error: message });
    }
    next();
  };
};

// Sign-in guessing: wrong passwords are counted per connection AND per account, with a growing
// pause after each miss. A correct password clears the connection's count.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_PER_ACCOUNT = 10; // higher, so a stranger can't easily lock a real customer out
const loginFails = new Map(); // key → { count, resetAt }
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loginFails) if (entry.resetAt <= now) loginFails.delete(key);
}, LOGIN_WINDOW_MS).unref();
const failsFor = (key) => {
  const entry = loginFails.get(key);
  return entry && entry.resetAt > Date.now() ? entry : null;
};
const noteLoginFail = (key) => {
  const entry = failsFor(key) || { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS };
  entry.count += 1;
  loginFails.set(key, entry);
  return entry.count;
};
const loginLockedFor = (ip, email) => {
  const byIp = failsFor(`ip:${ip}`);
  const byAccount = email ? failsFor(`acct:${email}`) : null;
  const locked = [byIp && byIp.count >= MAX_FAILS_PER_IP && byIp, byAccount && byAccount.count >= MAX_FAILS_PER_ACCOUNT && byAccount].filter(Boolean);
  return locked.length ? Math.max(...locked.map((e) => e.resetAt)) - Date.now() : 0;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many attempts. Please wait 15 minutes and try again.' });
const inquiryLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, message: 'Too many messages sent. Please wait a few minutes or chat with us on WhatsApp.' });
const trackLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: 'Too many tracking lookups. Please wait a few minutes and try again.' });
// Promo codes are short words, so checking them is limited to stop anyone trying thousands to find one.
// (Generous enough for a shopper changing quantities in the cart, which re-checks the code.)
// Placing orders: plenty for a real shopper, but stops scripted floods of fake orders (each one
// alerts the admins and emails the address given, which could be used to spam strangers).
const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, message: 'Too many orders from this connection. Please wait a few minutes or message us on WhatsApp.' });
const reviewLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 6, message: 'Too many reviews at once. Please try again later.' });
const promoLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: 'Too many promo code checks. Please wait a few minutes and try again.' });

// Browser safety rules for every page and API reply from this server.
app.disable('x-powered-by'); // don't advertise what the server runs on
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://apexeye-collector.vercel.app", // only the shop's own code (plus the ApexEye monitoring script) can run — injected scripts are blocked
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'", // the shop can't be shown inside another site (click-jacking)
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (!req.path.startsWith('/uploads')) res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  next();
});

// Every request gets an id (sent back as X-Request-Id, and shown in error replies) and one JSON
// log line when it finishes: method, path, status, time taken. Path only — query strings can hold
// phone numbers (order tracking) that don't belong in logs.
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
app.use((req, res, next) => {
  const incoming = String(req.get('x-request-id') || '');
  req.id = REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
  res.set('X-Request-Id', req.id);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    if (req.path === '/api/health/live') return; // Render pings this constantly
    const entry = {
      at: new Date().toISOString(),
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      request_id: req.id,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: Number((process.hrtime.bigint() - started) / 1000000n),
    };
    console.log(JSON.stringify(entry));
  });
  next();
});

// Which websites may call this API from a browser: the shop itself (and its SITE_URL), plus any
// extra addresses in ALLOWED_ORIGINS (comma-separated). Local development addresses only off Render.
const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
const ALLOWED_ORIGINS = new Set([
  'https://charis-import.onrender.com',
  process.env.SITE_URL,
  ...String(process.env.ALLOWED_ORIGINS || '').split(','),
  ...(isProduction ? [] : ['http://localhost:3000', 'http://localhost:5000', 'http://localhost:5173', 'http://127.0.0.1:5000']),
].map((o) => String(o || '').trim().replace(/\/$/, '')).filter(Boolean));
const sameSite = (req, origin) => {
  try { return new URL(origin).host === req.get('host'); } catch { return false; }
};
const originAllowed = (req, origin) => !origin || ALLOWED_ORIGINS.has(origin) || sameSite(req, origin);

// Changes (anything but reading) from another website are refused, even before the login check.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (origin && !originAllowed(req, origin)) {
    securityLog('cross_site_blocked', req, { origin: String(origin).slice(0, 100), method: req.method });
    return res.status(403).json({ success: false, error: 'Requests from other websites are not allowed.' });
  }
  next();
});

// Middleware
app.use((req, res, next) => cors({ origin: (origin, cb) => cb(null, originAllowed(req, origin)) })(req, res, next));
app.use(express.json({ limit: '200kb' }));
// Uploaded files are only ever shown as pictures: browsers must not guess another type or run anything in them.
app.use('/uploads', express.static(uploadsDir, {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  },
}));


// ---------------------------------------------------------------------------
// Auth Helper Middlewares
// ---------------------------------------------------------------------------
// `v` is the user's tokenVersion: changing the password bumps it, so older logins stop working.
const signToken = (user) => jwt.sign(
  { id: user.id, email: user.email, role: user.role, v: user.tokenVersion || 0 },
  JWT_SECRET,
  { expiresIn: '30d' }
);
// The login lives in a cookie the page's JavaScript can't read (httpOnly), only sent to this
// site (SameSite=Strict) and only over HTTPS on the live site. Older logins sent as a
// "Bearer" header still work and are moved into the cookie (see /api/auth/me).
const SESSION_COOKIE = 'chari_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const cookieFlags = (req) => `Path=/api; HttpOnly; SameSite=Strict${req.secure || isProduction ? '; Secure' : ''}`;
const setSessionCookie = (req, res, user) => {
  res.append('Set-Cookie', `${SESSION_COOKIE}=${signToken(user)}; Max-Age=${SESSION_MAX_AGE_MS / 1000}; ${cookieFlags(req)}`);
};
const clearSessionCookie = (req, res) => {
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Max-Age=0; ${cookieFlags(req)}`);
};
const readCookie = (req, name) => {
  const pair = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : '';
};
// Cookie first; the old "Authorization: Bearer" header is still accepted.
const tokenFrom = (req) => {
  const cookie = readCookie(req, SESSION_COOKIE);
  if (cookie) return { token: cookie, via: 'cookie' };
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return { token: header.slice(7), via: 'header' };
  return { token: '', via: null };
};
const tokenStillValid = (decoded, user) => (decoded.v || 0) === (user.tokenVersion || 0);
// Compared against when an email has no account, so sign-in takes the same time either way.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('not-a-real-password-just-for-timing', 10);

const authenticateUser = async (req, res, next) => {
  try {
    const { token, via } = tokenFrom(req);
    if (!token) {
      return res.status(401).json({ success: false, error: 'Please sign in.' });
    }
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    req.authVia = via;

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        city: true,
        address: true,
        createdAt: true,
        tokenVersion: true,
      },
    });

    if (!user) {
      return res.status(401).json({ success: false, error: 'User no longer exists.' });
    }
    if (!tokenStillValid(decoded, user)) {
      return res.status(401).json({ success: false, error: 'Your password was changed. Please sign in again.' });
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, error: 'Invalid or expired authentication token.' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const { token } = tokenFrom(req);
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      const user = await prisma.user.findUnique({
        where: { id: decoded.id },
      });
      if (user && tokenStillValid(decoded, user)) req.user = user;
    }
  } catch {
    // Ignore invalid token in optional auth
  }
  next();
};

const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'ADMIN') {
    securityLog('admin_denied', req, { user: req.user?.id || null });
    return res.status(403).json({ success: false, error: 'Admin privileges required.' });
  }
  next();
};

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------
// Liveness: the process is up. No database call, so a slow database never gets the app restarted.
app.get('/api/health/live', (req, res) => res.json({ status: 'ok' }));

// Readiness: the database answers within 3 s and the server isn't shutting down.
let shuttingDown = false;
const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms).unref()),
]);
app.get('/api/health/ready', async (req, res) => {
  if (shuttingDown) return res.status(503).json({ status: 'shutting_down' });
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, 3000, 'Database check');
    res.json({ status: 'ready' });
  } catch (error) {
    console.error('Readiness check failed:', error.message);
    res.status(503).json({ status: 'not_ready' });
  }
});

app.get('/api/health', async (req, res) => {
  try {
    const productCount = await prisma.product.count();
    res.json({
      status: 'healthy',
      database: 'connected (Neon PostgreSQL)',
      productCount,
      // Where uploaded photos go: 'cloudinary' (permanent), 'off' (not set up on a host that wipes files) or 'local'.
      photoStorage: cloudinaryEnabled ? 'cloudinary' : photoStorageMissing ? 'off' : 'local',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(500).json({ status: 'unhealthy' });
  }
});

// ---------------------------------------------------------------------------
// Authentication API (/api/auth)
// ---------------------------------------------------------------------------

// POST /api/auth/register
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    // Plain, length-capped text only — anything else is treated as missing.
    const field = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
    const name = field(req.body.name, 100);
    const email = field(req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const phone = field(req.body.phone, 30);
    const city = field(req.body.city, 80);
    const address = field(req.body.address, 300);

    if (!name || !email || !password) {
      return res.status(400).json({ success: false, error: 'Name, email, and password are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }
    if (password.length < 8 || password.length > 200) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    }

    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      return res.status(400).json({ success: false, error: 'An account with this email already exists.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Link to whoever invited them. Ignore codes that don't exist or point at the same phone number.
    let referredById = null;
    const inviteCode = String(req.body.referralCode || '').trim().toUpperCase();
    if (inviteCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode: inviteCode } });
      const samePhone = referrer?.phone && phone && normalizePhone(referrer.phone) === normalizePhone(phone);
      if (referrer && !samePhone) referredById = referrer.id;
    }

    const newUser = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone: phone || null,
        city: city || 'Accra',
        address: address || null,
        role: 'CUSTOMER',
        referralCode: await generateReferralCode(),
        referredById,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        city: true,
        address: true,
        createdAt: true,
      },
    });

    setSessionCookie(req, res, newUser);

    console.log(`👤 New user registered: ${maskEmail(newUser.email)}`);

    res.status(201).json({
      success: true,
      message: 'Account registered successfully!',
      user: newUser,
    });
  } catch (error) {
    console.error('Registration error:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/auth/login
app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 120) : '';
    const password = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Please provide both email and password.' });
    }

    const ip = clientIp(req);
    const lockedMs = loginLockedFor(ip, email);
    if (lockedMs > 0) {
      securityLog('login_locked', req, { account: maskEmail(email) });
      res.set('Retry-After', String(Math.ceil(lockedMs / 1000)));
      return res.status(429).json({ success: false, error: `Too many wrong passwords. Please wait ${Math.ceil(lockedMs / 60000)} minute${lockedMs > 60000 ? 's' : ''}, or use "Forgot password?".` });
    }

    const user = await prisma.user.findUnique({
      where: { email },
    });

    // Always run the (slow) password check, so the reply takes as long for an unknown email
    // as for a real one — otherwise timing would reveal which emails have accounts.
    const isMatch = await bcrypt.compare(password, user?.password || DUMMY_PASSWORD_HASH);
    if (!user || !isMatch) {
      const ipFails = noteLoginFail(`ip:${ip}`);
      const accountFails = noteLoginFail(`acct:${email}`);
      securityLog('login_failed', req, { account: maskEmail(email), ipFails, accountFails });
      // Growing pause after the second miss (1 s, 2 s, 3 s… up to 4 s) slows scripted guessing.
      if (ipFails > 2) await sleep(Math.min(4000, (ipFails - 2) * 1000));
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }
    loginFails.delete(`ip:${ip}`);
    setSessionCookie(req, res, user);

    const userProfile = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      city: user.city,
      address: user.address,
      createdAt: user.createdAt,
    };

    console.log(`🔓 User logged in: ${user.name} (${user.role})`);

    res.json({
      success: true,
      message: 'Logged in successfully',
      user: userProfile,
    });
  } catch (error) {
    console.error('Login error:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// GET /api/auth/me (Get current logged-in user profile + orders)
app.get('/api/auth/me', authenticateUser, async (req, res) => {
  try {
    const userWithOrders = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        city: true,
        address: true,
        createdAt: true,
        orders: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    // Signed in the old way (token kept by the page)? Move the login into the safe cookie.
    if (req.authVia === 'header') setSessionCookie(req, res, { ...req.user });
    res.json({ success: true, user: userWithOrders });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/auth/logout — forget the login on this device
app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

// PUT /api/auth/profile (Update personal profile)
app.put('/api/auth/profile', authenticateUser, async (req, res) => {
  try {
    // Plain, length-capped text only.
    const clean = (value, max) => String(value).trim().slice(0, max);
    const { name, phone, city, address } = req.body;

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        ...(name && { name: clean(name, 100) }),
        ...(phone !== undefined && { phone: phone ? clean(phone, 30) : null }),
        ...(city && { city: clean(city, 80) }),
        ...(address !== undefined && { address: address ? clean(address, 300) : null }),
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        city: true,
        address: true,
        createdAt: true,
      },
    });

    res.json({ success: true, message: 'Profile updated successfully', user: updated });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// PUT /api/auth/password — change your own password (needs the current one)
app.put('/api/auth/password', authLimiter, authenticateUser, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ success: false, error: 'New password must be at least 8 characters.' });
    }
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user || !(await bcrypt.compare(String(currentPassword || ''), user.password))) {
      return res.status(400).json({ success: false, error: 'Your current password is not correct.' });
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash(String(newPassword), 10), tokenVersion: { increment: 1 }, resetTokenHash: null, resetTokenExpires: null },
    });
    // Other devices are signed out; this one gets a fresh login so the customer stays signed in.
    setSessionCookie(req, res, updated);
    res.json({ success: true, message: 'Password changed.' });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not change the password.' });
  }
});

// ---------------------------------------------------------------------------
// Forgot password
//   1. POST /api/auth/forgot-password { email } → emails a one-time link (valid 1 hour).
//   2. POST /api/auth/reset-password { token, password } → sets the new password and signs in.
// Only a SHA-256 hash of the code is stored, and the reply never says whether an account exists.
// ---------------------------------------------------------------------------
const RESET_TTL_MS = 60 * 60 * 1000;
// Sending emails is limited more tightly than trying the new password.
const forgotLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Too many reset requests. Please wait 15 minutes and try again.' });
const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many attempts. Please wait 15 minutes and try again.' });
const hashResetToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// POST /api/auth/forgot-password
app.post('/api/auth/forgot-password', forgotLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
  }
  // Without email set up there is no way to deliver the link, so say so instead of pretending.
  if (!emailEnabled) {
    console.warn('Password reset requested but email is not set up (BREVO_API_KEY or SMTP_URL) — no email sent.');
    return res.status(503).json({ success: false, emailUnavailable: true, error: 'Password reset by email isn\'t available right now. Please contact us on WhatsApp.' });
  }
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      const token = crypto.randomBytes(32).toString('base64url');
      await prisma.user.update({
        where: { id: user.id },
        data: { resetTokenHash: hashResetToken(token), resetTokenExpires: new Date(Date.now() + RESET_TTL_MS) },
      });
      // Sent in the background: the customer gets an answer straight away, and the reply takes
      // the same time whether or not the account exists.
      emailPasswordReset(user, passwordResetUrl(token))
        .then((sent) => console.log(`🔑 Password reset requested for ${maskEmail(email)}${sent ? ' — email sent' : ' — email FAILED to send (see "Email failed" above)'}`))
        .catch(() => {});
    }
    // Same answer either way, so this form can't be used to find out who has an account.
    res.json({ success: true, message: 'If an account exists for that email, we have sent a reset link.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ success: false, error: 'Could not send the reset email. Please try again.' });
  }
});

// POST /api/auth/reset-password
app.post('/api/auth/reset-password', resetLimiter, async (req, res) => {
  const token = String(req.body.token || '');
  const password = String(req.body.password || '');
  if (password.length < 8) {
    return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
  }
  try {
    const user = token && await prisma.user.findUnique({ where: { resetTokenHash: hashResetToken(token) } });
    if (!user || !user.resetTokenExpires || user.resetTokenExpires < new Date()) {
      return res.status(400).json({ success: false, expired: true, error: 'This reset link has expired or was already used. Please ask for a new one.' });
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        password: await bcrypt.hash(password, 10),
        resetTokenHash: null,
        resetTokenExpires: null,
        tokenVersion: { increment: 1 }, // signs out every other device
      },
    });
    console.log(`🔑 Password reset completed for ${maskEmail(updated.email)}`);
    setSessionCookie(req, res, updated);
    res.json({
      success: true,
      message: 'Your password has been changed.',
      user: { id: updated.id, name: updated.name, email: updated.email, phone: updated.phone, role: updated.role, city: updated.city, address: updated.address, createdAt: updated.createdAt },
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ success: false, error: 'Could not reset the password. Please try again.' });
  }
});

// GET /api/auth/users (Admin: list registered users)
app.get('/api/auth/users', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        city: true,
        address: true,
        createdAt: true,
        creditBalance: true,
        referralCode: true,
        _count: { select: { orders: true, referrals: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ success: true, count: users.length, data: users });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// ---------------------------------------------------------------------------
// Products API
// ---------------------------------------------------------------------------

// GET /api/products
app.get('/api/products', optionalAuth, async (req, res) => {
  try {
    const { category, search, sort, featured } = req.query;

    const where = {};

    if (category && category !== 'all') {
      where.category = { equals: category, mode: 'insensitive' };
    }

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { category: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (featured === 'true') {
      where.badge = { not: null };
    }

    let orderBy = { createdAt: 'desc' };
    if (sort === 'price-low') {
      orderBy = { price: 'asc' };
    } else if (sort === 'price-high') {
      orderBy = { price: 'desc' };
    } else if (sort === 'rating') {
      orderBy = { rating: 'desc' };
    } else if (sort === 'name') {
      orderBy = { name: 'asc' };
    }

    const products = await prisma.product.findMany({
      where,
      orderBy,
    });

    // The admin's list also shows where each product is bought from.
    const isAdmin = req.user?.role === 'ADMIN';
    const formatted = products.map((p) => (isAdmin ? { ...formatProduct(p), sourceUrl: p.sourceUrl || null } : formatProduct(p)));

    res.json({ success: true, count: formatted.length, data: formatted });
  } catch (error) {
    console.error('Error fetching products:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch products' });
  }
});

// GET /api/products/:idOrSlug
app.get('/api/products/:idOrSlug', async (req, res) => {
  try {
    const { idOrSlug } = req.params;
    const product = await prisma.product.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      },
    });

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    res.json({
      success: true,
      data: formatProduct(product),
    });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/upload (Admin upload product image)
app.post('/api/upload', authenticateUser, requireAdmin, (req, res) => {
  if (photoStorageMissing) {
    return res.status(503).json({ success: false, storageMissing: true, error: "Photo storage isn't set up, so photos can't be saved permanently. Add CLOUDINARY_URL in Render → Environment, then try again." });
  }
  upload.single('image')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, error: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No image file was provided' });
    }

    try {
      let fileUrl;
      let filename;
      if (cloudinaryEnabled) {
        const result = await uploadToCloudinary(req.file.buffer);
        fileUrl = optimizedImageUrl(result.public_id);
        filename = result.public_id;
      } else {
        const ext = path.extname(req.file.originalname).toLowerCase() || '.jpg';
        filename = `prod-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
        await fs.promises.writeFile(path.join(uploadsDir, filename), req.file.buffer);
        fileUrl = `/uploads/${filename}`;
      }

      console.log(`📸 Image uploaded: ${fileUrl} (${(req.file.size / 1024).toFixed(1)} KB)`);
      res.json({ success: true, url: fileUrl, filename, size: req.file.size });
    } catch (uploadError) {
      console.error('Image upload failed:', uploadError);
      res.status(502).json({ success: false, error: 'Image upload failed. Please try again.' });
    }
  });
});

// Checks admin product input and turns it into clean database fields.
// `partial` = an edit, where only the fields sent are changed.
const parseProductInput = (body, { partial = false } = {}) => {
  const data = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has('name')) {
    const name = String(body.name || '').trim();
    if (!name) return { error: 'Please enter a product name.' };
    if (name.length > 120) return { error: 'Product name is too long (120 characters max).' };
    data.name = name;
  }
  if (!partial || has('category')) {
    const category = String(body.category || '').trim();
    if (!category) return { error: 'Please choose a category.' };
    data.category = category;
  }
  if (!partial || has('price')) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) return { error: 'Price must be a number above 0.' };
    data.price = roundMoney(price);
  }
  if (has('originalPrice')) {
    if (body.originalPrice === null || body.originalPrice === '') {
      data.originalPrice = null;
    } else {
      const was = Number(body.originalPrice);
      if (!Number.isFinite(was) || was <= 0) return { error: '"Was" price must be a number above 0, or left empty.' };
      data.originalPrice = roundMoney(was);
    }
  }
  if (has('inStock') || !partial) data.inStock = body.inStock === undefined ? true : Boolean(body.inStock);
  if (has('badge')) data.badge = body.badge ? String(body.badge).trim().slice(0, 30) : null;
  if (has('description') || !partial) data.description = String(body.description || '').trim();
  // Details shown to shoppers: a short list of { label, value } text pairs.
  // (Saved as a list, even when empty — the database won't take a plain null here.)
  if (has('specs')) {
    data.specs = (Array.isArray(body.specs) ? body.specs : [])
      .map((s) => ({ label: String(s?.label || '').trim().slice(0, 40), value: String(s?.value || '').trim().slice(0, 120) }))
      .filter((s) => s.label && s.value)
      .slice(0, 12);
  }
  // Choices the buyer must pick (size, colour…): up to 4 options with up to 30 values each.
  if (has('options')) {
    data.options = (Array.isArray(body.options) ? body.options : [])
      .map((o) => {
        const raw = Array.isArray(o?.values) ? o.values : String(o?.values || '').split(',');
        const values = [...new Set(raw.map((v) => String(v).trim().slice(0, 40)).filter(Boolean))].slice(0, 30);
        // Optional price for each choice, e.g. { "50cm": 120, "70cm": 180 } — only for choices that exist.
        const prices = {};
        if (o?.prices && typeof o.prices === 'object' && !Array.isArray(o.prices)) {
          for (const v of values) {
            const n = Number(o.prices[v]);
            if (Number.isFinite(n) && n > 0 && n < 1e7) prices[v] = roundMoney(n);
          }
        }
        return { name: String(o?.name || '').trim().slice(0, 30), values, ...(Object.keys(prices).length && { prices }) };
      })
      .filter((o) => o.name && o.values.length)
      .filter((o, i, all) => all.findIndex((x) => x.name.toLowerCase() === o.name.toLowerCase()) === i)
      .slice(0, 4);
    // Only one option can set prices — otherwise "Size L + Colour Gold" would have two prices.
    let priced = false;
    data.options = data.options.map((o) => {
      if (!o.prices) return o;
      if (priced) { const { prices, ...rest } = o; return rest; }
      priced = true;
      return o;
    });
  }

  if (has('gallery') || has('image') || !partial) {
    const gallery = (Array.isArray(body.gallery) ? body.gallery : [])
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .slice(0, 8);
    const main = String(body.image || '').trim() || gallery[0] || '';
    if (!main && !partial) return { error: 'Please add at least one photo.' };
    if (main) {
      data.image = main;
      data.gallery = [main, ...gallery.filter((u) => u !== main)];
    }
  }
  return { data };
};

const uniqueProductSlug = async (name, excludeId = null) => {
  const base = slugify(name) || 'product';
  let slug = base;
  for (let n = 2; ; n++) {
    const clash = await prisma.product.findUnique({ where: { slug } });
    if (!clash || clash.id === excludeId) return slug;
    slug = `${base}-${n}`;
  }
};

// The "was" price must be higher than the selling price, or the store shows a negative discount.
const checkWasPrice = (price, originalPrice) =>
  originalPrice != null && price != null && originalPrice <= price
    ? '"Was" price must be higher than the selling price (or leave it empty).'
    : null;

// POST /api/products (Add product — Admin only)
app.post('/api/products', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { data, error } = parseProductInput(req.body);
    if (error) return res.status(400).json({ success: false, error });
    const wasError = checkWasPrice(data.price, data.originalPrice);
    if (wasError) return res.status(400).json({ success: false, error: wasError });

    const newProduct = await prisma.product.create({
      data: { ...data, slug: await uniqueProductSlug(data.name) },
    });

    res.status(201).json({ success: true, data: formatProduct(newProduct) });
  } catch (error) {
    console.error('Error creating product:', error);
    res.status(500).json({ success: false, error: 'Could not save the product. Please try again.' });
  }
});

// PUT /api/products/:id (Update product — Admin only)
app.put('/api/products/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const existing = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Product not found.' });

    const { data, error } = parseProductInput(req.body, { partial: true });
    if (error) return res.status(400).json({ success: false, error });
    const wasError = checkWasPrice(data.price ?? existing.price, data.originalPrice !== undefined ? data.originalPrice : existing.originalPrice);
    if (wasError) return res.status(400).json({ success: false, error: wasError });

    if (data.name && data.name !== existing.name) data.slug = await uniqueProductSlug(data.name, existing.id);

    const updated = await prisma.product.update({ where: { id: existing.id }, data });
    res.json({ success: true, data: formatProduct(updated) });
  } catch (error) {
    console.error('Error updating product:', error);
    res.status(500).json({ success: false, error: 'Could not update the product. Please try again.' });
  }
});

// DELETE /api/products/:id (Admin only)
app.delete('/api/products/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Product not found.' });
    await prisma.product.delete({ where: { id } });
    res.json({ success: true, message: 'Product deleted successfully' });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not delete the product. Please try again.' });
  }
});

// ---------------------------------------------------------------------------
// Import from link (Admin): paste supplier links → drafts to check → approve into the shop
// ---------------------------------------------------------------------------
const importLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: 'Too many imports at once. Please wait a few minutes.' });
const IMPORT_CURRENCIES = ['CNY', 'USD', 'GBP', 'EUR', 'AED', 'TRY'];
const DEFAULT_IMPORT_PRICING = { rates: {}, markupPercent: 0, addFixed: 0, defaultCurrency: 'CNY' };

const loadImportPricing = async () => {
  const row = await prisma.storeSetting.findUnique({ where: { key: 'importPricing' } });
  return { ...DEFAULT_IMPORT_PRICING, ...(row?.value || {}) };
};

const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cleanCurrency = (v) => (IMPORT_CURRENCIES.includes(String(v || '').toUpperCase()) ? String(v).toUpperCase() : null);
const cleanAmount = (v) => { const n = Number(v); return v !== '' && v !== null && v !== undefined && Number.isFinite(n) && n > 0 && n < 1e7 ? roundMoney(n) : null; };

// Fields the admin may save on a draft (looser than a product — a draft can be half done).
const parseDraftInput = (body) => {
  const data = {};
  if (body.name !== undefined) data.name = cleanText(body.name, 120);
  if (body.category !== undefined) data.category = cleanText(body.category, 60) || null;
  if (body.description !== undefined) data.description = cleanText(body.description, 2000);
  if (body.gallery !== undefined) data.images = (Array.isArray(body.gallery) ? body.gallery : []).map((u) => cleanText(u, 1000)).filter((u) => /^(https:\/\/|\/uploads\/)/.test(u)).slice(0, 8);
  if (body.price !== undefined) data.price = cleanAmount(body.price);
  if (body.sourcePrice !== undefined) data.sourcePrice = cleanAmount(body.sourcePrice);
  if (body.sourceCurrency !== undefined) data.sourceCurrency = cleanCurrency(body.sourceCurrency);
  if (body.specs !== undefined || body.options !== undefined) {
    const { data: parsed } = parseProductInput({ specs: body.specs ?? [], options: body.options ?? [] }, { partial: true });
    if (body.specs !== undefined) data.specs = parsed.specs;
    if (body.options !== undefined) data.options = parsed.options;
  }
  return data;
};

// Photos still on the supplier's site are copied into our storage on approval — supplier links
// often expire or block other websites from showing them.
const isOurPhoto = (u) => u.startsWith('/uploads/') || (cloudinaryEnabled && u.startsWith(`https://res.cloudinary.com/${cloudinary.config().cloud_name}/`));
const keepPhotos = async (urls) => {
  const kept = [];
  for (const u of urls) {
    if (isOurPhoto(u) || !cloudinaryEnabled) { kept.push(u); continue; }
    try {
      const result = await uploadToCloudinary(await fetchImage(u));
      kept.push(optimizedImageUrl(result.public_id));
    } catch (err) {
      console.warn('Could not copy an imported photo:', err.message);
    }
  }
  return kept;
};

const genericError = (req, res, error) => {
  console.error(`${req.method} ${req.path} failed:`, error);
  res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
};

// GET /api/product-drafts — drafts waiting for review, plus the pricing rules
app.get('/api/product-drafts', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const [drafts, pricing] = await Promise.all([
      prisma.productDraft.findMany({ orderBy: { createdAt: 'desc' } }),
      loadImportPricing(),
    ]);
    res.json({ success: true, data: drafts, pricing, currencies: IMPORT_CURRENCIES });
  } catch (error) { genericError(req, res, error); }
});

// PUT /api/product-drafts/pricing — exchange rates and markup used for suggested prices
app.put('/api/product-drafts/pricing', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const rates = {};
    for (const c of IMPORT_CURRENCIES) {
      const n = cleanAmount(req.body?.rates?.[c]);
      if (n) rates[c] = n;
    }
    const markupPercent = Number(req.body?.markupPercent || 0);
    const addFixed = Number(req.body?.addFixed || 0);
    if (!Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 1000) return res.status(400).json({ success: false, error: 'Markup must be between 0 and 1000%.' });
    if (!Number.isFinite(addFixed) || addFixed < 0 || addFixed > 100000) return res.status(400).json({ success: false, error: 'The extra amount must be 0 or more.' });
    const value = { rates, markupPercent, addFixed: roundMoney(addFixed), defaultCurrency: cleanCurrency(req.body?.defaultCurrency) || 'CNY' };
    await prisma.storeSetting.upsert({ where: { key: 'importPricing' }, update: { value }, create: { key: 'importPricing', value } });
    res.json({ success: true, pricing: value });
  } catch (error) { genericError(req, res, error); }
});

// POST /api/product-drafts/import — { links: "one link per line" } → new drafts
app.post('/api/product-drafts/import', importLimiter, authenticateUser, requireAdmin, async (req, res) => {
  try {
    const links = splitPastedLinks(typeof req.body?.links === 'string' ? req.body.links.slice(0, 20000) : '');
    if (links.length === 0) return res.status(400).json({ success: false, error: 'Paste at least one product link (starting with https://).' });
    if (links.length > 10) return res.status(400).json({ success: false, error: 'Import up to 10 links at a time.' });
    const pricing = await loadImportPricing();

    // Three pages at a time, so ten links don't take ten times as long.
    const results = new Array(links.length);
    let next = 0;
    const worker = async () => {
      while (next < links.length) {
        const i = next++;
        results[i] = await importLink(links[i]).catch((e) => ({ error: e.message, url: links[i].url }));
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    const created = [];
    const skipped = [];
    for (const r of results) {
      if (r.error) { skipped.push({ url: r.url, error: r.error }); continue; }
      const currency = r.sourceCurrency || (r.sourcePrice ? pricing.defaultCurrency : null);
      created.push(await prisma.productDraft.create({
        data: { ...r, sourceUrl: r.sourceUrl.slice(0, 2000), sourceCurrency: currency, price: suggestPrice(r.sourcePrice, currency, pricing) },
      }));
    }
    res.status(201).json({ success: true, data: created, skipped });
  } catch (error) { genericError(req, res, error); }
});

// PUT /api/product-drafts/:id — save edits, approve later
app.put('/api/product-drafts/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const existing = await prisma.productDraft.findUnique({ where: { id: String(req.params.id) } });
    if (!existing) return res.status(404).json({ success: false, error: 'That draft no longer exists.' });
    const updated = await prisma.productDraft.update({ where: { id: existing.id }, data: parseDraftInput(req.body || {}) });
    res.json({ success: true, data: updated });
  } catch (error) { genericError(req, res, error); }
});

// DELETE /api/product-drafts/:id — throw a draft away
app.delete('/api/product-drafts/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { count } = await prisma.productDraft.deleteMany({ where: { id: String(req.params.id) } });
    if (!count) return res.status(404).json({ success: false, error: 'That draft no longer exists.' });
    res.json({ success: true });
  } catch (error) { genericError(req, res, error); }
});

// POST /api/product-drafts/:id/approve — the checked product goes live in the shop
app.post('/api/product-drafts/:id/approve', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const draft = await prisma.productDraft.findUnique({ where: { id: String(req.params.id) } });
    if (!draft) return res.status(404).json({ success: false, error: 'That draft no longer exists.' });

    const { data, error } = parseProductInput(req.body || {});
    if (error) return res.status(400).json({ success: false, error });
    const wasError = checkWasPrice(data.price, data.originalPrice);
    if (wasError) return res.status(400).json({ success: false, error: wasError });

    if (photoStorageMissing && data.gallery.some((u) => !isOurPhoto(u))) {
      return res.status(503).json({ success: false, storageMissing: true, error: "Photo storage isn't set up, so the supplier's photos can't be kept. Add CLOUDINARY_URL in Render → Environment, then try again." });
    }
    const gallery = await keepPhotos(data.gallery);
    if (gallery.length === 0) {
      return res.status(502).json({ success: false, error: "The supplier's photos couldn't be copied. Save them to your phone and upload them in this form instead." });
    }

    const product = await prisma.product.create({
      data: { ...data, image: gallery[0], gallery, sourceUrl: draft.sourceUrl, slug: await uniqueProductSlug(data.name) },
    });
    await prisma.productDraft.delete({ where: { id: draft.id } }).catch(() => {});
    res.status(201).json({ success: true, data: { ...formatProduct(product), sourceUrl: product.sourceUrl }, photosDropped: data.gallery.length - gallery.length });
  } catch (error) { genericError(req, res, error); }
});

// ---------------------------------------------------------------------------
// Deals API (Admin)
// ---------------------------------------------------------------------------

// POST /api/deals — put one or more products on deal until a given date/time.
// Body: { endsAt, items: [{ productId, dealPrice }] }
app.post('/api/deals', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const endsAt = new Date(req.body.endsAt);
    if (Number.isNaN(endsAt.getTime()) || endsAt <= new Date()) {
      return res.status(400).json({ success: false, error: 'Choose an end date and time in the future.' });
    }
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (items.length === 0) return res.status(400).json({ success: false, error: 'Choose at least one product.' });

    const products = await prisma.product.findMany({ where: { id: { in: items.map((i) => String(i.productId)) } } });
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const item of items) {
      const p = byId.get(String(item.productId));
      const dealPrice = Number(item.dealPrice);
      if (!p) return res.status(400).json({ success: false, error: 'One of the products no longer exists. Refresh and try again.' });
      if (!Number.isFinite(dealPrice) || dealPrice <= 0 || dealPrice >= p.price) {
        return res.status(400).json({ success: false, error: `Deal price for "${p.name}" must be above 0 and below its normal price (GH₵${p.price.toFixed(2)}).` });
      }
    }

    const updated = await prisma.$transaction(items.map((item) =>
      prisma.product.update({
        where: { id: String(item.productId) },
        data: { dealPrice: roundMoney(Number(item.dealPrice)), dealEndsAt: endsAt },
      })
    ));
    res.json({ success: true, data: updated.map(formatProduct) });
  } catch (error) {
    console.error('Error saving deals:', error);
    res.status(500).json({ success: false, error: 'Could not save the deal. Please try again.' });
  }
});

// DELETE /api/deals/:productId — end a deal now (normal price returns).
app.delete('/api/deals/:productId', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const updated = await prisma.product.update({
      where: { id: req.params.productId },
      data: { dealPrice: null, dealEndsAt: null },
    });
    res.json({ success: true, data: formatProduct(updated) });
  } catch (error) {
    res.status(404).json({ success: false, error: 'Product not found.' });
  }
});

// ---------------------------------------------------------------------------
// Store settings (business details & site text the admin can change)
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  phoneDisplay: '+233 59 144 0934',
  whatsappNumber: '233591440934',
  momoNumber: '059 144 0934',
  momoName: 'CHARIS IMPORT',
  email: 'princessarmah514@gmail.com',
  location: 'Kumasi, Ghana',
  pickupPoint: 'Kumasi',
  openingHours: 'Monday – Saturday, 8:00 am – 6:30 pm',
  announcements: [
    'Invite a friend, earn GH₵10 in store credit',
    "Seen it online? Request any item and we'll source it",
  ],
};

const SETTING_RULES = {
  phoneDisplay: (v) => typeof v === 'string' && v.trim().length >= 9 && v.trim().length <= 30,
  whatsappNumber: (v) => typeof v === 'string' && /^\d{10,15}$/.test(v.replace(/\D/g, '')),
  momoNumber: (v) => typeof v === 'string' && v.replace(/\D/g, '').length >= 9,
  momoName: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 60,
  email: (v) => typeof v === 'string' && (v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())),
  location: (v) => typeof v === 'string' && v.trim().length > 1 && v.length <= 120,
  pickupPoint: (v) => typeof v === 'string' && v.trim().length > 1 && v.length <= 120,
  openingHours: (v) => typeof v === 'string' && v.length <= 120,
  announcements: (v) => Array.isArray(v) && v.length <= 6 && v.every((m) => typeof m === 'string' && m.length <= 120),
};

const SETTING_LABELS = {
  phoneDisplay: 'phone number',
  whatsappNumber: 'WhatsApp number (digits with country code, e.g. 233591440934)',
  momoNumber: 'MoMo number',
  momoName: 'MoMo account name',
  email: 'email address',
  location: 'business location',
  pickupPoint: 'pickup point',
  openingHours: 'opening hours',
  announcements: 'banner messages (up to 6, each under 120 characters)',
};

const loadSettings = async () => {
  const rows = await prisma.storeSetting.findMany();
  // Only public settings — the treasure hunt (with its codes) is stored here too but never sent out.
  const saved = Object.fromEntries(rows.filter((r) => r.key in DEFAULT_SETTINGS).map((r) => [r.key, r.value]));
  return { ...DEFAULT_SETTINGS, ...saved };
};

// GET /api/settings — public
app.get('/api/settings', async (req, res) => {
  try {
    res.json({ success: true, data: await loadSettings() });
  } catch (error) {
    // Database not updated yet → still serve the defaults so the site works.
    res.json({ success: true, data: DEFAULT_SETTINGS });
  }
});

// PUT /api/settings — Admin
app.put('/api/settings', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const changes = {};
    for (const [key, value] of Object.entries(req.body || {})) {
      if (!SETTING_RULES[key]) continue;
      const clean = key === 'whatsappNumber' ? String(value).replace(/\D/g, '')
        : key === 'announcements' ? (Array.isArray(value) ? value.map((m) => String(m).trim()).filter(Boolean) : null)
        : typeof value === 'string' ? value.trim() : value;
      if (!SETTING_RULES[key](key === 'announcements' ? clean : value)) {
        return res.status(400).json({ success: false, error: `Please check the ${SETTING_LABELS[key] || key}.` });
      }
      changes[key] = clean;
    }
    for (const [key, value] of Object.entries(changes)) {
      await prisma.storeSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
    }
    res.json({ success: true, data: await loadSettings() });
  } catch (error) {
    console.error('Error saving settings:', error);
    res.status(500).json({ success: false, error: 'Could not save settings.' });
  }
});

// ---------------------------------------------------------------------------
// Treasure hunt — promo codes hidden around the site
//   Admin hides a promo code at a spot (a page, the footer, or inside a product).
//   The shop only learns WHERE gems are; the code is revealed when someone finds one.
// ---------------------------------------------------------------------------
const HUNT_SPOTS = {
  'home-hero': 'Home page — top',
  'home-categories': 'Home page — categories',
  'shop-header': 'Shop page — top',
  'categories-page': 'Categories page',
  'about-page': 'About page',
  'import-tips-page': 'Buying guide page',
  'contact-page': 'Contact page',
  'track-page': 'Track order page',
  footer: 'Footer (every page)',
};
const huntLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: 'Too many tries. Please wait a few minutes.' });

const loadHunt = async () => {
  const row = await prisma.storeSetting.findUnique({ where: { key: 'treasureHunt' } });
  return Array.isArray(row?.value) ? row.value : [];
};
const saveHunt = (items) =>
  prisma.storeSetting.upsert({ where: { key: 'treasureHunt' }, update: { value: items }, create: { key: 'treasureHunt', value: items } });

// A gem only shows while its promo code can actually be used.
const usableDiscount = async (code) => {
  const d = await prisma.discount.findUnique({ where: { code } });
  if (!d || !d.isActive) return null;
  if (d.expiresAt && new Date() > new Date(d.expiresAt)) return null;
  if (d.usageLimit && d.usedCount >= d.usageLimit) return null;
  return d;
};

// GET /api/hunt/spots — public: where gems are hidden (no codes)
app.get('/api/hunt/spots', async (req, res) => {
  try {
    const items = await loadHunt();
    const visible = [];
    for (const item of items) {
      if (item.active && (await usableDiscount(item.code))) visible.push({ id: item.id, spot: item.spot, clue: item.clue || '' });
    }
    res.json({ success: true, data: visible });
  } catch (error) {
    res.json({ success: true, data: [] });
  }
});

// POST /api/hunt/:id/claim — public: reveal the code for a gem that was found
app.post('/api/hunt/:id/claim', huntLimiter, async (req, res) => {
  try {
    const items = await loadHunt();
    const item = items.find((i) => i.id === req.params.id && i.active);
    const discount = item && (await usableDiscount(item.code));
    if (!discount) return res.status(404).json({ success: false, error: 'This treasure has already been taken. Keep hunting!' });

    item.finds = (item.finds || 0) + 1;
    await saveHunt(items);

    res.json({
      success: true,
      data: {
        code: discount.code,
        offer: discount.type === 'PERCENTAGE' ? `${discount.value}% off` : `GH₵${discount.value} off`,
        maxDiscount: discount.maxDiscount,
        minOrderAmount: discount.minOrderAmount || 0,
        expiresAt: discount.expiresAt,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not open the treasure. Please try again.' });
  }
});

// GET /api/hunt — Admin: everything, including codes and how often each was found
app.get('/api/hunt', authenticateUser, requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, data: { items: await loadHunt(), spots: HUNT_SPOTS } });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not load the treasure hunt.' });
  }
});

// PUT /api/hunt — Admin: replace the list of hidden coupons
app.put('/api/hunt', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body.items) ? req.body.items : null;
    if (!incoming || incoming.length > 30) return res.status(400).json({ success: false, error: 'Send a list of up to 30 hidden coupons.' });
    const existing = new Map((await loadHunt()).map((i) => [i.id, i]));
    const clean = [];
    for (const raw of incoming) {
      const code = String(raw.code || '').trim().toUpperCase();
      const spot = String(raw.spot || '');
      if (!(await prisma.discount.findUnique({ where: { code } }))) {
        return res.status(400).json({ success: false, error: `Promo code "${code || '(empty)'}" doesn't exist. Create it in Promo codes first.` });
      }
      if (spot.startsWith('product:')) {
        if (!(await prisma.product.findUnique({ where: { id: spot.slice(8) } }))) {
          return res.status(400).json({ success: false, error: 'The product chosen as a hiding place no longer exists.' });
        }
      } else if (!HUNT_SPOTS[spot]) {
        return res.status(400).json({ success: false, error: 'Choose where to hide each coupon.' });
      }
      const id = raw.id && existing.has(raw.id) ? raw.id : crypto.randomBytes(6).toString('hex');
      clean.push({
        id,
        code,
        spot,
        clue: String(raw.clue || '').trim().slice(0, 140),
        active: raw.active !== false,
        finds: existing.get(id)?.finds || 0,
      });
    }
    await saveHunt(clean);
    res.json({ success: true, data: { items: clean, spots: HUNT_SPOTS } });
  } catch (error) {
    console.error('Error saving treasure hunt:', error);
    res.status(500).json({ success: false, error: 'Could not save the treasure hunt.' });
  }
});

// ---------------------------------------------------------------------------
// Categories API
// ---------------------------------------------------------------------------

// GET /api/categories
app.get('/api/categories', async (req, res) => {
  try {
    const categories = await prisma.category.findMany();
    const counts = await prisma.product.groupBy({
      by: ['category'],
      _count: { id: true },
    });

    const countMap = {};
    counts.forEach((c) => {
      countMap[c.category.toLowerCase()] = c._count.id;
    });

    const categoriesWithCount = categories.map((cat) => ({
      ...cat,
      itemCount: countMap[cat.name.toLowerCase()] || 0,
    }));

    res.json({ success: true, data: categoriesWithCount });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/categories (Admin) — { name, image }
app.post('/api/categories', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Please enter a category name.' });
    const slug = slugify(name);
    if (await prisma.category.findUnique({ where: { slug } })) {
      return res.status(400).json({ success: false, error: `A category called "${name}" already exists.` });
    }
    const category = await prisma.category.create({
      data: { id: slug, name, slug, image: String(req.body.image || '').trim() || null },
    });
    res.status(201).json({ success: true, data: { ...category, itemCount: 0 } });
  } catch (error) {
    console.error('Error creating category:', error);
    res.status(500).json({ success: false, error: 'Could not save the category.' });
  }
});

// PUT /api/categories/:id (Admin) — rename and/or change photo; products follow a rename.
app.put('/api/categories/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const existing = await prisma.category.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Category not found.' });

    const data = {};
    if (req.body.image !== undefined) data.image = String(req.body.image || '').trim() || null;
    if (req.body.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ success: false, error: 'Please enter a category name.' });
      const slug = slugify(name);
      const clash = await prisma.category.findUnique({ where: { slug } });
      if (clash && clash.id !== existing.id) {
        return res.status(400).json({ success: false, error: `A category called "${name}" already exists.` });
      }
      data.name = name;
      data.slug = slug;
    }

    const oldName = existing.name;
    const updated = await prisma.$transaction(async (tx) => {
      const cat = await tx.category.update({ where: { id: existing.id }, data });
      if (data.name && data.name !== oldName) {
        await tx.product.updateMany({ where: { category: oldName }, data: { category: data.name } });
      }
      return cat;
    });
    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Error updating category:', error);
    res.status(500).json({ success: false, error: 'Could not update the category.' });
  }
});

// DELETE /api/categories/:id (Admin) — only when no products use it
app.delete('/api/categories/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const existing = await prisma.category.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Category not found.' });
    const inUse = await prisma.product.count({ where: { category: existing.name } });
    if (inUse > 0) {
      return res.status(400).json({
        success: false,
        error: `${inUse} product${inUse === 1 ? '' : 's'} still use "${existing.name}". Move or delete them first.`,
      });
    }
    await prisma.category.delete({ where: { id: existing.id } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not delete the category.' });
  }
});

// ---------------------------------------------------------------------------
// Orders API
// ---------------------------------------------------------------------------

// POST /api/orders (Checkout create order)
// Delivery options offered at checkout. Shipping costs differ from item to item, so nothing is
// charged for delivery at checkout — the team works out the cost and tells the customer afterwards.
// (Fees are decided here, never by the browser.)
const DELIVERY_OPTIONS = [
  { id: 'sea_freight', name: 'Sea shipping', fee: 0 },
  { id: 'air_cargo', name: 'Air shipping', fee: 0 },
  { id: 'local_express', name: 'Local delivery (Kumasi)', fee: 0 },
];

const roundMoney = (n) => Math.round(n * 100) / 100;

// Unambiguous characters only (no 0/O, 1/I) so codes are easy to read out over the phone.
const ORDER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Short enough to type as a MoMo reference (e.g. CHR-3VKT5E). Still ~1 billion combinations, and
// tracking an order also needs the customer's phone number, so short codes can't be guessed into.
const generateOrderCode = (prefix) => {
  const bytes = crypto.randomBytes(6);
  const suffix = Array.from(bytes, (b) => ORDER_CODE_ALPHABET[b % ORDER_CODE_ALPHABET.length]).join('');
  return `${prefix}-${suffix}`;
};

// Compare Ghana numbers regardless of format (+233 24..., 024..., 24...).
const normalizePhone = (value) => String(value || '').replace(/\D/g, '').slice(-9);

// ---------------------------------------------------------------------------
// Referral programme
//   • A signed-up friend gets GH₵10 off their first order.
//   • The person who invited them gets GH₵10 store credit once that order is marked PAID.
//   • Credit is stored on the server, logged in CreditTransaction, and spent at checkout.
// ---------------------------------------------------------------------------
const REFERRAL_REWARD = 10;
const REFERRAL_WELCOME_DISCOUNT = 10;

async function generateReferralCode() {
  for (;;) {
    const bytes = crypto.randomBytes(6);
    const code = `CHARI-${Array.from(bytes, (b) => ORDER_CODE_ALPHABET[b % ORDER_CODE_ALPHABET.length]).join('')}`;
    if (!(await prisma.user.findUnique({ where: { referralCode: code } }))) return code;
  }
}

// Older accounts were created before referral codes existed.
async function ensureReferralCode(user) {
  if (user.referralCode) return user.referralCode;
  const referralCode = await generateReferralCode();
  await prisma.user.update({ where: { id: user.id }, data: { referralCode } });
  return referralCode;
}

async function isEligibleForWelcomeDiscount(user) {
  if (!user?.referredById) return false;
  const previousOrders = await prisma.order.count({
    where: { userId: user.id, orderStatus: { not: 'CANCELLED' } },
  });
  return previousOrders === 0;
}

// Pays the referrer once, when the invited friend's first order is paid.
async function rewardReferrerIfDue(order) {
  if (!order.userId || order.referralRewarded || order.paymentStatus !== 'PAID') return;
  const buyer = await prisma.user.findUnique({ where: { id: order.userId } });
  if (!buyer?.referredById) return;

  const earlierPaid = await prisma.order.count({
    where: { userId: buyer.id, paymentStatus: 'PAID', id: { not: order.id }, createdAt: { lt: order.createdAt } },
  });
  if (earlierPaid > 0) return;

  await prisma.$transaction(async (tx) => {
    // Flip the flag first so a double-click can't pay twice.
    const { count } = await tx.order.updateMany({
      where: { id: order.id, referralRewarded: false },
      data: { referralRewarded: true },
    });
    if (count === 0) return;
    await tx.user.update({ where: { id: buyer.referredById }, data: { creditBalance: { increment: REFERRAL_REWARD } } });
    await tx.creditTransaction.create({
      data: { userId: buyer.referredById, amount: REFERRAL_REWARD, type: 'REFERRAL_REWARD', orderId: order.id, note: `${buyer.name.split(' ')[0]}'s first order` },
    });
  });
  console.log(`🎁 Referral reward GH₵${REFERRAL_REWARD} paid for order ${order.orderCode}`);
}

// Gives back store credit when an order that used it is cancelled.
async function refundCreditIfCancelled(order) {
  if (order.orderStatus !== 'CANCELLED' || !order.userId || !(order.creditUsed > 0) || order.creditRefunded) return;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id: order.id, creditRefunded: false },
      data: { creditRefunded: true },
    });
    if (count === 0) return;
    await tx.user.update({ where: { id: order.userId }, data: { creditBalance: { increment: order.creditUsed } } });
    await tx.creditTransaction.create({
      data: { userId: order.userId, amount: order.creditUsed, type: 'ORDER_REFUND', orderId: order.id, note: `Order ${order.orderCode} cancelled` },
    });
  });
}

// GET /api/referrals/me — the signed-in customer's code, balance and history
app.get('/api/referrals/me', authenticateUser, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const referralCode = await ensureReferralCode(user);
    const [invited, rewards, history, welcomeDiscountAvailable] = await Promise.all([
      prisma.user.count({ where: { referredById: user.id } }),
      prisma.creditTransaction.count({ where: { userId: user.id, type: 'REFERRAL_REWARD' } }),
      prisma.creditTransaction.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
      isEligibleForWelcomeDiscount(user),
    ]);

    res.json({
      success: true,
      data: {
        referralCode,
        creditBalance: roundMoney(user.creditBalance || 0),
        invitedCount: invited,
        rewardedCount: rewards,
        rewardAmount: REFERRAL_REWARD,
        welcomeDiscount: REFERRAL_WELCOME_DISCOUNT,
        welcomeDiscountAvailable,
        history: history.map((t) => ({ id: t.id, amount: t.amount, type: t.type, note: t.note, createdAt: t.createdAt })),
      },
    });
  } catch (error) {
    console.error('Error loading referrals:', error);
    res.status(500).json({ success: false, error: 'Could not load your referral details.' });
  }
});

// One order per "Place order", however many times the request arrives (double tap, retry after a
// timeout). The checkout sends a random Idempotency-Key. The first request reserves the key and
// its answer is stored; a repeat with the same key and the same order gets that stored answer
// back (Idempotent-Replayed: true) instead of creating a second order.
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,100}$/;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_STALE_MS = 2 * 60 * 1000; // a reservation left by a crash is given up after this
setInterval(() => {
  prisma.idempotencyRecord.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_TTL_MS) } } })
    .catch((error) => console.error('Idempotency clean-up failed:', error.message));
}, 60 * 60 * 1000).unref();

const idempotentRequest = async (req, res, next) => {
  const key = req.get('idempotency-key');
  if (!key) return next(); // older checkouts still work, just without the protection
  if (!IDEMPOTENCY_KEY.test(key)) {
    return res.status(400).json({ success: false, error: 'The order key is not valid. Please refresh the page and try again.' });
  }
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');
  try {
    await prisma.idempotencyRecord.create({ data: { key, requestHash } });
  } catch (error) {
    if (error.code !== 'P2002') return next(error);
    const existing = await prisma.idempotencyRecord.findUnique({ where: { key } });
    if (existing && existing.requestHash !== requestHash) {
      return res.status(422).json({ success: false, error: 'This checkout was already used for a different order. Please refresh the page and try again.' });
    }
    if (existing && existing.status) {
      res.set('Idempotent-Replayed', 'true');
      if (existing.response?.data?.orderCode) res.set('Location', `/api/orders/${existing.response.data.orderCode}`);
      return res.status(existing.status).json(existing.response);
    }
    if (existing && Date.now() - new Date(existing.createdAt).getTime() < IDEMPOTENCY_STALE_MS) {
      res.set('Retry-After', '2');
      return res.status(409).json({ success: false, error: 'Your order is still being placed. Please wait a moment.' });
    }
    // Left over from a request that never finished (e.g. a restart): take it over.
    await prisma.idempotencyRecord.upsert({ where: { key }, update: { requestHash, status: 0, response: null, createdAt: new Date() }, create: { key, requestHash } });
  }
  // Store the answer before sending it, so a repeat that arrives straight after gets the same answer.
  const send = res.json.bind(res);
  res.json = (body) => {
    const status = res.statusCode;
    const saved = status >= 200 && status < 300
      ? prisma.idempotencyRecord.update({ where: { key }, data: { status, response: body } })
      // Refused or failed: free the key so the customer can correct the order and try again.
      : prisma.idempotencyRecord.delete({ where: { key } });
    saved.catch((error) => console.error(`Idempotency record ${status < 300 ? 'save' : 'release'} failed:`, error.message))
      .finally(() => send(body));
    return res;
  };
  next();
};

app.post('/api/orders', orderLimiter, optionalAuth, idempotentRequest, async (req, res) => {
  try {
    const { deliveryMethod, deliveryMethodId, items } = req.body;
    // Plain, length-capped text only — anything else (objects, huge strings) would break the insert.
    const text = (value, max) => (value == null ? '' : String(value).trim().slice(0, max));
    const customerName = text(req.body.customerName, 100);
    const phone = text(req.body.phone, 30);
    const email = text(req.body.email, 120);
    const city = text(req.body.city, 80);
    const address = text(req.body.address, 300);
    const notes = text(req.body.notes, 1000);
    // Everything is a pre-order paid in full by Mobile Money — there is no cash or pay-on-collection option.
    const sentMethod = text(req.body.paymentMethod, 120);
    const paymentMethod = /momo|mobile money/i.test(sentMethod) ? sentMethod : 'MoMo Transfer';

    if (!customerName || !phone || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Missing required customer details or order items',
      });
    }
    if (normalizePhone(phone).length < 9) {
      return res.status(400).json({ success: false, error: 'Please enter a valid phone number.' });
    }
    if (items.length > 50) {
      return res.status(400).json({ success: false, error: 'That is a very large order — please split it, or message us on WhatsApp.' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address, or leave it empty.' });
    }

    // Re-price every line from the database — the browser's prices are ignored.
    const productIds = [...new Set(items.map((item) => String(item.id || '')))];
    const products = await prisma.product.findMany({ where: { id: { in: productIds } } });
    const productById = new Map(products.map((p) => [p.id, p]));

    const pricedItems = [];
    for (const item of items) {
      const product = productById.get(String(item.id || ''));
      const qty = Number(item.qty ?? item.quantity);
      if (!product) {
        return res.status(400).json({ success: false, error: 'One of the items in your cart is no longer available. Please refresh and try again.' });
      }
      if (!product.inStock) {
        return res.status(400).json({ success: false, error: `"${product.name}" is currently out of stock.` });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
        return res.status(400).json({ success: false, error: `Invalid quantity for "${product.name}".` });
      }
      // Every option the product has must be picked, from the values the admin set.
      const options = {};
      for (const option of Array.isArray(product.options) ? product.options : []) {
        const picked = item.options?.[option.name];
        if (!option.values?.includes(picked)) {
          return res.status(400).json({ success: false, error: `Please choose a ${String(option.name).toLowerCase()} for "${product.name}".` });
        }
        options[option.name] = picked;
      }
      pricedItems.push({
        id: product.id,
        name: product.name,
        qty,
        price: choicePrice(product, options),
        image: product.image,
        ...(Object.keys(options).length && { options }),
      });
    }

    const delivery = DELIVERY_OPTIONS.find((o) => o.id === deliveryMethodId)
      || DELIVERY_OPTIONS.find((o) => o.name === deliveryMethod);
    if (!delivery) {
      return res.status(400).json({ success: false, error: 'Please choose a valid delivery option.' });
    }

    const subtotal = roundMoney(pricedItems.reduce((sum, i) => sum + i.price * i.qty, 0));

    // Promo codes are re-validated here; an invalid or expired code simply gives no discount.
    const requestedCode = text(req.body.couponCode || req.body.promoCode, 40).toUpperCase();
    const promo = requestedCode ? await evaluateDiscount(requestedCode, subtotal) : null;
    const promoDiscount = promo?.valid ? roundMoney(promo.discountAmount) : 0;

    // Invited customers get a one-off welcome discount on their first order (not combined with a promo code).
    const welcomeDiscount = req.user && (await isEligibleForWelcomeDiscount(req.user))
      ? Math.min(REFERRAL_WELCOME_DISCOUNT, subtotal)
      : 0;
    const useWelcome = welcomeDiscount > promoDiscount;
    const discountAmount = useWelcome ? welcomeDiscount : promoDiscount;
    const couponCode = useWelcome ? 'REFERRAL-WELCOME' : (promo?.valid ? promo.code : null);

    // Store credit (signed-in customers only), capped at what's left of the product cost.
    const wantsCredit = Boolean(req.user && req.body.useCredit);
    const creditUsed = wantsCredit
      ? roundMoney(Math.min(req.user.creditBalance || 0, Math.max(0, subtotal - discountAmount)))
      : 0;

    const total = roundMoney(Math.max(0, subtotal - discountAmount - creditUsed + delivery.fee));

    const codePrefix = 'CHR'; // sea/air is saved on the order itself, so it isn't repeated in the code
    let orderCode = generateOrderCode(codePrefix);
    while (await prisma.order.findUnique({ where: { orderCode } })) {
      orderCode = generateOrderCode(codePrefix);
    }

    const order = await prisma.$transaction(async (tx) => {
      // Count this use of the promo code in the same step as checking its limit, so two orders
      // placed at the same moment can't both take the last use.
      if (promo?.valid && !useWelcome) {
        const claimed = await tx.$executeRaw`UPDATE "Discount" SET "usedCount" = "usedCount" + 1 WHERE "code" = ${promo.code} AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")`;
        if (claimed === 0) throw Object.assign(new Error(`Promo code ${promo.code} has just been used up. Please remove it and try again.`), { status: 409 });
      }
      if (creditUsed > 0) {
        // Only deduct if the balance is still there (protects against two orders at once).
        const { count } = await tx.user.updateMany({
          where: { id: req.user.id, creditBalance: { gte: creditUsed } },
          data: { creditBalance: { decrement: creditUsed } },
        });
        if (count === 0) throw Object.assign(new Error('Your store credit changed. Please refresh and try again.'), { status: 409 });
      }

      const created = await tx.order.create({
        data: {
          orderCode,
          customerName,
          phone,
          email: email || (req.user ? req.user.email : null),
          city: city || 'Accra',
          address: address || '',
          deliveryMethod: delivery.name,
          paymentMethod,
          paymentStatus: 'VERIFYING',
          orderStatus: 'PROCESSING',
          subtotal,
          deliveryFee: delivery.fee,
          discountAmount,
          couponCode,
          creditUsed,
          total,
          items: pricedItems,
          notes: notes || null,
          ...(req.user && { userId: req.user.id }),
        },
      });

      if (creditUsed > 0) {
        await tx.creditTransaction.create({
          data: { userId: req.user.id, amount: -creditUsed, type: 'ORDER_PAYMENT', orderId: created.id, note: `Used on order ${orderCode}` },
        });
      }
      return created;
    });

    console.log(`[Order] New order placed: ${order.orderCode} (GH₵${total.toFixed(2)})`);

    res.status(201).location(`/api/orders/${order.orderCode}`).json({
      success: true,
      message: 'Order placed successfully',
      data: order,
    });

    // After replying, so a slow phone alert or email never delays the customer.
    const itemCount = pricedItems.reduce((n, i) => n + i.qty, 0);
    notifier.alertAdmins({
      title: `New order ${order.orderCode} — ${`GH₵${total.toFixed(2)}`}`,
      body: `${customerName} · ${itemCount} item${itemCount === 1 ? '' : 's'} · ${order.paymentMethod}`,
      tag: `order-${order.id}`,
    });
    loadSettings().then((s) => emailOrderPlaced(order, s)).catch(() => {});
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(error.status || 500).json({ success: false, error: error.status ? error.message : 'Could not place your order. Please try again.' });
  }
});

// GET /api/orders/:code?phone=... (Track Order)
// Order records hold names, phone numbers and home addresses, so a code alone is not enough:
// the caller must also supply the phone number on the order, or be its logged-in owner / an admin.
app.get('/api/orders/:code', trackLimiter, optionalAuth, async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    const notFound = () => res.status(404).json({
      success: false,
      error: 'No order matches that code and phone number.',
    });

    const order = await prisma.order.findUnique({ where: { orderCode: cleanCode } });
    if (!order) return notFound();

    const isAdmin = req.user?.role === 'ADMIN';
    const isOwner = req.user && order.userId === req.user.id;
    const suppliedPhone = normalizePhone(req.query.phone);
    const phoneMatches = suppliedPhone.length === 9 && suppliedPhone === normalizePhone(order.phone);

    // Same response for "wrong phone" and "no such order" so codes can't be probed.
    if (!isAdmin && !isOwner && !phoneMatches) return notFound();

    res.json({ success: true, data: order });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// GET /api/orders (List all orders — Admin only)
app.get('/api/orders', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, count: orders.length, data: orders });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// PATCH /api/orders/:id/status (Update order status — Admin only)
app.patch('/api/orders/:id/status', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { orderStatus, paymentStatus } = req.body;
    if (orderStatus && !['PROCESSING', 'CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED'].includes(orderStatus)) {
      return res.status(400).json({ success: false, error: `Unknown order status "${orderStatus}".` });
    }
    if (paymentStatus && !['PENDING', 'VERIFYING', 'PAID', 'REFUNDED'].includes(paymentStatus)) {
      return res.status(400).json({ success: false, error: `Unknown payment status "${paymentStatus}".` });
    }
    const before = await prisma.order.findUnique({ where: { id } });
    if (!before) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const updated = await prisma.order.update({
      where: { id },
      data: {
        ...(orderStatus && { orderStatus }),
        ...(paymentStatus && { paymentStatus }),
      },
    });

    await rewardReferrerIfDue(updated);
    await refundCreditIfCancelled(updated);

    // Tell the customer by email (only if they gave one and the status really changed).
    // Sent in the background so the admin page never waits on the email service.
    const statusChanged = before.orderStatus !== updated.orderStatus || before.paymentStatus !== updated.paymentStatus;
    const emailed = emailEnabled && Boolean(updated.email) && statusChanged;
    emailOrderUpdate(before, updated).catch(() => {});

    res.json({ success: true, data: updated, emailed });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// ---------------------------------------------------------------------------
// Inquiries / Contact API
// ---------------------------------------------------------------------------

// POST /api/inquiries (Contact Form)
// Used by the Contact page and the "Request an item" form.
// Phone (WhatsApp) is required so the team can reply; email is optional.
// POST /api/inquiries/photo — a customer's screenshot for "Request an item" (no sign-in needed).
const requestPhotoLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 6, message: 'Too many photos uploaded. Please wait a few minutes or send it on WhatsApp.' });
app.post('/api/inquiries/photo', requestPhotoLimiter, (req, res) => {
  if (photoStorageMissing) {
    return res.status(503).json({ success: false, error: "Photo upload isn't available right now. Please send the photo on WhatsApp instead." });
  }
  requestPhotoUpload.single('image')(req, res, async (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too big. Please choose one under 5 MB.' : err.message;
      return res.status(400).json({ success: false, error: message });
    }
    if (!req.file) return res.status(400).json({ success: false, error: 'No photo was attached.' });
    try {
      let url;
      if (cloudinaryEnabled) {
        const result = await uploadToCloudinary(req.file.buffer, 'chari/requests');
        url = optimizedImageUrl(result.public_id);
      } else {
        const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/avif': '.avif' }[req.file.mimetype] || '.jpg';
        const filename = `req-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
        await fs.promises.writeFile(path.join(uploadsDir, filename), req.file.buffer);
        url = `/uploads/${filename}`;
      }
      res.json({ success: true, url });
    } catch (error) {
      console.error('Request photo upload failed:', error);
      res.status(502).json({ success: false, error: 'The photo could not be uploaded. You can send it on WhatsApp instead.' });
    }
  });
});

app.post('/api/inquiries', inquiryLimiter, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 100);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    const email = String(req.body.email || '').trim().slice(0, 120);
    const subject = String(req.body.subject || 'General question').trim().slice(0, 80);
    // Lines starting "Photo:" are reserved for photos we stored, so a customer can't type their own link there.
    let message = String(req.body.message || '').replace(/^[ \t]*photo:.*$/gim, '').trim().slice(0, 4000);
    // A photo uploaded with "Request an item" — kept as a line the admin page turns into a thumbnail.
    if (req.body.photoUrl && isOurRequestPhoto(req.body.photoUrl)) message = `${message}\nPhoto: ${req.body.photoUrl}`;

    if (!name || !message) {
      return res.status(400).json({ success: false, error: 'Please enter your name and message.' });
    }
    if (normalizePhone(phone).length < 9) {
      return res.status(400).json({ success: false, error: 'Please enter a valid phone or WhatsApp number so we can reply.' });
    }

    const inquiry = await prisma.inquiry.create({
      data: { name, email, phone, subject, message },
    });

    console.log(`✉️ New message from ${name} (${phone}): ${subject}`);

    res.status(201).json({
      success: true,
      message: 'Inquiry received successfully. We will get back to you shortly.',
      data: inquiry,
    });

    const isRequest = /^item request/i.test(subject);
    notifier.alertAdmins({
      title: isRequest ? `New item request from ${name}` : `New message from ${name}`,
      body: message.length > 120 ? `${message.slice(0, 117)}…` : message,
      tag: `inquiry-${inquiry.id}`,
    });
  } catch (error) {
    console.error('Error saving inquiry:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// PATCH /api/inquiries/:id (Admin) — mark a message NEW / REPLIED / CLOSED
app.patch('/api/inquiries/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const status = String(req.body.status || '').toUpperCase();
    if (!['NEW', 'REPLIED', 'CLOSED'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Status must be NEW, REPLIED or CLOSED.' });
    }
    const updated = await prisma.inquiry.update({ where: { id: req.params.id }, data: { status } });
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(404).json({ success: false, error: 'Message not found.' });
  }
});

// GET /api/inquiries (Admin only)
app.get('/api/inquiries', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const inquiries = await prisma.inquiry.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, count: inquiries.length, data: inquiries });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// ---------------------------------------------------------------------------
// Discounts & Promo Codes API
// ---------------------------------------------------------------------------

// A date-only expiry ("2026-12-31") means the code works until the end of that day.
const endOfDay = (value) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? `${value}T23:59:59Z` : value);

// GET /api/discounts (Admin list all discount codes)
app.get('/api/discounts', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const discounts = await prisma.discount.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json({ success: true, count: discounts.length, data: discounts });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/discounts (Admin create discount code)
app.post('/api/discounts', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const {
      code,
      description,
      type,
      value,
      minOrderAmount,
      maxDiscount,
      usageLimit,
      expiresAt,
      isActive
    } = req.body;

    if (!code || value === undefined || value === null) {
      return res.status(400).json({
        success: false,
        error: 'Discount code and value are required.'
      });
    }

    const cleanCode = code.trim().toUpperCase();
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
      return res.status(400).json({ success: false, error: 'Discount value must be a number above 0.' });
    }
    if (type !== 'FIXED' && numericValue > 100) {
      return res.status(400).json({ success: false, error: 'A percentage discount cannot be more than 100%.' });
    }

    const existing = await prisma.discount.findUnique({
      where: { code: cleanCode }
    });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `Discount code "${cleanCode}" already exists.`
      });
    }

    const created = await prisma.discount.create({
      data: {
        code: cleanCode,
        description: description ? description.trim() : null,
        type: type === 'FIXED' ? 'FIXED' : 'PERCENTAGE',
        value: parseFloat(value),
        minOrderAmount: minOrderAmount ? parseFloat(minOrderAmount) : 0,
        maxDiscount: maxDiscount ? parseFloat(maxDiscount) : null,
        usageLimit: usageLimit ? parseInt(usageLimit, 10) : null,
        expiresAt: expiresAt ? endOfDay(expiresAt) : null,
        isActive: isActive !== undefined ? Boolean(isActive) : true,
      }
    });

    console.log(`[Discounts] Admin created promo code: ${created.code} (${created.type} ${created.value})`);
    res.status(201).json({ success: true, data: created });
  } catch (error) {
    console.error('Error creating discount:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// PUT /api/discounts/:id (Admin update discount or toggle active status)
app.put('/api/discounts/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      code,
      description,
      type,
      value,
      minOrderAmount,
      maxDiscount,
      usageLimit,
      expiresAt,
      isActive
    } = req.body;

    const data = {};
    if (code) data.code = code.trim().toUpperCase();
    if (description !== undefined) data.description = description ? description.trim() : null;
    if (type) data.type = type === 'FIXED' ? 'FIXED' : 'PERCENTAGE';
    if (value !== undefined) data.value = parseFloat(value);
    if (minOrderAmount !== undefined) data.minOrderAmount = minOrderAmount ? parseFloat(minOrderAmount) : 0;
    if (maxDiscount !== undefined) data.maxDiscount = maxDiscount ? parseFloat(maxDiscount) : null;
    if (usageLimit !== undefined) data.usageLimit = usageLimit ? parseInt(usageLimit, 10) : null;
    if (expiresAt !== undefined) data.expiresAt = expiresAt ? endOfDay(expiresAt) : null;
    if (isActive !== undefined) data.isActive = Boolean(isActive);

    const existing = await prisma.discount.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Promo code not found.' });
    // Same rules as creating a code.
    if (data.value !== undefined && (!Number.isFinite(data.value) || data.value <= 0)) {
      return res.status(400).json({ success: false, error: 'Discount value must be a number above 0.' });
    }
    if ((data.type || existing.type) !== 'FIXED' && (data.value ?? existing.value) > 100) {
      return res.status(400).json({ success: false, error: 'A percentage discount cannot be more than 100%.' });
    }
    if (data.code && data.code !== existing.code && (await prisma.discount.findUnique({ where: { code: data.code } }))) {
      return res.status(400).json({ success: false, error: `Discount code "${data.code}" already exists.` });
    }

    const updated = await prisma.discount.update({
      where: { id },
      data
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Error updating discount:', error);
    res.status(500).json({ success: false, error: 'Could not update the promo code.' });
  }
});

// DELETE /api/discounts/:id (Admin delete discount)
app.delete('/api/discounts/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.discount.delete({ where: { id } });
    res.json({ success: true, message: 'Discount deleted successfully' });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/discounts/validate (Public / Customer validate promo code)
// Shared promo-code rules — used both for the checkout preview and when an order is actually placed.
async function evaluateDiscount(code, subtotal) {
  const cleanCode = String(code || '').trim().toUpperCase().slice(0, 40);
  const discount = await prisma.discount.findUnique({ where: { code: cleanCode } });

  if (!discount) return { valid: false, status: 404, error: `Promo code "${cleanCode}" is invalid.` };
  if (!discount.isActive) return { valid: false, status: 400, error: `Promo code "${cleanCode}" is currently inactive.` };
  if (discount.expiresAt && new Date() > new Date(discount.expiresAt)) {
    return { valid: false, status: 400, error: `Promo code "${cleanCode}" has expired.` };
  }
  if (discount.usageLimit && discount.usedCount >= discount.usageLimit) {
    return { valid: false, status: 400, error: `Promo code "${cleanCode}" has reached its maximum redemptions.` };
  }

  const currentSubtotal = Math.max(0, parseFloat(subtotal || 0));
  if (discount.minOrderAmount && currentSubtotal < discount.minOrderAmount) {
    return { valid: false, status: 400, error: `Cart subtotal must be at least GH₵${discount.minOrderAmount.toFixed(2)} to use "${cleanCode}".` };
  }

  let discountAmount;
  if (discount.type === 'PERCENTAGE') {
    discountAmount = (currentSubtotal * discount.value) / 100;
    if (discount.maxDiscount && discountAmount > discount.maxDiscount) discountAmount = discount.maxDiscount;
  } else {
    discountAmount = Math.min(discount.value, currentSubtotal);
  }

  return { valid: true, discount, code: discount.code, discountAmount };
}

app.post('/api/discounts/validate', promoLimiter, async (req, res) => {
  try {
    const { code, subtotal } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, error: 'Please enter a promo code.' });
    }

    const result = await evaluateDiscount(code, subtotal);
    if (!result.valid) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    const { discount, discountAmount } = result;
    res.json({
      success: true,
      valid: true,
      code: discount.code,
      type: discount.type,
      value: discount.value,
      discountAmount,
      message: discount.type === 'PERCENTAGE'
        ? `${discount.value}% discount applied! (-GH₵${discountAmount.toFixed(2)})`
        : `GH₵${discount.value.toFixed(2)} discount applied!`
    });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// (There is deliberately no public list of promo codes — customers find them in the treasure hunt.)

// ---------------------------------------------------------------------------
// Container Batches & Logistics API (/api/batches)
// ---------------------------------------------------------------------------

// GET /api/batches (List all container batches)
app.get('/api/batches', async (req, res) => {
  try {
    const batches = await prisma.batch.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json({ success: true, count: batches.length, data: batches });
  } catch (error) {
    console.error('Error fetching batches:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// GET /api/batches/active (Get primary active container batch for store)
app.get('/api/batches/active', async (req, res) => {
  try {
    const activeSeaBatch = await prisma.batch.findFirst({
      where: { type: 'SEA_FCL', isActive: true },
      orderBy: { createdAt: 'desc' }
    });
    const activeAirBatch = await prisma.batch.findFirst({
      where: { type: 'AIR_CARGO', isActive: true },
      orderBy: { createdAt: 'desc' }
    });

    res.json({
      success: true,
      data: {
        sea: activeSeaBatch,
        air: activeAirBatch,
        primary: activeSeaBatch || activeAirBatch
      }
    });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/batches (Admin create new container / air cargo batch)
// Shipment stages, in order.
const BATCH_STATUSES = ['CONFIRMED', 'QC_BATCHING', 'HIGH_SEAS', 'CUSTOMS_CLEARANCE', 'ACCRA_HUB', 'DELIVERY_READY'];

app.post('/api/batches', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const {
      batchNumber,
      type,
      containerType,
      carrier,
      originPort,
      destinationPort,
      capacityCbm,
      allocatedCbm,
      capacityKg,
      allocatedKg,
      totalOrders,
      status,
      cutoffDate,
      eta,
      lockedFxRate,
      isActive
    } = req.body;

    if (!batchNumber || !carrier) {
      return res.status(400).json({
        success: false,
        error: 'Batch number and carrier / vessel name are required.'
      });
    }

    const cleanBatchNumber = batchNumber.trim().toUpperCase();
    const existing = await prisma.batch.findUnique({
      where: { batchNumber: cleanBatchNumber }
    });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `Batch with number "${cleanBatchNumber}" already exists.`
      });
    }

    const created = await prisma.batch.create({
      data: {
        batchNumber: cleanBatchNumber,
        type: type || 'SEA_FCL',
        containerType: containerType || (type === 'AIR_CARGO' ? 'ULD Palletized Air Freight' : '40ft High Cube Container'),
        carrier: carrier.trim(),
        originPort: originPort || (type === 'AIR_CARGO' ? 'Yiwu International Cargo Terminal' : 'Guangzhou Port, China'),
        destinationPort: destinationPort || (type === 'AIR_CARGO' ? 'Kotoka International Airport (KIA), Accra' : 'Port of Tema (MPS Terminal 3)'),
        capacityCbm: capacityCbm ? parseFloat(capacityCbm) : null,
        allocatedCbm: allocatedCbm ? parseFloat(allocatedCbm) : 0,
        capacityKg: capacityKg ? parseFloat(capacityKg) : null,
        allocatedKg: allocatedKg ? parseFloat(allocatedKg) : 0,
        totalOrders: totalOrders ? parseInt(totalOrders, 10) : 0,
        status: status || 'CONFIRMED',
        cutoffDate: cutoffDate || null,
        eta: eta || null,
        lockedFxRate: lockedFxRate ? lockedFxRate.toString() : '15.65',
        isActive: isActive !== undefined ? Boolean(isActive) : true,
      }
    });

    console.log(`[Batches] Admin created logistics batch: ${created.batchNumber} (${created.type})`);
    res.status(201).json({ success: true, data: created });
  } catch (error) {
    console.error('Error creating batch:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// PUT /api/batches/:id (Admin update batch details or advance status)
app.put('/api/batches/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      batchNumber,
      type,
      containerType,
      carrier,
      originPort,
      destinationPort,
      capacityCbm,
      allocatedCbm,
      capacityKg,
      allocatedKg,
      totalOrders,
      status,
      cutoffDate,
      eta,
      lockedFxRate,
      isActive
    } = req.body;

    const data = {};
    if (batchNumber) data.batchNumber = batchNumber.trim().toUpperCase();
    if (type) data.type = type;
    if (containerType) data.containerType = containerType;
    if (carrier) data.carrier = carrier.trim();
    if (originPort) data.originPort = originPort;
    if (destinationPort) data.destinationPort = destinationPort;
    if (capacityCbm !== undefined) data.capacityCbm = capacityCbm ? parseFloat(capacityCbm) : null;
    if (allocatedCbm !== undefined) data.allocatedCbm = allocatedCbm ? parseFloat(allocatedCbm) : 0;
    if (capacityKg !== undefined) data.capacityKg = capacityKg ? parseFloat(capacityKg) : null;
    if (allocatedKg !== undefined) data.allocatedKg = allocatedKg ? parseFloat(allocatedKg) : 0;
    if (totalOrders !== undefined) data.totalOrders = parseInt(totalOrders, 10);
    if (status) {
      if (!BATCH_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, error: `Unknown stage "${status}".` });
      }
      data.status = status;
    }
    if (cutoffDate !== undefined) data.cutoffDate = cutoffDate || null;
    if (eta !== undefined) data.eta = eta || null;
    for (const key of ['capacityCbm', 'allocatedCbm', 'capacityKg', 'allocatedKg', 'totalOrders']) {
      if (data[key] !== undefined && data[key] !== null && !Number.isFinite(data[key])) {
        return res.status(400).json({ success: false, error: `${key} must be a number.` });
      }
    }
    if (lockedFxRate !== undefined) data.lockedFxRate = lockedFxRate ? lockedFxRate.toString() : '15.65';
    if (isActive !== undefined) data.isActive = Boolean(isActive);

    const updated = await prisma.batch.update({
      where: { id },
      data
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Error updating batch:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// DELETE /api/batches/:id (Admin delete batch)
app.delete('/api/batches/:id', authenticateUser, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.batch.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    res.status(404).json({ success: false, error: 'Shipment not found or already deleted.' });
  }
});

// ---------------------------------------------------------------------------
// Product Reviews API (/api/reviews)
// ---------------------------------------------------------------------------

// GET /api/reviews (Get reviews for a product or all)
app.get('/api/reviews', async (req, res) => {
  try {
    const { productId } = req.query;
    const where = productId ? { productId } : {};
    const reviews = await prisma.review.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      // Only what the shop shows — not who wrote it internally (userId).
      select: {
        id: true, productId: true, userName: true, userCity: true, rating: true, title: true,
        comment: true, verified: true, helpfulCount: true, createdAt: true,
        product: { select: { id: true, name: true, slug: true } },
      },
    });
    res.json({ success: true, count: reviews.length, data: reviews });
  } catch (error) {
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// POST /api/reviews (Submit a verified customer review)
// Only signed-in customers who have actually ordered the product may review it,
// so every review on the site is genuinely from a buyer.
app.post('/api/reviews', reviewLimiter, authenticateUser, async (req, res) => {
  try {
    const { productId, rating, title, comment } = req.body;

    if (typeof productId !== 'string' || !productId || !comment || !String(comment).trim()) {
      return res.status(400).json({ success: false, error: 'Product ID and comment are required.' });
    }

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' });
    }

    // Only orders on this account that were actually paid count (an unpaid order costs nothing to place).
    const userOrders = await prisma.order.findMany({
      where: { userId: req.user.id, paymentStatus: 'PAID' },
      select: { items: true },
    });
    const hasBought = userOrders.some((o) => Array.isArray(o.items) && o.items.some((i) => i && i.id === productId));
    if (!hasBought) {
      return res.status(403).json({ success: false, error: 'Only customers who have bought this product can review it.' });
    }
    const already = await prisma.review.findFirst({ where: { productId, userId: req.user.id } });
    if (already) {
      return res.status(409).json({ success: false, error: 'You have already reviewed this product.' });
    }

    const numericRating = Math.min(5, Math.max(1, parseInt(rating, 10) || 5));

    const review = await prisma.review.create({
      data: {
        productId,
        userId: req.user.id,
        userName: req.user.name,
        userCity: req.user.city || 'Accra',
        rating: numericRating,
        title: title ? String(title).trim().slice(0, 120) : null,
        comment: String(comment).trim().slice(0, 2000),
        verified: true,
      }
    });

    // Recalculate and update product's rating and reviewsCount in database
    const allProductReviews = await prisma.review.findMany({ where: { productId } });
    const avgRating = allProductReviews.reduce((sum, r) => sum + r.rating, 0) / allProductReviews.length;
    await prisma.product.update({
      where: { id: productId },
      data: {
        rating: Math.round(avgRating * 10) / 10,
        reviewsCount: allProductReviews.length,
      }
    });

    res.status(201).json({ success: true, data: review });

    notifier.alertAdmins({
      title: `New ${numericRating}★ review — ${product.name}`,
      body: `${req.user.name}: ${review.comment.length > 110 ? `${review.comment.slice(0, 107)}…` : review.comment}`,
      tag: `review-${review.id}`,
    });
  } catch (error) {
    console.error('Error submitting review:', error);
    { console.error(`${req.method} ${req.path} failed:`, error); res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' }); }
  }
});

// ---------------------------------------------------------------------------
// Admin phone alerts (push) & email status
// ---------------------------------------------------------------------------
// GET /api/push/status (Admin) — is everything set up, and which devices get alerts
app.get('/api/push/status', authenticateUser, requireAdmin, async (req, res) => {
  try {
    res.json({
      success: true,
      data: { pushEnabled, publicKey: pushPublicKey(), emailEnabled, devices: await notifier.listDevices() },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not load alert settings.' });
  }
});

// POST /api/push/subscribe (Admin) — this device wants alerts
app.post('/api/push/subscribe', authenticateUser, requireAdmin, async (req, res) => {
  const sub = req.body.subscription;
  if (!pushEnabled) return res.status(400).json({ success: false, error: 'Phone alerts are not set up on the server yet.' });
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    return res.status(400).json({ success: false, error: 'This browser sent an invalid alert subscription.' });
  }
  try {
    await notifier.addSubscription(sub, req.user, req.body.device);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not turn on alerts.' });
  }
});

// POST /api/push/unsubscribe (Admin) — stop alerts on a device
app.post('/api/push/unsubscribe', authenticateUser, requireAdmin, async (req, res) => {
  try {
    await notifier.removeSubscription(String(req.body.endpoint || ''));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Could not turn off alerts.' });
  }
});

// POST /api/push/test (Admin) — send a test alert to every admin device
app.post('/api/push/test', authenticateUser, requireAdmin, async (req, res) => {
  const { sent } = await notifier.alertAdmins({ title: 'CHARI alerts are working', body: 'You will get an alert like this for every new order, item request and review.', tag: 'test' });
  res.json({ success: true, data: { sent } });
});

// ---------------------------------------------------------------------------
// Production Static Serving (Single-Port Deployment)
// ---------------------------------------------------------------------------
const distDir = path.join(__dirname, '../dist');
if (fs.existsSync(distDir)) {
  // The service worker and app manifest must always be fresh so updates reach installed apps.
  for (const file of ['sw.js', 'manifest.webmanifest']) {
    app.get(`/${file}`, (req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, file));
    });
  }
  // Built JS/CSS have content hashes in their names, so they can be cached for a year;
  // index.html must always be re-checked so visitors pick up new deploys.
  // fallthrough:false → a missing old asset returns 404 instead of index.html, so the app can detect it and reload.
  app.use('/assets', express.static(path.join(distDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
  app.use(express.static(distDir, { maxAge: '1d', index: false }));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/uploads')) {
      res.set('Cache-Control', 'no-cache');
      return res.sendFile(path.join(distDir, 'index.html'));
    }
    next();
  });
}

// Unknown API addresses get a JSON 404 (not the shop page or Express's HTML).
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found.', request_id: req.id });
});

// Start server
// Errors that reach here (e.g. a request body that isn't valid JSON) get a plain reply, never details.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ success: false, error: 'The request could not be read.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ success: false, error: 'The request is too large.' });
  console.error(`${req.method} ${req.path} failed (request ${req.id}):`, err);
  // The request id lets the team find this exact error in the logs; it reveals nothing else.
  res.status(500).json({ success: false, error: 'Something went wrong. Please try again.', request_id: req.id });
});

const server = app.listen(PORT, () => {
  console.log(`🚀 CHARI server running on http://localhost:${PORT}`);
  console.log(`📦 Connected to Neon PostgreSQL Database with JWT Auth`);
});

// Render sends SIGTERM before replacing the server on each deploy. Stop taking new requests,
// report "not ready", let requests already in progress finish (up to 10 s), then close the
// database connection cleanly.
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — finishing requests in progress, then stopping.`);
  const force = setTimeout(() => {
    console.error('Requests still running after 10 s — stopping anyway.');
    process.exit(1);
  }, 10000);
  force.unref();
  server.close(async () => {
    try { await prisma.$disconnect(); } catch (error) { console.error('Database disconnect failed:', error.message); }
    clearTimeout(force);
    console.log('Stopped cleanly.');
    process.exit(0);
  });
  server.closeIdleConnections?.();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
