// The Gateway — the public front door (control plane).
//
// Resolves slug → Sandbox → wakes the Cell → authenticates → proxies the caller to
// the Sandbox's Kernel. Phase-0 realization of docs/02 + docs/07. Built on Node's
// built-in http (zero deps); the documented target is Fastify/Express.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import config, { buildInfo } from "../../../packages/config/src/config.js";
import {
  getSandboxBySlug, getPrincipal, grantsFor, resolveSession,
  createSession, revokeSession, ensureSeed, recentAudit, queryAudit,
  mintMachineToken, createSandboxForTenant,
  listGallery, createDesktopTrial, desktopTrial, keepDesktopTrial, extendDesktopTrial, expiredDesktopTrials,
  createAccount, verifyAccount, getPrimarySandboxForTenant,
  createDistro, getDistro, getDistroByName, listDistros, deleteDistro, sandboxCountForTenant,
  createTenant, totalSandboxCount, tenantAgentStats, getAgent,
  listSandboxesForTenant, deleteSandbox,
  getQuota, setQuota, runningAgentCount, isOperator, recordModelUsage,
  getTenant, getTenantProfile, updateTenantProfile, LLM_PROVIDERS, normalizeLlmModel,
  appendAudit,
  listSandboxAccess, revokeSandboxAccess, shareSandbox, listMachineTokens,
  verifyAuditChain,
  createConversation, getConversation, listConversations, renameConversation,
  deleteConversation, appendConversationMessages, conversationMessages,
  updatePrincipalName, updateTenantName, setSandboxVanityDomain, getSandboxByVanityDomain,
  validateVanityDomain,
  listTeamMembers, createTeamMember, removeTeamMember, isTenantAdmin,
  runningCountForTenant, runningAgentCountForTenant, modelUsage,
} from "../../../packages/control-db/src/registry.js";
import { authorize } from "../../../packages/kernel/src/capabilities.js";
import { exposedPorts } from "../../../packages/kernel/src/servers/ports.js";
import { safeResolve, canonicalContained, canonicalLeafContained } from "../../../packages/kernel/src/servers/fs.js";
import { loadManifest, saveManifest } from "../../../packages/manifest/src/manifest.js";
import {
  loadOs, osEvents, resolveTheme, themeCss, resolveAnimation, animationCss, themeKey,
  appDescriptor, widgetDescriptor, effectivePermissions, withheldPermissions,
  readBundleFile, bundleType, safeRelPath, destroyOs,
  importPayload, importBundle, saveOs, docFromDistroSpec, builtinDistro,
  manualIndex, manualPage, manualHeadings,
} from "../../../packages/os/src/index.js";
import { putTenantSecret, removeTenantSecret } from "../../../packages/secrets/src/store.js";
import {
  chooseModel, modelFitsProvider, providerConfig, providerOptions, providersFor,
} from "../../../packages/llm/src/providers.js";
import { antigravityAccounts, claudeAccounts } from "../../../packages/ai-auth/src/tenant.js";
import {
  ClaudeLoginError, exchangeClaudeCode, parsePastedCode, sameState, startClaudeLogin,
} from "../../../packages/ai-auth/src/oauth.js";
import {
  AntigravityLoginError, exchangeAntigravityCode, startAntigravityLogin,
} from "../../../packages/ai-auth/src/antigravity.js";

const maxSandboxes = () => Number(process.env.SANDBOXOS_MAX_SANDBOXES ?? 10);
import { getKernel, _dropKernel } from "../../../packages/kernel/src/kernel.js";
import { clearJobs as forgetJobs } from "../../../packages/kernel/src/servers/job-store.js";
import { stopAllProcs } from "../../../packages/kernel/src/servers/proc.js";
import { getCell } from "../../../packages/cell/src/cell.js";
import { seedVolume } from "../../../packages/cell/src/seed.js";
import { runCommand } from "../../../packages/command-central/src/console.js";
import { runTurn, renderTranscript } from "../../../packages/assistant/src/assistant.js";
import { Scheduler } from "../../../packages/scheduler/src/scheduler.js";
import { streamWindow } from "../../../packages/braiwser/src/stream.js";
import { upgradeWebSocket } from "../../../packages/pty/src/index.js";
import { attachSession } from "../../../packages/kernel/src/pty-sessions.js";
import {
  BraiwserSessions, BraiwserError, inspectRuntime, installRuntime, installState, autoInstallEnabled,
  loadDriver as loadBraiwserDriver, pin as braiwserPin,
} from "../../../packages/braiwser/src/index.js";

/** The host's single Cell Scheduler (wake/hibernate/budget). Exported for the
 *  Gateway's background loops (idle reaper + cron tick) in index.js. */
export const scheduler = new Scheduler({
  maxRunning: Number(process.env.SANDBOXOS_MAX_RUNNING ?? 4),
  idleMs: Number(process.env.SANDBOXOS_IDLE_MS ?? 10 * 60 * 1000),
});

const discardingTrials = new Map();
function discardTrial(sb) {
  if (discardingTrials.has(sb.id)) return discardingTrials.get(sb.id);
  const discard = (async () => {
    stopAllProcs(sb.id);
    for (const session of braiwser.list(sb.id)) await braiwser.close(BraiwserSessions.key(sb.id, session.windowId));
    braiwserOwners.delete(sb.id);
    braiwserSandboxes.delete(sb.id);
    await scheduler.hibernate(sb);
    await getCell(sb).destroy();
    destroyOs(sb);
    forgetJobs(sb);
    _dropKernel(sb.id);
    deleteSandbox(sb.id);
  })().finally(() => discardingTrials.delete(sb.id));
  discardingTrials.set(sb.id, discard);
  return discard;
}
export async function reapDesktopTrials() {
  for (const sb of expiredDesktopTrials()) {
    const pending = desktopTrial(sb.id);
    if (!pending || pending.expires_at > Date.now()) continue;
    if (sandboxCountForTenant(sb.tenant_id) === 1) keepDesktopTrial(sb.id);
    else await discardTrial(sb);
  }
}

// ── Braiwser ────────────────────────────────────────────────────────────────
// The Browser app is Braiwser: a real Chromium per open window, running next to
// the Gateway and driven through Braiwser's own driver (packages/braiwser). A
// window's `localhost:<port>` is that Sandbox's port — through the same checks as
// the /p/<port> preview, made at request time, so revoking a grant or closing a
// port takes effect on the next request rather than the next window.
const braiwserOwners = new Map(); // sandboxId → principalId that last opened a window
export const braiwser = new BraiwserSessions({
  loadDriver: () => loadBraiwserDriver(),
  interactive: true,
  maxSessions: Number(process.env.SANDBOXOS_BRAIWSER_MAX ?? 4),
  maxPerSandbox: Number(process.env.SANDBOXOS_BRAIWSER_PER_SANDBOX ?? 2),
  idleMs: Number(process.env.SANDBOXOS_BRAIWSER_IDLE_MS ?? 3 * 60_000),
  policyFor: (sandboxId) => {
    const sb = braiwserSandbox(sandboxId);
    return sb ? (loadManifest(sb).servers?.net ?? null) : null;
  },
  resolvePort: async (sandboxId, port) => {
    const sb = braiwserSandbox(sandboxId);
    const principalId = braiwserOwners.get(sandboxId);
    if (!sb || !principalId) throw new Error("This machine is not available.");
    if (!authorize(grantsFor(principalId, sb.id), "ports", "access")) throw new Error("You do not hold ports.access on this machine.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("That is not a port.");
    if (!exposedPorts(sb)[String(port)]) {
      throw new Error(`Nothing on this machine's port ${port} is open to the browser. Start something there and open it from Braiwser's start page, or expose it in Ports.`);
    }
    scheduler.touch(sb.id);
    return getCell(sb).endpoint(port);
  },
});
const braiwserSandboxes = new Map(); // sandboxId → slug, so a moved slug is re-read
function braiwserSandbox(sandboxId) {
  const slug = braiwserSandboxes.get(sandboxId);
  const sb = slug ? getSandboxBySlug(slug) : null;
  return sb && sb.id === sandboxId ? sb : null;
}

/** What the Browser window needs to know before it can show anything. Starts the
 *  one-time runtime install on a machine that has none (unless turned off). */
function braiwserStatus() {
  const runtime = inspectRuntime();
  let install = installState();
  if (!runtime.ready && !install.installing && !install.failed && autoInstallEnabled()) {
    installRuntime().catch(() => {});
    install = installState();
  }
  return {
    ready: runtime.ready, reason: runtime.ready ? null : runtime.reason,
    revision: braiwserPin.revision, autoInstall: autoInstallEnabled(), install,
  };
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const cellBackend = () => (config.cellBackend === "local" ? "local" : "docker");

// Backlog #7: the 'local' Cell backend runs commands directly on the host with no
// isolation. When SANDBOXOS_REQUIRE_ISOLATION=1 (production multi-tenant posture)
// the gateway must refuse to create/serve a Cell on the local backend. Default off
// so the zero-dependency dev/test experience (which runs on local) is unchanged.
const requireIsolation = () => process.env.SANDBOXOS_REQUIRE_ISOLATION === "1";

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const OS_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "os", "src");
const OS_SHARED = new Set(["layout.js", "animations.js", "themes.js", "summary.js", "keys.js", "proposals.js", "diff.js"]);
const RESERVED = new Set(["", "login", "logout", "signup", "health", "api", "static", "favicon.ico"]);

// ---- small http helpers ---------------------------------------------------

const sendJson = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
};

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

/** Content types for files streamed out of a Cell. Anything unknown downloads as
 *  a binary blob rather than being guessed at. */
const MIME = {
  ".txt": "text/plain", ".md": "text/markdown", ".log": "text/plain",
  ".json": "application/json", ".xml": "application/xml", ".csv": "text/csv",
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".ts": "text/plain", ".tsx": "text/plain", ".jsx": "text/plain", ".py": "text/plain",
  ".sh": "text/plain", ".yml": "text/yaml", ".yaml": "text/yaml", ".toml": "text/plain",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".avif": "image/avif",
  ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};
const mimeFor = (name) => MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
/** Static assets and the OS/Studio pages: a browser may keep them, but must ask
 *  again every time (no-cache + ETag), so a redeploy is never hidden behind a
 *  cached module graph. Unchanged files cost a 304, not a download. */
function sendFile(res, file, req = null) {
  try {
    const body = fs.readFileSync(file);
    const etag = `"${crypto.createHash("sha1").update(body).digest("hex").slice(0, 20)}"`;
    if (req?.headers?.["if-none-match"] === etag) { res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" }); return res.end(); }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-cache", ETag: etag, "Content-Length": body.length,
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}

// ---- custom app frames ----------------------------------------------------
// A custom app is code the Kernel did not write and the shell does not trust. It
// runs in a sandboxed iframe (opaque origin: no cookies of ours, no parent DOM,
// no storage of ours) under the policy below. Note the explicit origin rather
// than 'self': in an opaque origin 'self' matches nothing, which would block the
// very files we are serving. connect-src stays closed — an app reaches the
// machine through the shell's broker, which holds an attenuated token the frame
// never sees.

function requestOrigin(req) {
  const proto = (req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
  return `${proto}://${req.headers.host}`;
}

function frameCsp(req) {
  const o = requestOrigin(req);
  return [
    "default-src 'none'",
    `script-src ${o} 'unsafe-inline'`,
    `style-src ${o} 'unsafe-inline'`,
    `img-src ${o} data: blob:`,
    `font-src ${o} data:`,
    `media-src ${o} data: blob:`,
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Give every app frame the `sbx` bridge whether or not its author asked for it. */
function injectBridge(html, slug, id, kind) {
  const tag = `<script src="/static/js/os/bridge.js" data-slug="${slug}" data-app="${id}" data-kind="${kind}"></script>`;
  const withBridge = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`)
    : `${tag}\n${html}`;
  return crossOriginModules(withBridge);
}

/**
 * A frame's own module scripts, made loadable.
 *
 * The frame runs at an *opaque* origin (that is the sandbox), so fetching
 * `./app.js` from it is a cross-origin request in CORS mode — and a module
 * script fetched that way sends no cookies, so the Gateway saw an
 * unauthenticated request and refused it. The app's own JavaScript never ran,
 * and the failure was a CORS message in a console nobody could open.
 *
 * Nor can it send one on request: Chrome treats an opaque initiator as
 * cross-site, so even `use-credentials` would carry nothing. The frame therefore
 * reads its own files through the *keyed* route (see `mintAssetKey`), which needs
 * no credentials — and `crossorigin="anonymous"` is what makes the module fetch
 * the plain CORS request that route can answer.
 *
 * We add the attribute rather than requiring authors to know any of this, because
 * "why doesn't my import work" is not a question an OS should make people answer.
 */
function crossOriginModules(html) {
  return html.replace(/<script\b[^>]*>/gi, (tag) => {
    if (!/type\s*=\s*["']module["']/i.test(tag)) return tag;
    if (/\bcrossorigin\b/i.test(tag)) return tag;
    if (!/\bsrc\s*=/i.test(tag)) return tag; // inline module: nothing to fetch
    return tag.replace(/<script\b/i, '<script crossorigin="anonymous"');
  });
}

/**
 * Asset keys: how a sandboxed frame is allowed to read its own files.
 *
 * The frame runs at an opaque origin, and that has a consequence nobody should
 * have to discover from a CORS message: a request it makes for its own
 * ./app.js is cross-origin, and Chrome treats an opaque initiator as
 * cross-site, so the session cookie is not sent. The Gateway then saw an
 * unauthenticated request and refused it — the app's own JavaScript never ran,
 * and the failure surfaced only inside a console nobody could open.
 *
 * So a frame's URL carries an unguessable key as a path segment
 * (/:slug/os/apps/:id/k/<key>/…), minted for whoever opened the window and
 * bound to that Sandbox and that app. Relative imports inside the bundle
 * resolve under the same prefix, so an import works with no cookie at all, and
 * the key grants exactly one thing: reading that app's own source.
 */
const assetKeys = new Map(); // key → { sandboxId, appId, kind, expires }
const ASSET_KEY_TTL_MS = 6 * 60 * 60 * 1000;

function mintAssetKey(sandboxId, appId, kind) {
  // One live key per (sandbox, app) is enough, and it keeps a reloading frame
  // from growing the table: reuse an unexpired one.
  for (const [k, v] of assetKeys) {
    if (v.expires < Date.now()) { assetKeys.delete(k); continue; }
    if (v.sandboxId === sandboxId && v.appId === appId && v.kind === kind) return k;
  }
  const key = crypto.randomBytes(24).toString('base64url');
  assetKeys.set(key, { sandboxId, appId, kind, expires: Date.now() + ASSET_KEY_TTL_MS });
  return key;
}

function resolveAssetKey(key, sandboxId, appId) {
  const found = assetKeys.get(key);
  if (!found || found.expires < Date.now()) return null;
  if (found.sandboxId !== sandboxId || found.appId !== appId) return null;
  return found;
}

/**
 * Serve one file out of a custom app or widget bundle, into a sandboxed frame.
 *
 * The CSP is closed (connect-src none, in particular): an app talks to the
 * machine through the shell's broker, never straight out of the frame. The entry
 * document gets the bridge injected, so `sbx` exists whether or not the author
 * asked for it, and its module scripts get `crossorigin` so they can actually
 * load from an opaque origin.
 *
 * Two routes call this: the keyed one a frame uses (no cookie — see
 * mintAssetKey) and the session-authenticated one everything else uses. The
 * containment checks are the same either way; the only difference is who has
 * already been trusted to ask.
 */
async function serveBundleFile(req, res, { sandbox, slug, isWidget, id, rest, prefix = null, held = null }) {
  const d = loadOs(sandbox);
  const desc = isWidget ? widgetDescriptor(d, id) : appDescriptor(d, id);
  if (!desc || desc.builtin || desc.source?.type !== "bundle") {
    return sendJson(res, 404, { ok: false, error: `no bundle for ${id}` });
  }
  const wanted = safeRelPath(rest || desc.source.entry);
  if (!wanted) return sendJson(res, 400, { ok: false, error: "invalid path" });

  let body, type;
  if (desc.source.origin === "volume") {
    // The app's source is ordinary files in the Cell — editable in the Files
    // panel, versioned by Tide, and read here with the same containment check
    // the raw file endpoint uses.
    if (held && !authorize(held, "fs", "read")) return sendJson(res, 403, { ok: false, error: "denied: fs.read" });
    const cell = getCell(sandbox);
    await cell.ensureRunning();
    try {
      const file = await canonicalContained(cell.root, `${desc.source.volumePath}/${wanted}`);
      body = fs.readFileSync(file);
    } catch { return sendJson(res, 404, { ok: false, error: "not found" }); }
    type = bundleType(wanted) ?? "application/octet-stream";
  } else {
    try {
      const f = readBundleFile(sandbox, isWidget ? "widget" : "app", id, wanted, { encoding: null });
      body = f.content;
      type = f.type;
    } catch { return sendJson(res, 404, { ok: false, error: "not found" }); }
  }

  if (type?.startsWith("text/html")) {
    body = Buffer.from(injectBridge(body.toString("utf8"), slug, id, isWidget ? "widget" : "app"));
  }
  res.writeHead(200, {
    "Content-Type": type ?? "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": frameCsp(req),
    // The frame's origin is opaque, so every fetch it makes for its own files
    // is a CORS request. Reading a bundle is already gated by the key or the
    // session, so allowing the read is not a widening — it is what makes the
    // app's own JavaScript run at all.
    "Access-Control-Allow-Origin": "*",
    "Content-Length": body.length,
  });
  return res.end(body);
}

/**
 * The largest body any route here wants.
 *
 * The biggest legitimate payload is a distro or a machine backup, and the OS
 * document alone is capped at 512 KB; a megabyte is comfortably above anything
 * real and comfortably below "an authenticated caller can make the Gateway hold
 * whatever it likes in memory". Requests that announce more are refused before
 * routing (see `handle`), and `readBody` stops reading at the cap for one that
 * does not announce it honestly.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    let over = false;
    req.on("data", (c) => {
      if (over) return;
      data += c;
      // A body that lied about its length: stop accumulating and hand the
      // handler an empty object, which every route already answers with a
      // sentence naming the field it wanted.
      if (data.length > MAX_BODY_BYTES) { over = true; data = ""; }
    });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    // A socket that dies mid-body must not leave a handler waiting forever.
    req.on("aborted", () => resolve({}));
    req.on("error", () => resolve({}));
  });
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Resolve the calling principal from the session cookie, a Bearer token, or ?token= query param. */
function authenticate(req) {
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const query  = new URL(req.url, "http://localhost").searchParams.get("token") ?? "";
  const token  = bearer || query || cookies(req).sbx_session;
  const session = resolveSession(token);
  return session ? getPrincipal(session.principal_id) : null;
}

/** Backlog #1: a host-operator authority check. Privileged, host-wide endpoints
 *  (full-DB backup, cross-tenant administration) require an operator principal —
 *  a plain logged-in tenant (every self-service signup) is NOT one. */
function requireOperator(principal) {
  return !!principal && isOperator(principal.id);
}

/** Who may change what the whole tenant lives under — its name, its quota, its
 *  domains, its team. The tenant's admin (or an operator), and a device token
 *  that holds everything on the tenant's primary Sandbox: that is what `sbx`
 *  logs in as, and only someone with that authority could have minted it. A
 *  member the admin merely added holds neither. */
function canAdministerTenant(principal) {
  if (!principal) return false;
  if (isTenantAdmin(principal.id)) return true;
  if (principal.kind !== "machine") return false;
  const primary = getPrimarySandboxForTenant(principal.tenant_id);
  return !!primary && grantsFor(principal.id, primary.id).includes("*");
}

async function profileResponse(principal) {
  const tenant = getTenant(principal.tenant_id);
  const profile = getTenantProfile(principal.tenant_id);
  const providers = await providerOptions(principal.tenant_id);
  const active = providers.find((p) => p.id === profile.llm_provider) ?? providers[0];
  return {
    ok: true,
    user: {
      id: principal.id,
      name: principal.name,
      kind: principal.kind,
      isOperator: !!principal.is_operator,
    },
    tenant: {
      id: principal.tenant_id,
      name: tenant?.name ?? principal.tenant_id,
    },
    profile: {
      llmProvider: profile.llm_provider,
      // What the tenant chose (null = "the provider's default") and what calls will use.
      llmModel: profile.llm_model ?? null,
      effectiveModel: chooseModel(profile.llm_provider, { saved: profile.llm_model }),
      onboardingCompleted: !!profile.onboarding_completed,
      keyConfigured: !!active?.configured,
      updatedAt: profile.updated_at,
      providers,
    },
  };
}

// ---- pending Claude subscription logins ------------------------------------
// The PKCE verifier and state of a login in flight, keyed by tenant. In memory and
// short-lived on purpose, not in the DB: the verifier is worthless after the exchange
// and dangerous before it, so the shortest possible life is the right one. A restart
// mid-login costs one click, which is a better trade than persisting the one secret
// that makes a stolen authorization code useful.
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
/** A pasted code is short. Generous enough for a whole URL and nothing more. */
const MAX_PASTED_CODE = 2048;
const DISCONNECTED_CLAUDE = { connected: false, plan: null, expiresAt: null, expired: false, scopes: [] };
const DISCONNECTED_GOOGLE = { connected: false, email: null, expiresAt: null, expired: false, projectId: null };
const pendingLogins = new Map();
/** The same, for Google (Antigravity) logins — a separate map so the two never collide. */
const pendingGoogleLogins = new Map();
/** A GCP project id: 6–30 lowercase letters, digits and hyphens. Google's own rule. */
const GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** Drop anything past its window. Called on each use, so no timer has to exist. */
function sweepPendingLogins() {
  const at = Date.now();
  for (const map of [pendingLogins, pendingGoogleLogins]) {
    for (const [key, entry] of map) if (entry.expiresAt <= at) map.delete(key);
  }
}

// ---- auth rate limiting (backlog #10) -------------------------------------
// Per-IP sliding window on /login + /signup to blunt online credential stuffing
// and signup abuse on the single shared host. In-process map, same shape as the
// net.fetch limiter. Default 10 attempts / 60s; tune via SANDBOXOS_AUTH_RATE.
const AUTH_RATE = Number(process.env.SANDBOXOS_AUTH_RATE ?? 10);
const AUTH_WINDOW_MS = 60_000;
const _authHits = new Map(); // ip -> number[]
function clientIp(req) {
  return (req.headers["x-forwarded-for"]?.split(",")[0]?.trim()) || req.socket?.remoteAddress || "unknown";
}
function authRateLimited(req) {
  if (!AUTH_RATE || AUTH_RATE <= 0) return false;
  const ip = clientIp(req);
  const tnow = Date.now();
  const hits = (_authHits.get(ip) ?? []).filter((t) => tnow - t < AUTH_WINDOW_MS);
  if (hits.length >= AUTH_RATE) { _authHits.set(ip, hits); return true; }
  hits.push(tnow);
  _authHits.set(ip, hits);
  return false;
}

// ---- the request router ---------------------------------------------------

// Subdomain routing: if SANDBOXOS_DOMAIN is set and the Host header looks like
// "{slug}.{domain}", or matches a registered vanity domain, rewrite top to that slug so
// the rest of the handler works identically to path-based routing.
const GLOBAL_RESERVED = new Set(["health", "login", "logout", "signup", "static", "favicon.ico", "api"]);

/** The host a request was addressed to. `X-Forwarded-Host` is a client-settable
 *  header, so it is believed only when the operator says a proxy is in front
 *  (SANDBOXOS_TRUST_PROXY=1) — otherwise any client could choose its own route. */
function requestHost(req) {
  const trustProxy = /^(1|true|yes)$/i.test(process.env.SANDBOXOS_TRUST_PROXY ?? "");
  const forwarded = trustProxy ? req.headers["x-forwarded-host"] : null;
  const hostHeader = String(forwarded ?? req.headers.host ?? "").split(",")[0].trim().toLowerCase();
  // Strip the port; a bracketed IPv6 literal keeps its colons.
  return hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0];
}

/** Hosts that are the Gateway itself and so can never be a tenant's vanity
 *  domain: the configured domain, any the operator lists, and the one this very
 *  request arrived on. Without this a tenant could claim the Gateway's own
 *  hostname and have every other tenant's requests routed into their Sandbox. */
function gatewayHosts(req) {
  const hosts = new Set();
  for (const h of (process.env.SANDBOXOS_PUBLIC_HOSTS ?? "").split(",")) {
    if (h.trim()) hosts.add(h.trim().toLowerCase());
  }
  const configured = (process.env.SANDBOXOS_DOMAIN ?? "").trim().toLowerCase();
  if (configured) hosts.add(configured);
  const here = req ? requestHost(req) : "";
  if (here) hosts.add(here);
  return hosts;
}

function extractSubdomainSlug(req) {
  const host = requestHost(req);
  if (!host) return null;
  const configuredDomain = (process.env.SANDBOXOS_DOMAIN ?? "").trim().toLowerCase();
  if (configuredDomain) {
    const suffix = `.${configuredDomain}`;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && SLUG_RE.test(sub)) return sub;
    }
  }
  // The Gateway's own names are never vanity-routed, whatever a row says.
  if (gatewayHosts(null).has(host)) return null;
  const vanity = getSandboxByVanityDomain(host);
  if (vanity) return vanity.slug;
  return null;
}

/** A vanity domain a tenant may claim, or a thrown 400. */
function claimableVanityDomain(req, domain) {
  const clean = validateVanityDomain(domain);
  if (clean && gatewayHosts(req).has(clean)) {
    const err = new Error("invalid domain: that host is the gateway itself");
    err.statusCode = 400;
    throw err;
  }
  return clean;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const segments = url.pathname.split("/").map(decodeURIComponent);

  // Subdomain slug rewrites path: "alice.example.com/exec" → top="alice", action="exec"
  const subSlug = extractSubdomainSlug(req);
  if (subSlug && !GLOBAL_RESERVED.has(segments[1])) {
    segments.splice(1, 0, subSlug); // insert slug at position 1
  }

  const top = segments[1] ?? "";

  // Static assets.
  // A few of packages/os's modules have no Node imports on purpose: the tiling
  // arithmetic, the theme grammar and the motion compiler. Serving them to the
  // browser from the same file the Kernel imports is how the shell and the server
  // can never disagree about what a tree or a preset means.
  if (top === "static" && segments[2] === "js" && segments[3] === "os" && segments[4] === "lib" && OS_SHARED.has(segments[5])) {
    return sendFile(res, path.join(OS_SRC, segments[5]), req);
  }
  if (top === "static") return sendFile(res, path.join(PUBLIC, ...segments.slice(2)), req);
  if (top === "favicon.ico") return sendFile(res, path.join(PUBLIC, "favicon.svg"));

  // Auth endpoints. Rate-limited per-IP (backlog #10) before any credential work.
  if ((top === "login" || top === "signup") && req.method === "POST" && authRateLimited(req)) {
    return sendJson(res, 429, { ok: false, error: "too many attempts, slow down" });
  }
  if (top === "login" && req.method === "POST") {
    const body = await readBody(req);
    const username = typeof body?.username === "string" ? body.username.trim() : null;
    const password = typeof body?.password === "string" ? body.password : (body?.password == null ? null : String(body.password));
    // Username+password login (Phase 4 accounts).
    if (username !== null) {
      if (!username || !password) return sendJson(res, 401, { ok: false, error: "invalid username or password" });
      const principal = verifyAccount(username, password);
      if (!principal) return sendJson(res, 401, { ok: false, error: "invalid username or password" });
      const sb = getPrimarySandboxForTenant(principal.tenant_id);
      if (!sb) return sendJson(res, 500, { ok: false, error: "no sandbox for account" });
      const token = createSession(principal.id, "session");
      res.setHeader("Set-Cookie", `sbx_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
      return sendJson(res, 200, { ok: true, slug: sb.slug, username });
    }
    // Legacy single-password login.
    if (!password || password !== config.password) return sendJson(res, 401, { ok: false, error: "wrong password" });
    const { owner, sandbox } = ensureSeed(config.cellBackend === "local" ? "local" : config.cellBackend);
    const token = createSession(owner.id, "session");
    res.setHeader("Set-Cookie", `sbx_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
    return sendJson(res, 200, { ok: true, slug: sandbox.slug });
  }
  if (top === "logout" && req.method === "POST") {
    revokeSession(cookies(req).sbx_session);
    res.setHeader("Set-Cookie", "sbx_session=; HttpOnly; Path=/; Max-Age=0");
    return sendJson(res, 200, { ok: true });
  }

  // Self-service signup: create a new tenant + sandbox for a new user.
  if (top === "signup" && req.method === "POST") {
    const body = await readBody(req);
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!username || !password || username.length < 2 || password.length < 8)
      return sendJson(res, 400, { ok: false, error: "username (min 2 chars) and password (min 8 chars) required" });
    const slug = username.toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 32);
    if (RESERVED.has(slug) || !SLUG_RE.test(slug))
      return sendJson(res, 400, { ok: false, error: "username produces an invalid slug" });
    try {
      const tenant = createTenant(username);
      const acc = createAccount(tenant.id, { username, password });
      const sandbox = createSandboxForTenant(tenant.id, acc.principalId, { slug, name: `${username}'s Sandbox`, cellBackend: cellBackend() });
      seedVolume(sandbox); // an empty machine is an uninformative first impression
      const token = createSession(acc.principalId, "session");
      res.setHeader("Set-Cookie", `sbx_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
      return sendJson(res, 200, { ok: true, slug: sandbox.slug, username });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: e.message });
    }
  }

  // Health check (no auth required). Surfaces the Cell backend (backlog #7) so an
  // operator can SEE whether Cells run with real isolation or on the unisolated
  // 'local' backend, and whether isolation is being enforced.
  if (top === "health" && req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      uptime: process.uptime(),
      sandboxes: totalSandboxCount(),
      tunnel: !!process.env.SANDBOXOS_TUNNEL_TOKEN,
      cellBackend: cellBackend(),
      isolationEnforced: requireIsolation(),
      build: buildInfo(),
    });
  }

  // API: tenant stats (auth required).
  if (top === "api" && segments[2] === "stats") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const tenantQuota = getQuota(principal.tenant_id);
    const agentStats = tenantAgentStats(principal.tenant_id);
    const sandboxesCount = sandboxCountForTenant(principal.tenant_id);
    const runningCount = runningCountForTenant(principal.tenant_id);
    const runningAgents = runningAgentCountForTenant(principal.tenant_id);
    const usage = modelUsage(principal.tenant_id);
    return sendJson(res, 200, {
      ok: true,
      tenant: { id: principal.tenant_id, name: principal.name },
      sandboxes: sandboxesCount,
      runningSandboxes: runningCount,
      agents: agentStats,
      runningAgents,
      quota: {
        maxSandboxes: Math.min(tenantQuota.max_sandboxes, maxSandboxes()),
        maxAgents: tenantQuota.max_agents,
        maxRunning: tenantQuota.max_running,
        memMb: tenantQuota.mem_mb,
        cpuShares: tenantQuota.cpu_shares,
        maxDiskMb: tenantQuota.max_disk_mb,
        networkEgress: tenantQuota.network_egress,
      },
      usage: {
        sandboxes: sandboxesCount,
        runningSandboxes: runningCount,
        runningAgents,
        tokens: usage.total,
      },
    });
  }

  // API: profile / onboarding state. API keys are stored encrypted as tenant
  // secrets; responses only report configured/not-configured state.
  if (top === "api" && segments[2] === "profile") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (req.method === "GET") return sendJson(res, 200, await profileResponse(principal));
    if (req.method === "POST" || req.method === "PUT") {
      const body = await readBody(req);
      const { llmProvider, llmModel, apiKey, clearApiKey, completeOnboarding, onboardingCompleted, name, tenantName } = body ?? {};
      const current = getTenantProfile(principal.tenant_id);
      let provider = current.llm_provider;
      if (llmProvider != null) {
        if (typeof llmProvider !== "string") {
          return sendJson(res, 400, { ok: false, error: "llmProvider must be a string" });
        }
        provider = String(llmProvider).trim().toLowerCase();
        if (!LLM_PROVIDERS.includes(provider)) {
          return sendJson(res, 400, { ok: false, error: `provider must be one of: ${LLM_PROVIDERS.join(", ")}` });
        }
      }

      // The model. Absent keeps the saved one; null or "" goes back to the provider's
      // catalogue default. A typed-in id the catalogue has never heard of is accepted —
      // providers ship models faster than any catalogue — but one the catalogue knows
      // belongs to a *different* provider is refused, because sending `gpt-5` with a
      // Claude key is a mistake rather than a model too new to be listed.
      let model;
      if (llmModel !== undefined) {
        if (llmModel !== null && typeof llmModel !== "string") {
          return sendJson(res, 400, { ok: false, error: "llmModel must be a string or null" });
        }
        try {
          model = normalizeLlmModel(llmModel);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
        if (model && !modelFitsProvider(model, provider)) {
          return sendJson(res, 400, {
            ok: false,
            error: `${model} is a ${providersFor(model).join(" / ")} model, not ${provider}. Choose one of ${provider}'s models or switch provider.`,
            providers: providersFor(model),
          });
        }
      } else if (provider !== current.llm_provider && current.llm_model && !modelFitsProvider(current.llm_model, provider)) {
        // Switching provider leaves a saved model from the old one behind; it would only be
        // skipped at call time, so clear it now and let the profile say what is used.
        model = null;
      }

      // Everything is checked before anything is written, so a refused rename
      // does not leave half the request applied.
      if (name != null && typeof name !== "string") return sendJson(res, 400, { ok: false, error: "name must be a string" });
      if (tenantName != null) {
        if (typeof tenantName !== "string") return sendJson(res, 400, { ok: false, error: "tenantName must be a string" });
        // The tenant's name belongs to the tenant, not to each of its members.
        if (!canAdministerTenant(principal)) {
          return sendJson(res, 403, { ok: false, error: "admin authority required to rename the organization" });
        }
        try {
          updateTenantName(principal.tenant_id, tenantName.trim());
        } catch (err) {
          return sendJson(res, err.statusCode ?? 409, { ok: false, error: err.message });
        }
      }
      if (name != null) updatePrincipalName(principal.id, name.trim());

      // A subscription provider has no key to store: its credential is an OAuth login
      // held under /api/claude-code (or the host's own CLI). Quietly ignoring a key sent
      // for one is better than inventing a secret name nothing will ever read.
      const cfg = providerConfig(provider);
      if (cfg.secretName) {
        if (apiKey != null && String(apiKey).trim()) {
          putTenantSecret(principal.tenant_id, cfg.secretName, String(apiKey).trim());
        } else if (clearApiKey) {
          removeTenantSecret(principal.tenant_id, cfg.secretName);
        }
      }

      updateTenantProfile(principal.tenant_id, {
        llmProvider: provider,
        llmModel: model,
        onboardingCompleted: completeOnboarding ?? onboardingCompleted,
      });
      const refreshed = getPrincipal(principal.id) ?? principal;
      return sendJson(res, 200, await profileResponse(refreshed));
    }
  }

  // ── Claude subscription login ──────────────────────────────────────────────
  //
  //   POST   /api/claude-code/login            begin — returns the URL to approve at
  //   POST   /api/claude-code/login/complete   finish — takes the pasted code
  //   GET    /api/claude-code                  is this tenant connected, and to what
  //   DELETE /api/claude-code                  disconnect
  //
  // Anyone signed in may call these, not just an operator, and that distinction is the
  // whole point of the flow. Which provider a deployment offers is an operator decision;
  // *whose plan pays* is the user's own, and a per-tenant credential only an operator
  // could install would be neither.
  if (top === "api" && segments[2] === "claude-code") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const accountId = principal.tenant_id;
    const accounts = claudeAccounts(accountId);

    if (req.method === "GET" && !segments[3]) {
      return sendJson(res, 200, { ok: true, ...(await accounts.status(accountId)) });
    }

    if (req.method === "DELETE" && !segments[3]) {
      pendingLogins.delete(accountId);
      await accounts.forget(accountId);
      appendAudit({
        sandboxId: null, principalId: principal.id, onBehalfOf: null,
        server: "claude-code", tool: "disconnect", resultKind: "ok",
      });
      return sendJson(res, 200, { ok: true, ...DISCONNECTED_CLAUDE });
    }

    if (req.method === "POST" && segments[3] === "login" && !segments[4]) {
      sweepPendingLogins();
      const started = startClaudeLogin();
      // The verifier stays here. Only the URL crosses to the browser — it is the one
      // secret that makes a stolen authorization code useful.
      pendingLogins.set(accountId, {
        verifier: started.verifier, state: started.state, expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
      });
      return sendJson(res, 200, {
        ok: true, url: started.url, expiresInSeconds: Math.round(PENDING_LOGIN_TTL_MS / 1000),
      });
    }

    if (req.method === "POST" && segments[3] === "login" && segments[4] === "complete") {
      sweepPendingLogins();
      const entry = pendingLogins.get(accountId);
      if (!entry) {
        return sendJson(res, 400, {
          ok: false, error: "That login has expired or was never started. Begin it again.",
        });
      }

      const { code } = await readBody(req);
      if (typeof code !== "string" || code.length > MAX_PASTED_CODE) {
        return sendJson(res, 400, { ok: false, error: "Paste the code from the approval page." });
      }
      const parsed = parsePastedCode(code);
      if (!parsed) {
        return sendJson(res, 400, { ok: false, error: "That does not look like an authorization code." });
      }
      // The state binds this code to the login *this* tenant started. A code obtained in
      // somebody else's approval, pasted here, has to be refused — that is the entire job
      // of the parameter, and skipping the check because the code "looks right" loses it.
      if (parsed.state !== null && !sameState(entry.state, parsed.state)) {
        return sendJson(res, 400, {
          ok: false, error: "That code came from a different login. Start again and use the newest link.",
        });
      }

      // Single use either way: a code that failed to exchange cannot be retried, and one
      // that succeeded must not be replayed.
      pendingLogins.delete(accountId);

      try {
        const identity = await exchangeClaudeCode({
          code: parsed.code, state: entry.state, verifier: entry.verifier,
        });
        await accounts.save(accountId, identity);
        appendAudit({
          sandboxId: null, principalId: principal.id, onBehalfOf: null,
          server: "claude-code", tool: "connect", args: { plan: identity.subscriptionType },
          resultKind: "ok",
        });
        return sendJson(res, 200, { ok: true, ...(await accounts.status(accountId)) });
      } catch (e) {
        if (e instanceof ClaudeLoginError) {
          return sendJson(res, 400, { ok: false, error: e.message, restart: e.restart });
        }
        return sendJson(res, 502, { ok: false, error: e.message });
      }
    }

    return sendJson(res, 405, { ok: false, error: "unsupported method for /api/claude-code" });
  }

  // ── Google subscription login (Gemini via Antigravity) ─────────────────────
  //
  //   POST   /api/antigravity/login            begin — returns the URL to approve at
  //   POST   /api/antigravity/login/complete   finish — takes the pasted code (+ projectId)
  //   GET    /api/antigravity                  is this tenant connected, and as whom
  //   POST   /api/antigravity/project          set or clear the GCP project id
  //   DELETE /api/antigravity                  disconnect
  //
  // The /api/claude-code flow, with Google's endpoints: the user approves on Google's
  // page, which shows a code instead of redirecting (a Gateway has no loopback port),
  // and pastes it back. Google's code carries no state, so the PKCE verifier held here
  // is what binds a code to this tenant's login.
  if (top === "api" && segments[2] === "antigravity") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const accountId = principal.tenant_id;
    const accounts = antigravityAccounts(accountId);

    if (req.method === "GET" && !segments[3]) {
      return sendJson(res, 200, { ok: true, ...(await accounts.status(accountId)) });
    }

    if (req.method === "DELETE" && !segments[3]) {
      pendingGoogleLogins.delete(accountId);
      await accounts.forget(accountId);
      appendAudit({
        sandboxId: null, principalId: principal.id, onBehalfOf: null,
        server: "antigravity", tool: "disconnect", resultKind: "ok",
      });
      return sendJson(res, 200, { ok: true, ...DISCONNECTED_GOOGLE });
    }

    if (req.method === "POST" && segments[3] === "project" && !segments[4]) {
      const { projectId } = await readBody(req);
      const value = typeof projectId === "string" ? projectId.trim() : "";
      if (value && !GCP_PROJECT_RE.test(value)) {
        return sendJson(res, 400, { ok: false, error: "That is not a Google Cloud project id." });
      }
      if (!(await accounts.status(accountId)).connected) {
        return sendJson(res, 400, { ok: false, error: "Connect a Google account first." });
      }
      await accounts.setProjectId(accountId, value || null);
      return sendJson(res, 200, { ok: true, ...(await accounts.status(accountId)) });
    }

    if (req.method === "POST" && segments[3] === "login" && !segments[4]) {
      sweepPendingLogins();
      const started = startAntigravityLogin();
      pendingGoogleLogins.set(accountId, {
        verifier: started.verifier, state: started.state, expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
      });
      return sendJson(res, 200, {
        ok: true, url: started.url, expiresInSeconds: Math.round(PENDING_LOGIN_TTL_MS / 1000),
      });
    }

    if (req.method === "POST" && segments[3] === "login" && segments[4] === "complete") {
      sweepPendingLogins();
      const entry = pendingGoogleLogins.get(accountId);
      if (!entry) {
        return sendJson(res, 400, {
          ok: false, error: "That login has expired or was never started. Begin it again.",
        });
      }

      const { code, projectId } = await readBody(req);
      if (typeof code !== "string" || code.length > MAX_PASTED_CODE) {
        return sendJson(res, 400, { ok: false, error: "Paste the code from the approval page." });
      }
      const parsed = parsePastedCode(code);
      if (!parsed) {
        return sendJson(res, 400, { ok: false, error: "That does not look like an authorization code." });
      }
      if (parsed.state !== null && !sameState(entry.state, parsed.state)) {
        return sendJson(res, 400, {
          ok: false, error: "That code came from a different login. Start again and use the newest link.",
        });
      }
      const project = typeof projectId === "string" ? projectId.trim() : "";
      if (project && !GCP_PROJECT_RE.test(project)) {
        return sendJson(res, 400, { ok: false, error: "That is not a Google Cloud project id." });
      }

      // Single use either way.
      pendingGoogleLogins.delete(accountId);

      try {
        const identity = await exchangeAntigravityCode({ code: parsed.code, verifier: entry.verifier });
        await accounts.save(accountId, identity, project || undefined);
        appendAudit({
          sandboxId: null, principalId: principal.id, onBehalfOf: null,
          server: "antigravity", tool: "connect", args: { email: identity.email }, resultKind: "ok",
        });
        return sendJson(res, 200, { ok: true, ...(await accounts.status(accountId)) });
      } catch (e) {
        if (e instanceof AntigravityLoginError) {
          return sendJson(res, 400, { ok: false, error: e.message, restart: e.restart });
        }
        return sendJson(res, 502, { ok: false, error: e.message });
      }
    }

    return sendJson(res, 405, { ok: false, error: "unsupported method for /api/antigravity" });
  }

  // API: per-tenant quota — read current limits or update them.
  if (top === "api" && segments[2] === "quota") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (req.method === "GET") {
      const q = getQuota(principal.tenant_id);
      const usage = {
        sandboxes: sandboxCountForTenant(principal.tenant_id),
        runningSandboxes: runningCountForTenant(principal.tenant_id),
        runningAgents: runningAgentCountForTenant(principal.tenant_id),
        agentStats: tenantAgentStats(principal.tenant_id),
        tokensUsed: modelUsage(principal.tenant_id).total,
      };
      return sendJson(res, 200, { ok: true, quota: q, usage });
    }
    if (req.method === "POST") {
      const { tenantId, maxSandboxes, maxAgents, maxRunning, memMb, cpuShares, maxDiskMb, networkEgress } = await readBody(req);
      // Backlog #1 (IDOR fix): a caller may only write its OWN tenant's quota.
      // Administering ANY OTHER tenant's quota (the attacker-supplied tenantId
      // path — e.g. setting a victim's max_running to 0) requires operator authority.
      const targetTenant = tenantId ?? principal.tenant_id;
      if (targetTenant !== principal.tenant_id && !requireOperator(principal)) {
        return sendJson(res, 403, { ok: false, error: "operator authority required to modify another tenant's quota" });
      }
      // A tenant has members now, and a member is not the tenant: only its admin
      // (or an operator) sets the limits everyone in it lives under.
      if (!canAdministerTenant(principal)) {
        return sendJson(res, 403, { ok: false, error: "admin authority required to modify the organization's quota" });
      }
      try {
        const updated = setQuota(targetTenant, { maxSandboxes, maxAgents, maxRunning, memMb, cpuShares, maxDiskMb, networkEgress });
        const usage = {
          sandboxes: sandboxCountForTenant(targetTenant),
          runningSandboxes: runningCountForTenant(targetTenant),
          runningAgents: runningAgentCountForTenant(targetTenant),
          agentStats: tenantAgentStats(targetTenant),
          tokensUsed: modelUsage(targetTenant).total,
        };
        return sendJson(res, 200, { ok: true, quota: updated, usage });
      } catch (err) {
        return sendJson(res, err.statusCode ?? 400, { ok: false, error: err.message });
      }
    }
  }

  // API: organization team access.
  if (top === "api" && segments[2] === "team") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (req.method === "GET" && !segments[3]) {
      const members = listTeamMembers(principal.tenant_id);
      return sendJson(res, 200, { ok: true, members });
    }
    if (req.method === "POST" && !segments[3]) {
      if (!canAdministerTenant(principal)) {
        return sendJson(res, 403, { ok: false, error: "admin or operator authority required to add team members" });
      }
      const body = await readBody(req);
      const username = typeof body?.username === "string" ? body.username.trim() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      const name = typeof body?.name === "string" ? body.name.trim() : null;
      if (username.length < 2 || password.length < 8) {
        return sendJson(res, 400, { ok: false, error: "username (min 2 chars) and password (min 8 chars) required" });
      }
      try {
        const member = createTeamMember(principal.tenant_id, { username, password, name });
        return sendJson(res, 201, { ok: true, member });
      } catch (err) {
        return sendJson(res, 409, { ok: false, error: err.message });
      }
    }
    if (req.method === "DELETE" && segments[3]) {
      if (!canAdministerTenant(principal)) {
        return sendJson(res, 403, { ok: false, error: "admin or operator authority required to remove team members" });
      }
      const targetId = segments[3];
      if (targetId === principal.id) {
        return sendJson(res, 400, { ok: false, error: "cannot remove yourself from the team" });
      }
      try {
        const result = removeTeamMember(principal.tenant_id, targetId);
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const code = err.statusCode ?? (err.message.includes("not found") ? 404 : 400);
        return sendJson(res, code, { ok: false, error: err.message });
      }
    }
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  }

  // API: domain / slug resolution.
  if (top === "api" && segments[2] === "resolve" && req.method === "GET") {
    const domainParam = url.searchParams.get("domain")?.trim().toLowerCase();
    const slugParam = url.searchParams.get("slug")?.trim().toLowerCase();
    const configuredDomain = (process.env.SANDBOXOS_DOMAIN ?? "").trim().toLowerCase();

    if (domainParam) {
      let sb = getSandboxByVanityDomain(domainParam);
      if (!sb && configuredDomain && domainParam.endsWith(`.${configuredDomain}`)) {
        const extracted = domainParam.slice(0, -(`.${configuredDomain}`).length);
        sb = getSandboxBySlug(extracted);
      }
      if (!sb) return sendJson(res, 404, { ok: false, error: `no sandbox resolving for domain: ${domainParam}` });
      return sendJson(res, 200, {
        ok: true,
        slug: sb.slug,
        domain: configuredDomain ? `${sb.slug}.${configuredDomain}` : null,
        vanityDomain: sb.vanity_domain ?? null,
      });
    }

    if (slugParam) {
      const sb = getSandboxBySlug(slugParam);
      if (!sb) return sendJson(res, 404, { ok: false, error: `no sandbox found for slug: ${slugParam}` });
      return sendJson(res, 200, {
        ok: true,
        slug: sb.slug,
        domain: configuredDomain ? `${sb.slug}.${configuredDomain}` : null,
        vanityDomain: sb.vanity_domain ?? null,
      });
    }

    return sendJson(res, 400, { ok: false, error: "domain or slug query parameter required" });
  }

  // API: control-DB backup — streams the raw SQLite file. Backlog #1: this is a
  // host-wide operator action (it exfiltrates EVERY tenant's data), so it is
  // gated behind operator authority — never reachable by a self-service signup.
  // GET /api/admin/backup → application/octet-stream
  if (top === "api" && segments[2] === "admin" && segments[3] === "backup" && req.method === "GET") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (!requireOperator(principal)) return sendJson(res, 403, { ok: false, error: "operator authority required" });
    const dbPath = config.dbPath;
    if (!fs.existsSync(dbPath)) return sendJson(res, 404, { ok: false, error: "database file not found" });
    const stat = fs.statSync(dbPath);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="sandboxos-${Date.now()}.db"`,
      "Content-Length": String(stat.size),
    });
    fs.createReadStream(dbPath).pipe(res);
    return;
  }

  // API: verify the audit hash chain. The chain links every Sandbox's events in
  // one sequence, so it can only be verified host-wide — an operator action.
  if (top === "api" && segments[2] === "admin" && segments[3] === "audit" && segments[4] === "verify" && req.method === "GET") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (!requireOperator(principal)) return sendJson(res, 403, { ok: false, error: "operator authority required" });
    return sendJson(res, 200, { ok: true, ...verifyAuditChain() });
  }

  // API: who am I?
  if (top === "api" && segments[2] === "me") {
    const principal = authenticate(req);
    const sandbox = principal ? getPrimarySandboxForTenant(principal.tenant_id) : null;
    return sendJson(res, 200, { authenticated: !!principal, slug: sandbox?.slug ?? null });
  }

  // API: list all Sandboxes for the authenticated tenant.
  if (top === "api" && segments[2] === "sandboxes" && req.method === "GET" && !segments[3]) {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const sandboxes = listSandboxesForTenant(principal.tenant_id).map((sb) => ({
      id: sb.id, slug: sb.slug, name: sb.name,
      vanity_domain: sb.vanity_domain ?? null,
      vanityDomain: sb.vanity_domain ?? null,
      cell_backend: sb.cell_backend,
      state: scheduler.isRunning(sb.id) ? "running" : sb.state,
      last_active_at: sb.last_active_at, created_at: sb.created_at,
    }));
    return sendJson(res, 200, { ok: true, sandboxes });
  }

  // API: configure vanity domain for a sandbox
  if (top === "api" && segments[2] === "sandboxes" && segments[3] && segments[4] === "domain" && req.method === "POST") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const sb = getSandboxBySlug(segments[3]);
    if (!sb || sb.tenant_id !== principal.tenant_id)
      return sendJson(res, 404, { ok: false, error: "sandbox not found" });
    const { domain, vanityDomain } = await readBody(req);
    if (!canAdministerTenant(principal)) {
      return sendJson(res, 403, { ok: false, error: "admin authority required to set a vanity domain" });
    }
    const targetDomain = vanityDomain !== undefined ? vanityDomain : domain;
    try {
      const result = setSandboxVanityDomain(sb.id, claimableVanityDomain(req, targetDomain ?? null));
      return sendJson(res, 200, { ok: true, slug: sb.slug, vanityDomain: result.vanityDomain });
    } catch (e) {
      const code = e.statusCode ?? (e.message.includes("already in use") ? 409 : 400);
      return sendJson(res, code, { ok: false, error: e.message });
    }
  }

  // API: delete a Sandbox — hibernate + destroy cell + remove from DB.
  if (top === "api" && segments[2] === "sandboxes" && segments[3] && !segments[4] && req.method === "DELETE") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const sb = getSandboxBySlug(segments[3]);
    if (!sb || sb.tenant_id !== principal.tenant_id)
      return sendJson(res, 404, { ok: false, error: "sandbox not found" });
    // Being in the tenant is not owning the machine: deleting one takes the
    // tenant's admin, or whoever holds everything on that Sandbox.
    if (!canAdministerTenant(principal) && !grantsFor(principal.id, sb.id).includes("*"))
      return sendJson(res, 403, { ok: false, error: "not authorized to delete this sandbox" });
    if (sandboxCountForTenant(principal.tenant_id) <= 1)
      return sendJson(res, 409, { ok: false, error: "cannot delete the last sandbox" });
    if (scheduler.isRunning(sb.id)) await scheduler.hibernate(sb);
    try { await getCell(sb).destroy(); } catch {}
    destroyOs(sb); // the desktop, and every custom app's source, go with the machine
    forgetJobs(sb);  // …and so does the list of what it was running
    _dropKernel(sb.id);
    deleteSandbox(sb.id);
    return sendJson(res, 200, { ok: true, deleted: sb.slug });
  }

  // API: create a new Sandbox (optionally from a distro template).
  if (top === "api" && segments[2] === "sandboxes" && req.method === "POST" && !segments[3]) {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const { slug: requestedSlug, name, distro: distroName, seed, vanityDomain, domain, trial } = await readBody(req);
    const newSlug = trial ? "try-" + crypto.randomUUID().slice(0, 12) : requestedSlug;
    if (trial) {
      const origin = getSandboxBySlug(trial.origin);
      if (!origin || origin.tenant_id !== principal.tenant_id || !grantsFor(principal.id, origin.id).length)
        return sendJson(res, 403, { ok: false, error: "Origin desktop unavailable" });
      if (!builtinDistro(trial.distro) && !listGallery(principal.tenant_id, { principalId: principal.id }).some(d => d.id === trial.distro && d.has_os))
        return sendJson(res, 404, { ok: false, error: "Desktop unavailable in the gallery" });
      if (desktopTrial(origin.id)) return sendJson(res, 409, { ok: false, error: "Keep or leave this trial before starting another." });
    }
    if (!SLUG_RE.test(newSlug ?? "") || RESERVED.has(newSlug)) return sendJson(res, 400, { ok: false, error: "invalid slug" });
    const targetDomain = vanityDomain || domain;
    if (targetDomain) {
      if (!canAdministerTenant(principal)) {
        return sendJson(res, 403, { ok: false, error: "admin authority required to set a vanity domain" });
      }
      try {
        const cleanDomain = claimableVanityDomain(req, targetDomain);
        const existing = getSandboxByVanityDomain(cleanDomain);
        if (existing) {
          return sendJson(res, 409, { ok: false, error: `vanity domain already in use: ${cleanDomain}` });
        }
      } catch (domErr) {
        const code = domErr.statusCode ?? 400;
        return sendJson(res, code, { ok: false, error: domErr.message });
      }
    }
    // Backlog #7: fail safe — never create a Cell on the unisolated local backend
    // when isolation is required (production multi-tenant posture).
    if (requireIsolation() && cellBackend() === "local")
      return sendJson(res, 503, { ok: false, error: "isolation required: local Cell backend is disabled (install Docker)" });
    const sbQuota = getQuota(principal.tenant_id);
    // Effective limit: lower of per-tenant quota and the system-wide env cap.
    const effectiveMaxSb = Math.min(sbQuota.max_sandboxes, maxSandboxes());
    if (sandboxCountForTenant(principal.tenant_id) >= effectiveMaxSb)
      return sendJson(res, 429, { ok: false, error: `sandbox quota exceeded (max ${effectiveMaxSb})` });
    try {
      const options = { slug: newSlug, name, cellBackend: cellBackend() };
      if (trial) {
        const sb = createDesktopTrial(principal, options, trial.origin);
        try {
          seedVolume(sb);
          await scheduler.wake(sb, sbQuota);
          const kernel = await getKernel(sb);
          const asOwner = (tool, args) => kernel.call({ principalId: principal.id, heldPatterns: grantsFor(principal.id, sb.id), server: "desktop", tool, args });
          const forked = await asOwner("distroFork", { id: trial.distro });
          if (!forked.ok) throw new Error(forked.error);
          const ready = await asOwner("setup", { skip: true });
          if (!ready.ok) throw new Error(ready.error);
          return sendJson(res, 201, { ok: true, slug: sb.slug });
        } catch (e) { await discardTrial(sb); throw e; }
      }
      const sb = createSandboxForTenant(principal.tenant_id, principal.id, options);
      if (targetDomain) {
        try {
          const resDomain = setSandboxVanityDomain(sb.id, targetDomain);
          sb.vanity_domain = resDomain.vanityDomain;
        } catch (domErr) {
          deleteSandbox(sb.id);
          const code = domErr.statusCode ?? (domErr.message.includes("already in use") ? 409 : 400);
          return sendJson(res, code, { ok: false, error: domErr.message });
        }
      }
      seedVolume(sb);
      let wearing = null;
      if (distroName) {
        // A distro is one snapshot with two layers: the Cell's composition
        // (its manifest) and, when it has one, the desktop. A new machine
        // wakes up wearing both. Your tenant's rows, or anyone's public one.
        const distro = getDistroByName(principal.tenant_id, distroName) ?? getDistro(distroName);
        if (distro && (distro.tenant_id === principal.tenant_id || distro.visibility === "public")) {
          if (distro.manifest?.servers) saveManifest(sb, { ...loadManifest(sb), ...distro.manifest, installed: {} });
          if (distro.os) {
            try {
              const { doc, bundles } = importPayload(distro.os, {
                name: name ?? distro.name,
                distro: { id: distro.id, name: distro.name, tenant: distro.tenant_id, visibility: distro.visibility ?? "tenant" },
                trusted: distro.tenant_id === principal.tenant_id,
              });
              for (const [id, files] of Object.entries(bundles.apps ?? {})) importBundle(sb, "app", id, files);
              for (const [kind, files] of Object.entries(bundles.widgets ?? {})) importBundle(sb, "widget", kind, files);
              saveOs(sb, doc, { label: `from ${distro.name}` });
              wearing = distro.name;
            } catch { /* a bad payload leaves a plain machine, not no machine */ }
          }
        }
      } else if (seed) {
        // First run does not have to be Developer Box: any built-in seed will do.
        const spec = builtinDistro(String(seed));
        if (spec) { saveOs(sb, docFromDistroSpec(spec, { name: name ?? spec.name }), { label: `seed ${spec.name}` }); wearing = spec.name; }
      }
      return sendJson(res, 200, { ok: true, slug: sb.slug, ...(wearing ? { wearing } : {}), ...(sb.vanity_domain ? { vanityDomain: sb.vanity_domain } : {}) });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: e.message });
    }
  }

  // API: distros — list, create, and delete named manifest templates.
  if (top === "api" && segments[2] === "distros") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    if (req.method === "GET" && !segments[3]) {
      return sendJson(res, 200, { ok: true, distros: listDistros(principal.tenant_id) });
    }
    if (req.method === "POST" && !segments[3]) {
      const { name, description, slug: fromSlug } = await readBody(req);
      if (!name) return sendJson(res, 400, { ok: false, error: "name required" });
      const sourceSb = fromSlug ? getSandboxBySlug(fromSlug) : ensureSeed(cellBackend()).sandbox;
      if (!sourceSb || sourceSb.tenant_id !== principal.tenant_id) return sendJson(res, 404, { ok: false, error: "sandbox not found" });
      const manifest = loadManifest(sourceSb);
      try {
        const distro = createDistro(principal.tenant_id, { name, description, manifest });
        return sendJson(res, 200, { ok: true, id: distro.id, name: distro.name });
      } catch (e) {
        return sendJson(res, 409, { ok: false, error: e.message });
      }
    }
    if (req.method === "DELETE" && segments[3]) {
      const result = deleteDistro(principal.tenant_id, segments[3]);
      return sendJson(res, 200, { ok: true, ...result });
    }
  }

  // API: snapshot — create a distro from an existing sandbox's current manifest.
  if (top === "api" && segments[2] === "sandboxes" && segments[3] && segments[4] === "snapshot" && req.method === "POST") {
    const principal = authenticate(req);
    if (!principal) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    const snapshotSb = getSandboxBySlug(segments[3]);
    if (!snapshotSb || snapshotSb.tenant_id !== principal.tenant_id)
      return sendJson(res, 404, { ok: false, error: "sandbox not found" });
    const { name, description } = await readBody(req);
    if (!name) return sendJson(res, 400, { ok: false, error: "name required" });
    const manifest = loadManifest(snapshotSb);
    try {
      const distro = createDistro(principal.tenant_id, { name, description, manifest });
      return sendJson(res, 200, { ok: true, id: distro.id, name: distro.name });
    } catch (e) {
      return sendJson(res, 409, { ok: false, error: e.message });
    }
  }

  // Root: send to the primary slug if logged in, else the login page.
  if (top === "") {
    const principal = authenticate(req);
    if (principal) {
      const sandbox = getPrimarySandboxForTenant(principal.tenant_id);
      if (!sandbox) return sendJson(res, 500, { ok: false, error: "no sandbox for account" });
      res.writeHead(302, { Location: `/${sandbox.slug}` });
      return res.end();
    }
    return sendFile(res, path.join(PUBLIC, "login.html"));
  }

  // Everything else: a slug.
  if (RESERVED.has(top)) return sendJson(res, 404, { ok: false, error: "not found" });
  const slug = top;
  const action = segments[2] ?? "";

  const sandbox = getSandboxBySlug(slug);
  if (!sandbox) return sendJson(res, 404, { ok: false, error: `no sandbox: ${slug}` });

  // GET /:slug/os/{apps,widgets}/:id/k/:key/<path> — a sandboxed frame reading
  // its own bundle. This one route is authenticated by the key in the path
  // rather than by a cookie, because an opaque-origin frame cannot send one
  // (see mintAssetKey). The key is unguessable, expires, is bound to this
  // Sandbox and this app, and grants nothing but reading that app's source.
  if (action === "os" && (segments[3] === "apps" || segments[3] === "widgets") && segments[4] && segments[5] === "k" && segments[6] && req.method === "GET") {
    const isWidget = segments[3] === "widgets";
    const keyed = resolveAssetKey(segments[6], sandbox.id, segments[4]);
    if (!keyed) return sendJson(res, 403, { ok: false, error: "expired or unknown asset key" });
    return serveBundleFile(req, res, {
      sandbox, slug, isWidget, id: segments[4], rest: segments.slice(7).filter(Boolean).join("/"),
      prefix: `/${slug}/os/${segments[3]}/${encodeURIComponent(segments[4])}/k/${segments[6]}`,
    });
  }

  // AuthN + AuthZ: must be logged in AND hold at least one grant on this Sandbox.
  const principal = authenticate(req);
  if (!principal) {
    if (action) return sendJson(res, 401, { ok: false, error: "not authenticated" });
    res.writeHead(302, { Location: "/" });
    return res.end();
  }
  const held = grantsFor(principal.id, sandbox.id);
  if (held.length === 0) return sendJson(res, 403, { ok: false, error: "not authorized for this sandbox" });

  if (action === "trial" && req.method === "POST") {
    const trial = desktopTrial(sandbox.id);
    if (!trial || trial.owner_id !== principal.id) return sendJson(res, 404, { ok: false, error: "Trial unavailable" });
    if (discardingTrials.has(sandbox.id)) return sendJson(res, 409, { ok: false, error: "Trial is closing" });
    if (segments[3] === "keep") keepDesktopTrial(sandbox.id);
    else if (segments[3] === "discard") {
      if (sandboxCountForTenant(sandbox.tenant_id) <= 1) return sendJson(res, 409, { ok: false, error: "This is your last sandbox. Keep this desktop to continue." });
      await discardTrial(sandbox);
    } else return sendJson(res, 404, { ok: false, error: "Unknown trial action" });
    return sendJson(res, 200, { ok: true, origin: trial.origin_slug });
  }

  // GET /:slug — wake the Cell (through the Scheduler) and serve the desktop.
  if (!action && req.method === "GET") {
    scheduler.wake(sandbox, getQuota(principal.tenant_id)).catch(() => {});
    return sendFile(res, path.join(PUBLIC, "sandbox.html"));
  }

  // POST /:slug/tokens — mint an attenuated machine token (for sbx / agents / CI).
  if (action === "tokens" && req.method === "POST") {
    const { patterns, label } = await readBody(req);
    try {
      const minted = mintMachineToken(principal.id, sandbox.id, patterns, { label: label ?? "device" });
      return sendJson(res, 200, { ok: true, token: minted.token, patterns: minted.patterns });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // POST /:slug/wake — explicitly wake (boot) the Cell.
  if (action === "wake" && req.method === "POST") {
    const result = await scheduler.wake(sandbox, getQuota(principal.tenant_id));
    return sendJson(res, 200, { ok: true, ...result });
  }

  // POST /:slug/hibernate — explicitly hibernate (stop) the Cell.
  if (action === "hibernate" && req.method === "POST") {
    if (!scheduler.isRunning(sandbox.id))
      return sendJson(res, 200, { ok: true, state: "stopped", evicted: null });
    const result = await scheduler.hibernate(sandbox);
    return sendJson(res, 200, { ok: true, ...result });
  }

  // ── Raw file transfer ──────────────────────────────────────────────────────
  // The MCP surface moves file *content* as JSON (fs.read / fs.readBytes), which is
  // right for agents and wrong for a browser: a 40 MB video should not become a
  // base64 string in a JSON envelope. These two endpoints stream bytes instead, and
  // are authorized against exactly the same capabilities as their MCP twins.

  // GET /:slug/file?path=…[&download=1] — stream a file out of the Cell.
  if (action === "file" && req.method === "GET") {
    if (!authorize(held, "fs", "read")) return sendJson(res, 403, { ok: false, error: "denied: fs.read" });
    const target = url.searchParams.get("path");
    if (!target) return sendJson(res, 400, { ok: false, error: "path required" });
    const cell = getCell(sandbox);
    await cell.ensureRunning();
    let file;
    try {
      file = await canonicalContained(cell.root, target);
    } catch (e) {
      // A path that does not exist is a 404; one that tries to leave the volume
      // is a 400. Collapsing the two would make a typo look like an attack.
      const missing = e.code === "ENOENT" || /ENOENT/.test(e.message);
      return sendJson(res, missing ? 404 : 400, { ok: false, error: missing ? "not found" : e.message });
    }
    let st;
    try { st = fs.statSync(file); } catch { return sendJson(res, 404, { ok: false, error: "not found" }); }
    if (st.isDirectory()) return sendJson(res, 400, { ok: false, error: "path is a directory" });
    scheduler.touch(sandbox.id);
    const name = path.basename(target);
    res.writeHead(200, {
      "Content-Type": mimeFor(name),
      "Content-Length": String(st.size),
      "Cache-Control": "no-store",
      ...(url.searchParams.get("download")
        ? { "Content-Disposition": `attachment; filename="${name.replace(/"/g, "")}"` }
        : {}),
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  // PUT /:slug/file?path=… — stream an upload into the Cell (raw request body).
  if (action === "file" && req.method === "PUT") {
    if (!authorize(held, "fs", "write")) return sendJson(res, 403, { ok: false, error: "denied: fs.write" });
    const target = url.searchParams.get("path");
    if (!target) return sendJson(res, 400, { ok: false, error: "path required" });
    const cell = getCell(sandbox);
    await cell.ensureRunning();
    let dest;
    try {
      const lexical = safeResolve(cell.root, target);
      fs.mkdirSync(path.dirname(lexical), { recursive: true });
      dest = (await canonicalLeafContained(cell.root, target)).target;
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
    scheduler.touch(sandbox.id);
    // Publish an upload only after every byte reached disk. A dropped connection
    // or a failed retry must leave the previous version of a file readable.
    let temp, bytes;
    try {
      let mode = 0o644;
      try {
        dest = await canonicalContained(cell.root, target);
        const previous = await fs.promises.stat(dest);
        if (!previous.isFile()) throw new Error("Upload destination must be a file");
        mode = previous.mode & 0o777;
      } catch (e) { if (e.code !== "ENOENT") throw e; }
      temp = path.join(path.dirname(dest), ".upload-" + crypto.randomUUID());
      const out = fs.createWriteStream(temp, { flags: "wx", mode });
      await pipeline(req, out);
      bytes = out.bytesWritten;
      await fs.promises.rename(temp, dest);
    } catch (err) {
      if (temp) await fs.promises.rm(temp, { force: true }).catch(() => {});
      if (res.destroyed) return;
      return sendJson(res, 400, { ok: false, error: err.message });
    }
    // Mirror the audit trail of an equivalent fs.write so a streamed upload is not
    // invisible next to the MCP path.
    appendAudit({
      sandboxId: sandbox.id, principalId: principal.id, onBehalfOf: null,
      server: "fs", tool: "write", args: { path: target, streamed: true },
      resultKind: "ok", capability: authorize(held, "fs", "write"),
    });
    return sendJson(res, 200, { ok: true, path: target, bytes });
  }

  // ── Port preview ───────────────────────────────────────────────────────────
  // ANY /:slug/p/:port/... — reverse-proxy the request into a service listening
  // inside the Cell. This is what turns "I started a dev server" into "I can see
  // my dev server": the app you launched with proc.start is reachable from the
  // same authenticated browser tab, with no tunnels and no published host ports.
  if (action === "p" && segments[3]) {
    const port = Number(segments[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return sendJson(res, 400, { ok: false, error: "invalid port" });
    if (!authorize(held, "ports", "access"))
      return sendJson(res, 403, { ok: false, error: "denied: ports.access" });
    if (!exposedPorts(sandbox)[String(port)])
      return sendJson(res, 404, { ok: false, error: `port ${port} is not exposed — expose it from the Ports panel first` });

    scheduler.touch(sandbox.id);
    await scheduler.wake(sandbox, getQuota(principal.tenant_id)).catch(() => {});

    // The route prefix differs between path routing (/alice/p/3000/…) and
    // subdomain routing (alice.example.com/p/3000/…); strip whichever applies so
    // the upstream path keeps its original percent-encoding intact.
    const prefix = subSlug ? `/p/${segments[3]}` : `/${slug}/p/${segments[3]}`;
    const rest = url.pathname.slice(prefix.length);
    // Without a trailing slash the browser resolves relative links against the
    // parent path, which would drop the /p/<port> prefix. Redirect once.
    if (rest === "") {
      res.writeHead(302, { Location: `${prefix}/${url.search}` });
      return res.end();
    }

    let ep;
    try {
      ep = await getCell(sandbox).endpoint(port);
    } catch (e) {
      return sendJson(res, 503, { ok: false, error: e.message });
    }
    return proxyToCell(req, res, ep, rest + url.search, prefix);
  }
  // ── Braiwser ─────────────────────────────────────────────────────────────
  //   GET    /:slug/braiwser/status            runtime + one-time install state
  //   POST   /:slug/braiwser/install           (re)try the install after a failure
  //   POST   /:slug/braiwser/:win/open         {width,height,url}
  //   GET    /:slug/braiwser/:win/frame        image/jpeg; page state in X-Braiwser-State
  //   POST   /:slug/braiwser/:win/{navigate,input,resize,tab}
  //   DELETE /:slug/braiwser/:win
  if (action === "braiwser") {
    if (!authorize(held, "net", "browse")) return sendJson(res, 403, { ok: false, error: "denied: net.browse" });
    const sub = segments[3] ?? "";
    if (sub === "status" && req.method === "GET") return sendJson(res, 200, { ok: true, ...braiwserStatus() });
    if (sub === "install" && req.method === "POST") {
      if (!inspectRuntime().ready) installRuntime().catch(() => {});
      return sendJson(res, 202, { ok: true, ...braiwserStatus() });
    }
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(sub)) return sendJson(res, 404, { ok: false, error: "not found" });
    const key = BraiwserSessions.key(sandbox.id, sub);
    const op = segments[4] ?? "";
    try {
      if (op === "open" && req.method === "POST") {
        if (!inspectRuntime().ready) return sendJson(res, 503, { ok: false, code: "BRAIWSER_UNAVAILABLE", ...braiwserStatus() });
        const body = await readBody(req);
        braiwserOwners.set(sandbox.id, principal.id);
        braiwserSandboxes.set(sandbox.id, sandbox.slug);
        const rec = await braiwser.open({ sandboxId: sandbox.id, windowId: sub, width: body.width, height: body.height, url: body.url });
        if (body.width && body.height) await rec.resize(body.width, body.height).catch(() => {});
        return sendJson(res, 200, { ok: true, ...(await rec.describe()) });
      }
      if (op === "" && req.method === "DELETE") return sendJson(res, 200, { ok: true, closed: await braiwser.close(key) });
      const rec = braiwser.get(key);
      if (!rec) return sendJson(res, 404, { ok: false, code: "NO_SESSION", error: "this window has no browser open" });
      braiwserOwners.set(sandbox.id, principal.id);
      if (op === "frame" && req.method === "GET") {
        const f = await rec.frame({ quality: url.searchParams.get("q") });
        const { bytes, ...state } = f;
        const etag = `"${crypto.createHash("sha1").update(bytes).digest("base64url").slice(0, 22)}"`;
        const headers = {
          "Content-Type": "image/jpeg", "Cache-Control": "no-store", ETag: etag,
          "X-Braiwser-State": encodeURIComponent(JSON.stringify(state)),
        };
        if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); return res.end(); }
        res.writeHead(200, { ...headers, "Content-Length": bytes.length });
        return res.end(bytes);
      }
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
      const body = await readBody(req);
      if (op === "navigate") return sendJson(res, 200, { ok: true, ...(await rec.navigate(body.url)) });
      if (op === "input") return sendJson(res, 200, { ok: true, ...(await rec.input(body)) });
      if (op === "resize") { await rec.resize(body.width, body.height); return sendJson(res, 200, { ok: true }); }
      if (op === "tab") return sendJson(res, 200, { ok: true, ...(await rec.tab(body.op, body.id)) });
      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      if (e instanceof BraiwserError) return sendJson(res, e.status, { ok: false, code: e.code, error: e.message });
      // The browser itself failing (Chromium would not start, a page crashed) is the
      // host's problem, not the request's: logged here, said plainly there.
      console.error(`braiwser ${op || "request"}: ${e?.stack ?? e}`);
      const code = e?.code === "BRAIWSER_UNAVAILABLE" ? "BRAIWSER_UNAVAILABLE" : op === "open" ? "BRAIWSER_LAUNCH_FAILED" : "BRAIWSER_ERROR";
      const error = op === "open" && code !== "BRAIWSER_UNAVAILABLE"
        ? `Braiwser could not start a browser on this host: ${String(e?.message ?? e).split("\n")[0]}`
        : e?.message ?? "browser error";
      return sendJson(res, 503, { ok: false, code, error });
    }
  }

  const kernel = await getKernel(sandbox);

  // POST /:slug/exec — run one Command Central line.
  if (action === "exec" && req.method === "POST") {
    scheduler.touch(sandbox.id);
    const { line } = await readBody(req);
    const result = await runCommand({ kernel, principalId: principal.id, heldPatterns: held, line: line ?? "" });
    return sendJson(res, 200, { ok: true, ...result });
  }

  // POST /:slug/exec-stream — streaming SSE version of exec.
  // Shell commands stream stdout/stderr in real-time; all other verbs (MCP, NL,
  // shortcuts) emit result lines as 'line' events and then a 'done' event.
  if (action === "exec-stream" && req.method === "POST") {
    scheduler.touch(sandbox.id);
    const { line } = await readBody(req);
    if (!line) return sendJson(res, 400, { ok: false, error: "line required" });

    // Detect raw shell commands: anything that isn't a known verb or special prefix.
    const VERBS = new Set([
      "ls", "cat", "stat", "write", "ps", "whoami", "servers", "enable", "disable",
      "fetch", "secrets", "secret", "pkg", "agent", "agents", "llm", "help", "clear",
      "mkdir", "rm", "mv", "cp", "tree", "grep",
      "run", "jobs", "logs", "stop", "ports", "port",
    ]);
    const firstToken = line.trim().split(/\s+/)[0];
    const isShell = !VERBS.has(firstToken) && !firstToken.startsWith(":");

    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive",
    });

    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    if (isShell && !line.trim().startsWith("?")) {
      // Raw shell command: check proc.exec cap and stream.
      if (!authorize(held, "proc", "exec")) {
        send({ type: "error", text: "denied: proc.exec" });
        send({ type: "done", code: 1 });
        res.end();
        return;
      }
      const proc = kernel.cell.execStream(line.trim(), (ev) => {
        if (ev.type === "stdout") send({ type: "stdout", chunk: ev.chunk });
        else if (ev.type === "stderr") send({ type: "stderr", chunk: ev.chunk });
        else if (ev.type === "done") { send({ type: "done", code: ev.code }); res.end(); }
      });
      req.on("close", () => proc?.kill?.());
      return;
    }

    // Verb, :call, NL, etc.: run synchronously, then emit as line events.
    const result = await runCommand({ kernel, principalId: principal.id, heldPatterns: held, line });
    if (result.clear) {
      send({ type: "clear" });
    } else if (result.proposed) {
      send({ type: "proposed", hint: result.lines?.[0] ?? "", proposed: result.proposed });
    } else {
      for (const text of result.lines ?? []) send({ type: "line", text });
    }
    send({ type: "done", code: 0 });
    res.end();
    return;
  }

  // ── Access ─────────────────────────────────────────────────────────────────
  // Who can reach this machine, and to do what. The capability model has always
  // been able to answer that; these routes make it something you can look at.

  // GET /:slug/access — every principal holding a grant here.
  if (action === "access" && req.method === "GET" && !segments[3]) {
    return sendJson(res, 200, { ok: true, access: listSandboxAccess(sandbox.id), you: principal.id });
  }

  // POST /:slug/access — share with another account, attenuated against your grants.
  if (action === "access" && req.method === "POST" && !segments[3]) {
    const { username, patterns } = await readBody(req);
    if (!username) return sendJson(res, 400, { ok: false, error: "username required" });
    try {
      const shared = shareSandbox(principal.id, sandbox.id, String(username).trim(), patterns);
      return sendJson(res, 200, { ok: true, ...shared });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // DELETE /:slug/access/:principalId — revoke, taking any machine token with it.
  if (action === "access" && segments[3] && req.method === "DELETE") {
    if (segments[3] === principal.id) {
      return sendJson(res, 400, { ok: false, error: "you cannot revoke your own access" });
    }
    const result = revokeSandboxAccess(sandbox.id, segments[3]);
    if (!result.removed) return sendJson(res, 404, { ok: false, error: "no grants to revoke" });
    return sendJson(res, 200, { ok: true, ...result });
  }

  // GET /:slug/tokens — the machine tokens minted against this Sandbox.
  if (action === "tokens" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, tokens: listMachineTokens(sandbox.id) });
  }

  // DELETE /:slug/tokens/:principalId — revoke one.
  if (action === "tokens" && segments[3] && req.method === "DELETE") {
    const result = revokeSandboxAccess(sandbox.id, segments[3]);
    if (!result.removed && !result.tokensRevoked) return sendJson(res, 404, { ok: false, error: "no such token" });
    return sendJson(res, 200, { ok: true, ...result });
  }

  // GET /:slug/audit/export?format=json|csv — take the log with you.
  if (action === "audit" && segments[3] === "export" && req.method === "GET") {
    const p = url.searchParams;
    const events = queryAudit(sandbox.id, {
      server: p.get("server") || undefined,
      tool: p.get("tool") || undefined,
      resultKind: p.get("kind") || undefined,
      after: p.has("after") ? Number(p.get("after")) : undefined,
      limit: 500,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    if (p.get("format") === "csv") {
      const cols = ["id", "ts", "server", "tool", "result_kind", "capability", "error"];
      const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = [cols.join(","), ...events.map((e) => cols.map((c) => cell(e[c])).join(","))].join("\n");
      res.writeHead(200, {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename="audit-${sandbox.slug}-${stamp}.csv"`,
      });
      return res.end(csv);
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="audit-${sandbox.slug}-${stamp}.json"`,
    });
    return res.end(JSON.stringify({ sandbox: sandbox.slug, exportedAt: Date.now(), events }, null, 2));
  }

  // ── Assistant ──────────────────────────────────────────────────────────────
  // A conversation that drives this machine. It runs as the *calling principal*
  // with the caller's own capability patterns — not as a delegated agent — so it
  // can never exceed you, and its tool calls land in the audit log beside yours.

  // GET /:slug/chats — the caller's conversations in this Sandbox.
  if (action === "chats" && req.method === "GET" && !segments[3]) {
    return sendJson(res, 200, { ok: true, chats: listConversations(sandbox.id, principal.id) });
  }

  // POST /:slug/chats — start one.
  if (action === "chats" && req.method === "POST" && !segments[3]) {
    const { title } = await readBody(req);
    return sendJson(res, 200, { ok: true, chat: createConversation(sandbox.id, principal.id, title ?? null) });
  }

  if (action === "chats" && segments[3]) {
    const chat = getConversation(segments[3]);
    if (!chat || chat.sandbox_id !== sandbox.id || chat.principal_id !== principal.id) {
      return sendJson(res, 404, { ok: false, error: "no such conversation" });
    }

    // GET /:slug/chats/:id — the transcript, flattened for rendering.
    if (req.method === "GET" && !segments[4]) {
      const messages = conversationMessages(chat.id);
      return sendJson(res, 200, { ok: true, chat, transcript: renderTranscript(messages) });
    }

    // PATCH /:slug/chats/:id — rename.
    if (req.method === "PATCH" && !segments[4]) {
      const { title } = await readBody(req);
      return sendJson(res, 200, { ok: true, chat: renameConversation(chat.id, title ?? null) });
    }

    // DELETE /:slug/chats/:id
    if (req.method === "DELETE" && !segments[4]) {
      return sendJson(res, 200, { ok: true, ...deleteConversation(chat.id) });
    }

    // POST /:slug/chats/:id/send — run one turn, streaming events over SSE.
    if (req.method === "POST" && segments[4] === "send") {
      const { input, model, propose } = await readBody(req);
      if (!input || !String(input).trim()) return sendJson(res, 400, { ok: false, error: "input required" });
      scheduler.touch(sandbox.id);

      res.writeHead(200, {
        "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const send = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client gone */ } };

      // Closing the tab must stop the turn, not leave a tool loop running.
      const controller = new AbortController();
      req.on("close", () => controller.abort());

      const history = conversationMessages(chat.id);
      // Name the conversation after its first message, so the list is readable.
      if (!chat.title) {
        renameConversation(chat.id, String(input).trim().slice(0, 60));
      }

      try {
        const { messages, stopped, usage } = await runTurn({
          kernel, sandbox, principalId: principal.id, heldPatterns: held,
          history, input: String(input), model, emit: send, signal: controller.signal,
          propose: !!propose,
        });
        if (messages.length) appendConversationMessages(chat.id, messages);
        // What the turn cost, in tokens, against this tenant (goal.md T3.5).
        if (usage?.tokens) {
          try {
            recordModelUsage({
              tenantId: principal.tenant_id, sandboxId: sandbox.id, principalId: principal.id,
              provider: usage.provider, model: usage.model, tokens: usage.tokens,
            });
          } catch { /* accounting must never fail the conversation */ }
        }
        send({ type: "end", stopped });
      } catch (e) {
        send({ type: "error", error: e?.message ?? "assistant failed" });
        send({ type: "end", stopped: "error" });
      }
      res.end();
      return;
    }
  }

  // POST /:slug/mcp — one raw MCP call (authorized + audited). The programmatic
  // surface the Tide daemon and external agents drive.
  if (action === "mcp" && req.method === "POST") {
    scheduler.touch(sandbox.id);
    const { server: mcpSrv, tool: mcpTool, args } = await readBody(req);
    // Validate at the door: what a caller sends is data, and data that does not
    // fit the shape gets a sentence naming the field — never a database error.
    if (typeof mcpSrv !== "string" || !mcpSrv)
      return sendJson(res, 400, { ok: false, code: "bad_request", error: "missing field: server" });
    if (typeof mcpTool !== "string" || !mcpTool)
      return sendJson(res, 400, { ok: false, code: "bad_request", error: "missing field: tool" });
    if (args != null && (typeof args !== "object" || Array.isArray(args)))
      return sendJson(res, 400, { ok: false, code: "bad_request", error: "field args must be an object" });
    // Agent spawn quota: check before delegating to the kernel.
    if (mcpSrv === "agents" && mcpTool === "spawn") {
      const agentQuota = getQuota(principal.tenant_id);
      // The tenant's count includes this Sandbox's, so it is the only one to ask.
      if (runningAgentCountForTenant(principal.tenant_id) >= agentQuota.max_agents)
        return sendJson(res, 429, { ok: false, error: `agent quota exceeded (max ${agentQuota.max_agents})` });
    }
    const result = await kernel.call({ principalId: principal.id, heldPatterns: held, server: mcpSrv, tool: mcpTool, args: args ?? {} });
    return sendJson(res, 200, result);
  }

  // GET /:slug/events — SSE stream of live audit events.
  if (action === "events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ slug, state: sandbox.state })}\n\n`);
    const onAudit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    kernel.events.on("audit", onAudit);
    const keepalive = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => { kernel.events.off("audit", onAudit); clearInterval(keepalive); });
    return;
  }

  // GET /:slug/audit — query the audit log with optional filters.
  // Query params: ?server=fs  ?tool=write  ?kind=ok|error|denied
  //               ?principal=prn_xxx  ?after=<epoch-ms>  ?limit=N (max 500)
  //               ?cursor=<last-event-id>  (forward pagination; returns nextCursor)
  if (action === "audit" && req.method === "GET") {
    const p = url.searchParams;
    const limit = Math.min(p.has("limit") ? Number(p.get("limit")) : 50, 500);
    const events = queryAudit(sandbox.id, {
      server:      p.get("server")    || undefined,
      tool:        p.get("tool")      || undefined,
      principalId: p.get("principal") || undefined,
      resultKind:  p.get("kind")      || undefined,
      after:       p.has("after")  ? Number(p.get("after"))  : undefined,
      cursor:      p.has("cursor") ? Number(p.get("cursor")) : undefined,
      limit,
    });
    const nextCursor = events.length > 0 && events.length === limit
      ? events[events.length - 1].id
      : null;
    return sendJson(res, 200, { ok: true, events, nextCursor });
  }

  // POST /:slug/stream — SSE streaming exec.
  if (action === "stream" && req.method === "POST") {
    scheduler.touch(sandbox.id);
    const { cmd } = await readBody(req);
    if (!cmd) return sendJson(res, 400, { ok: false, error: "cmd required" });
    if (!authorize(held, "proc", "exec")) return sendJson(res, 403, { ok: false, error: "denied: proc.exec" });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const proc = kernel.cell.execStream(cmd, (ev) => {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (ev.type === "done") res.end();
    });
    req.on("close", () => proc?.kill?.());
    return;
  }

  // GET /:slug/agents/:id/events — SSE stream of one agent's audit events.
  if (action === "agents" && segments[3] && segments[4] === "events" && req.method === "GET") {
    const agent = getAgent(segments[3]);
    if (!agent || agent.sandbox_id !== sandbox.id) return sendJson(res, 404, { ok: false, error: "no such agent" });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: hello\ndata: ${JSON.stringify({ agentId: agent.id, state: agent.state })}\n\n`);
    const onAudit = (ev) => {
      if (ev.principal_id === agent.principal_id || ev.on_behalf_of === agent.spawned_by) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
    };
    kernel.events.on("audit", onAudit);
    req.on("close", () => kernel.events.off("audit", onAudit));
    return;
  }

  // GET /:slug/agents — list agents.
  if (action === "agents" && req.method === "GET" && !segments[3]) {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "agents", tool: "list", args: {} });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, agents: r.result.agents } : { ok: false, error: r.error });
  }

  // GET /:slug/agents/:id — agent detail.
  if (action === "agents" && req.method === "GET" && segments[3]) {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "agents", tool: "get", args: { id: segments[3] } });
    return sendJson(res, r.ok ? 200 : 404, r.ok ? { ok: true, agent: r.result } : { ok: false, error: r.error });
  }

  // DELETE /:slug/agents/:id — kill an agent.
  if (action === "agents" && req.method === "DELETE" && segments[3]) {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "agents", tool: "kill", args: { id: segments[3] } });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, ...r.result } : { ok: false, error: r.error });
  }

  // GET /:slug/secrets — list secret names + refs (never values).
  if (action === "secrets" && req.method === "GET" && !segments[3]) {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "secrets", tool: "list", args: {} });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, secrets: r.result.secrets } : { ok: false, error: r.error });
  }

  // POST /:slug/secrets — store a secret; value is never returned.
  if (action === "secrets" && req.method === "POST" && !segments[3]) {
    const { name, value } = await readBody(req);
    if (!name || value == null) return sendJson(res, 400, { ok: false, error: "name and value required" });
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "secrets", tool: "put", args: { name, value } });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, ref: r.result.ref } : { ok: false, error: r.error });
  }

  // DELETE /:slug/secrets/:name — remove a secret.
  if (action === "secrets" && segments[3] && req.method === "DELETE") {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "secrets", tool: "remove", args: { name: segments[3] } });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, ...r.result } : { ok: false, error: r.error });
  }

  // POST /:slug/secrets/:name/use — run a command with a named secret injected as env.
  // The secret value never appears in the response; only stdout/stderr/code are returned.
  if (action === "secrets" && segments[3] && segments[4] === "use" && req.method === "POST") {
    const { cmd, timeoutMs } = await readBody(req);
    if (!cmd) return sendJson(res, 400, { ok: false, error: "cmd required" });
    const r = await kernel.call({
      principalId: principal.id, heldPatterns: held,
      server: "secrets", tool: "useInEnv",
      args: { refs: [`secret://${segments[3]}`], cmd, ...(timeoutMs != null ? { timeoutMs } : {}) },
    });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, ...r.result } : { ok: false, error: r.error });
  }

  // ── The OS experience ─────────────────────────────────────────────────────
  // Everything that CHANGES the desktop goes through /:slug/mcp → desktop.* so it
  // is authorized and audited like every other call. These routes are the parts a
  // browser cannot get that way: the shell itself, a live change feed, compiled
  // CSS, and the files of apps the user (or their agent) wrote.

  // GET /:slug/os — the full-screen OS. GET /:slug/studio — the builder.
  if (action === "os" && !segments[3] && req.method === "GET") {
    scheduler.wake(sandbox, getQuota(principal.tenant_id)).catch(() => {});
    return sendFile(res, path.join(PUBLIC, "os.html"), req);
  }
  if (action === "studio" && !segments[3] && req.method === "GET") {
    scheduler.wake(sandbox, getQuota(principal.tenant_id)).catch(() => {});
    return sendFile(res, path.join(PUBLIC, "studio.html"), req);
  }

  // GET /:slug/os/doc — the document plus catalogs, in one round trip.
  if (action === "os" && segments[3] === "doc" && req.method === "GET") {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "desktop", tool: "get", args: {} });
    const trial = desktopTrial(sandbox.id);
    if (trial?.owner_id === principal.id) extendDesktopTrial(sandbox.id);
    return sendJson(res, r.ok ? 200 : 403, r.ok ? { ok: true, ...r.result, viewerId: principal.id, ...(trial?.owner_id === principal.id ? { trial: { origin: trial.origin_slug } } : {}) } : { ok: false, error: r.error });
  }

  // GET /:slug/os/manual        — the table of contents plus every heading
  // GET /:slug/os/manual/:page   — one page, as the markdown that ships
  //
  // The Help app reads the repository's own documentation rather than carrying a
  // copy of it, so the manual cannot drift from the build (goal.md T5.2). The
  // page id is looked up in a fixed table; nothing here joins a path from what
  // the caller sent.
  if (action === "os" && segments[3] === "manual" && req.method === "GET") {
    if (!authorize(held, "desktop", "get")) return sendJson(res, 403, { ok: false, error: "denied: desktop.get" });
    if (!segments[4]) return sendJson(res, 200, { ok: true, pages: manualIndex(), headings: manualHeadings() });
    const page = manualPage(segments[4]);
    if (!page) return sendJson(res, 404, { ok: false, error: `no such manual page: ${segments[4]}` });
    return sendJson(res, 200, { ok: true, page: { id: page.id, title: page.title, file: page.file, text: page.text, missing: !!page.missing } });
  }

  // GET /:slug/os/events — live desktop changes (SSE). Every desktop.* write lands
  // here, whoever made it: a second tab, the Studio, or an agent three steps into a
  // plan. This is what makes "the agent restyled it" appear rather than need a reload.
  if (action === "os" && segments[3] === "events" && req.method === "GET") {
    if (!authorize(held, "desktop", "get")) return sendJson(res, 403, { ok: false, error: "denied: desktop.get" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive",
    });
    const current = loadOs(sandbox);
    res.write(`event: hello\ndata: ${JSON.stringify({ slug, rev: current.rev })}\n\n`);
    const bus = osEvents(sandbox.id);
    const onChange = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    bus.on("change", onChange);
    // The keepalive carries the revision (goal.md T0.6). A comment would keep the
    // connection open just as well, but a *silent* divergence — the stream is up,
    // an event was lost somewhere between here and the tab — would then last
    // until the next write. With a rev on every tick it lasts one ping, and the
    // client pulls without anybody noticing. It is twenty-odd bytes every 25
    // seconds against a desktop that would otherwise be quietly wrong.
    const trialSession = desktopTrial(sandbox.id)?.owner_id === principal.id;
    let lastRenewed = Date.now();
    const keepalive = setInterval(() => {
      if (trialSession && Date.now() - lastRenewed > 3600000) {
        extendDesktopTrial(sandbox.id);
        lastRenewed = Date.now();
      }
      try { res.write(`event: tick\ndata: ${JSON.stringify({ rev: loadOs(sandbox).rev })}\n\n`); }
      catch { /* the socket went; 'close' will clean up */ }
    }, 25_000);
    req.on("close", () => { bus.off("change", onChange); clearInterval(keepalive); });
    return;
  }

  // GET /:slug/os/theme.css — the active theme and motion, compiled.
  // Served as a stylesheet rather than inlined by the client so the OS, the Studio
  // preview and every custom app frame can all link the same one and stay in step.
  if (action === "os" && segments[3] === "theme.css" && req.method === "GET") {
    if (!authorize(held, "desktop", "get")) return sendJson(res, 403, { ok: false, error: "denied: desktop.get" });
    const d = loadOs(sandbox);
    const css = themeCss(resolveTheme(d)) + animationCss(resolveAnimation(d));
    // The client asks for this by *appearance*, not by revision, so moving a
    // window costs nothing here (goal.md T0.5). The ETag makes even a changed
    // appearance a 304 when the browser already has that exact stylesheet, and
    // immutable caching makes a repeat of the same key free.
    // `no-cache` here means "revalidate", not "do not store": the shell links this
    // by appearance key so a window move asks for nothing at all, and a frame that
    // links it without one still gets a 304 rather than a stale desktop.
    const etag = `"${themeKey(d)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "no-cache",
      ETag: etag,
      "Content-Length": Buffer.byteLength(css),
    });
    return res.end(css);
  }

  // POST /:slug/os/apps/:id/session — open a capability session for an app frame.
  //
  // A custom app is code we did not write, running in an opaque-origin iframe. It
  // never receives a credential: the OS shell brokers its MCP calls with the token
  // minted here, which holds the INTERSECTION of what the app declared and what the
  // person opening it actually has. Ask for more than your opener holds and the
  // extra simply does not arrive (`withheld`); ask for nothing and no token exists
  // to steal.
  if (action === "os" && segments[3] === "apps" && segments[4] && segments[5] === "session" && req.method === "POST") {
    const d = loadOs(sandbox);
    const desc = appDescriptor(d, segments[4]) ?? widgetDescriptor(d, segments[4]);
    if (!desc) return sendJson(res, 404, { ok: false, error: `no such app: ${segments[4]}` });
    const granted = effectivePermissions(desc.permissions ?? [], held);
    const withheld = withheldPermissions(desc.permissions ?? [], held);
    // The key that lets the frame read its own files (see mintAssetKey).
    const assetKey = mintAssetKey(sandbox.id, segments[4], desc.kind === "widget" ? "widget" : "app");
    // A suspended app is one someone decided to stop trusting for now: it keeps
    // its window and its source, and gets no capabilities at all (goal.md T3.1).
    if (desc.suspended) {
      return sendJson(res, 200, { ok: true, token: null, patterns: [], withheld: desc.permissions ?? [], suspended: true, assetKey });
    }
    // No capabilities is not no app: it still needs its own files.
    if (!granted.length) return sendJson(res, 200, { ok: true, token: null, patterns: [], withheld, assetKey });
    try {
      const minted = mintMachineToken(principal.id, sandbox.id, granted, {
        label: `app-${segments[4]}`, ttlMs: 6 * 60 * 60 * 1000,
      });
      return sendJson(res, 200, { ok: true, token: minted.token, patterns: minted.patterns, withheld, principalId: minted.principalId, assetKey });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // GET /:slug/os/apps/:id/<path> · GET /:slug/os/widgets/:kind/<path>
  // The source of a custom app or widget, for a caller with a session — the
  // Studio reading a file, or someone with the URL. The frames themselves use
  // the keyed route above, because they have no cookie to send.
  if (action === "os" && (segments[3] === "apps" || segments[3] === "widgets") && segments[4] && req.method === "GET") {
    const isWidget = segments[3] === "widgets";
    if (!authorize(held, "desktop", "get")) return sendJson(res, 403, { ok: false, error: "denied: desktop.get" });
    return serveBundleFile(req, res, {
      sandbox, slug, isWidget, id: segments[4],
      rest: segments.slice(5).filter(Boolean).join("/"),
      held,
    });
  }

  // GET /:slug/apps — list installed apps.
  if (action === "apps" && req.method === "GET") {
    const r = await kernel.call({ principalId: principal.id, heldPatterns: held, server: "apps", tool: "list", args: {} });
    return sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, apps: r.result.apps } : { ok: false, error: r.error });
  }

  // POST /:slug/propose — NL translate, return proposed command without executing.
  if (action === "propose" && req.method === "POST") {
    const { line } = await readBody(req);
    if (!line) return sendJson(res, 400, { ok: false, error: "line required" });
    const nlLine = line.startsWith("?") ? line : `? ${line}`;
    const result = await runCommand({ kernel, principalId: principal.id, heldPatterns: held, line: nlLine });
    if (!result.proposed) return sendJson(res, 503, { ok: false, error: "NL unavailable — enable llm server and set a provider API key in Profile" });
    return sendJson(res, 200, { ok: true, proposed: result.proposed });
  }

  return sendJson(res, 404, { ok: false, error: "not found" });
}


// ── Cell port proxy ──────────────────────────────────────────────────────────

/** Headers that describe a single hop and must not be forwarded verbatim. */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

function forwardableHeaders(headers, hostHeader) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (k.toLowerCase() === "host") continue;
    out[k] = v;
  }
  out.host = hostHeader;
  // The service inside the Cell is behind a path prefix; tell frameworks that
  // understand these hints where they really live.
  out["x-forwarded-proto"] = "http";
  return out;
}

/**
 * Reverse-proxy one HTTP request into a Cell endpoint.
 *
 * HTML responses are buffered so a `<base href="…">` can be injected: the app is
 * served under /<slug>/p/<port>/, and without a base tag every root-relative asset
 * URL it emits would resolve outside the proxy prefix. Everything else streams.
 */
function proxyToCell(req, res, ep, upstreamPath, prefix) {
  return new Promise((resolve) => {
    const upstream = http.request({
      host: ep.host,
      port: ep.port,
      method: req.method,
      path: upstreamPath || "/",
      headers: forwardableHeaders(req.headers, `${ep.host}:${ep.port}`),
    }, (up) => {
      const type = String(up.headers["content-type"] ?? "");
      const isHtml = type.includes("text/html");
      const headers = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        headers[k] = v;
      }
      // Rewrite redirects that point at the Cell's own root back through the proxy.
      if (headers.location && String(headers.location).startsWith("/")) {
        headers.location = `${prefix}${headers.location}`;
      }

      if (!isHtml) {
        res.writeHead(up.statusCode ?? 502, headers);
        up.pipe(res);
        up.on("end", resolve);
        return;
      }

      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        let body = Buffer.concat(chunks).toString("utf8");
        if (!/<base\s/i.test(body)) {
          const baseTag = `<base href="${prefix}/">`;
          if (/<head[^>]*>/i.test(body)) body = body.replace(/<head[^>]*>/i, (m) => `${m}${baseTag}`);
          else body = `${baseTag}${body}`;
        }
        const buf = Buffer.from(body, "utf8");
        delete headers["content-length"];
        headers["content-length"] = String(buf.length);
        res.writeHead(up.statusCode ?? 502, headers);
        res.end(buf);
        resolve();
      });
    });

    upstream.on("error", (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `nothing is listening on port ${ep.port} (${err.code ?? err.message})` });
      } else {
        res.end();
      }
      resolve();
    });

    req.pipe(upstream);
    req.on("aborted", () => upstream.destroy());
  });
}

/** Proxy a WebSocket upgrade into a Cell endpoint (dev-server HMR, live reload). */
function proxyUpgradeToCell(req, socket, head, ep, upstreamPath) {
  const upstream = http.request({
    host: ep.host,
    port: ep.port,
    method: req.method,
    path: upstreamPath || "/",
    headers: { ...req.headers, host: `${ep.host}:${ep.port}` },
  });
  upstream.on("upgrade", (upRes, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}`];
    for (const [k, v] of Object.entries(upRes.headers)) {
      for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
    }
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (upHead?.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    upSocket.on("error", () => socket.destroy());
    socket.on("error", () => upSocket.destroy());
  });
  upstream.on("error", () => socket.destroy());
  if (head?.length) upstream.write(head);
  upstream.end();
}

// ── WebSocket PTY handler ────────────────────────────────────────────────────

async function handleUpgrade(req, socket, head) {
  const url = new URL(req.url, "http://localhost");
  const segments = url.pathname.split("/").map(decodeURIComponent);
  const slug   = segments[1] ?? "";
  const action = segments[2] ?? "";

  if (action !== "pty" && action !== "p" && action !== "braiwser") { socket.destroy(); return; }

  const sandbox = getSandboxBySlug(slug);
  if (!sandbox) { socket.destroy(); return; }

  const principal = authenticate(req);
  if (!principal) { socket.destroy(); return; }

  const held = grantsFor(principal.id, sandbox.id);
  if (!held.length) { socket.destroy(); return; }

  if (action === "braiwser") {
    const wid = segments[3];
    if (segments.length !== 5 || segments[4] !== "stream" || !/^[A-Za-z0-9_-]{1,80}$/.test(wid)
        || req.headers.origin !== requestOrigin(req) || !authorize(held, "net", "browse")) return socket.destroy();
    const rec = braiwser.get(BraiwserSessions.key(sandbox.id, wid));
    if (!rec || braiwserOwners.get(sandbox.id) !== principal.id) return socket.destroy();
    const ws = upgradeWebSocket(req, socket, head);
    if (ws) streamWindow(rec, ws, () => authenticate(req)?.id === principal.id
      && braiwserOwners.get(sandbox.id) === principal.id && authorize(grantsFor(principal.id, sandbox.id), "net", "browse"));
    return;
  }

  // Port-preview upgrades (dev-server HMR / live reload) tunnel straight into the
  // Cell rather than through the PTY bridge.
  if (action === "p") {
    const port = Number(segments[3]);
    if (!Number.isInteger(port) || !authorize(held, "ports", "access")) { socket.destroy(); return; }
    if (!exposedPorts(sandbox)[String(port)]) { socket.destroy(); return; }
    let ep;
    try { ep = await getCell(sandbox).endpoint(port); } catch { socket.destroy(); return; }
    const prefix = `/${slug}/p/${segments[3]}`;
    const rest = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : `/p/${segments[3]}`;
    return proxyUpgradeToCell(req, socket, head, ep, (rest || "/") + url.search);
  }

  if (!authorize(held, "proc", "exec")) { socket.destroy(); return; }

  const ws = upgradeWebSocket(req, socket, head);
  if (!ws) return;

  const kernel = await getKernel(sandbox);
  scheduler.wake(sandbox, getQuota(principal.tenant_id)).catch(() => {});

  // A terminal is a session, not a socket: this attaches (replaying the
  // scrollback) or creates, and closing the tab detaches rather than kills.
  const want = {
    id: url.searchParams.get("session") || null,
    name: url.searchParams.get("name") || null,
    cols: Number(url.searchParams.get("cols")) || 80,
    rows: Number(url.searchParams.get("rows")) || 24,
  };
  const shell = attachSession(
    kernel.cell, sandbox.id, want,
    (data) => ws.send(Buffer.isBuffer(data) ? data : Buffer.from(data)),
    () => ws.close(),
  );
  // Tell the client which session it is looking at, so a reopened window can ask
  // for the same one. SOH-prefixed JSON, the same channel resize arrives on.
  ws.send(Buffer.concat([Buffer.from([0x01]), Buffer.from(JSON.stringify({ type: "session", id: shell.id, name: shell.name }))]));

  // An open terminal is activity. Without this the idle reaper hibernates the
  // Cell under a shell someone is looking at, and the session "just ends".
  scheduler.touch(sandbox.id);
  const keepAwake = setInterval(() => scheduler.touch(sandbox.id), 60_000);
  keepAwake.unref();

  ws.on("message", (buf) => {
    scheduler.touch(sandbox.id);
    // Control frames: SOH (0x01) prefix + JSON body.
    if (buf[0] === 0x01) {
      try {
        const ctrl = JSON.parse(buf.slice(1).toString("utf8"));
        if (ctrl.type === "resize") shell.resize(ctrl.cols || 80, ctrl.rows || 24);
        // "Kill" is a decision, and it is not the same as closing a window.
        if (ctrl.type === "kill") shell.kill();
      } catch {}
      return;
    }
    shell.write(buf);
  });

  ws.on("close", () => { clearInterval(keepAwake); shell.detach(); });
}

export function createServer() {
  const srv = http.createServer((req, res) => {
    // Refused at the door, before any route sees it: a declared body larger than
    // anything here wants is answered rather than buffered (goal.md T0.4).
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();   // drain, so the client is not left writing into a closed pipe
      sendJson(res, 413, {
        ok: false, code: "too_large",
        error: `body too large: ${declared} bytes (max ${MAX_BODY_BYTES})`,
      });
      return;
    }
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err?.message ?? "internal error" });
      else res.end();
    });
  });
  srv.on("upgrade", (req, socket, head) => {
    handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  return srv;
}
