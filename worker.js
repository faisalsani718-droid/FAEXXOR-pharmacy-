// FX PHARMARKET - Head Office API (Cloudflare Worker)
// Stage 4: one-time Super Admin setup + access check + audit log.
//
// Routes (all POST):
//   /whoami     -> checks the caller's Firebase login and role badge (custom claim)
//   /bootstrap  -> ONE TIME ONLY: gives the Super Admin badge to SUPER_ADMIN_EMAIL
//
// Settings (Worker > Settings > Variables and Secrets):
//   FIREBASE_SERVICE_ACCOUNT  (Secret)  the service account JSON, same one fx-notifier uses
//   BOOTSTRAP_SECRET          (Secret)  a long random password you invent, used once
//   FIREBASE_API_KEY          (Text)    the public apiKey from your firebase.js
//   SUPER_ADMIN_EMAIL         (Text)    your login email
//   ALLOWED_ORIGIN            (Text)    your website address, e.g. https://faexxor.com
//                                       (several allowed: separate with commas)

const STAFF_ROLES = ["superAdmin", "headAdmin", "staff"];
const FS_BASE = "https://firestore.googleapis.com/v1/projects/";

let cachedToken = { value: null, expires: 0 };

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "Use POST.");
      const path = new URL(request.url).pathname;
      let result;
      if (path === "/whoami") result = await whoami(request, env);
      else if (path === "/bootstrap") result = await bootstrap(request, env);
      else throw new HttpError(404, "not_found", "Unknown route.");
      return json(result, 200, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ ok: false, code: err.code, message: err.message }, err.status, cors);
      }
      console.error("Unexpected error:", err && err.message);
      return json({ ok: false, code: "server_error", message: "Server error. Please try again." }, 500, cors);
    }
  },
};

/* ---------------- routes ---------------- */

async function whoami(request, env) {
  const caller = await verifyCaller(request, env);
  const role = caller.claims.role;
  if (STAFF_ROLES.indexOf(role) === -1) {
    throw new HttpError(403, "no_access", "This account does not have Head Office access.");
  }
  const token = await getAccessToken(env);
  await audit(env, token, request, "head_office_login", caller, {});
  return { ok: true, uid: caller.uid, email: caller.email, role: role, department: caller.claims.department || null };
}

async function bootstrap(request, env) {
  requireSettings(env, ["BOOTSTRAP_SECRET", "SUPER_ADMIN_EMAIL"]);
  const caller = await verifyCaller(request, env);

  if (caller.email !== String(env.SUPER_ADMIN_EMAIL).trim().toLowerCase()) {
    throw new HttpError(403, "not_owner", "This account cannot do the first-time setup.");
  }
  const body = await readJson(request);
  if (typeof body.secret !== "string" || !safeEqual(body.secret, env.BOOTSTRAP_SECRET)) {
    throw new HttpError(403, "bad_secret", "The setup secret is wrong.");
  }

  const token = await getAccessToken(env);
  const now = new Date();

  // 1. Claim the one-time flag. If it already exists, setup was done before: stop.
  const flag = await firestore(env, token, "POST", "platformSettings", "documentId=superAdminBootstrap", {
    done: true,
    uid: caller.uid,
    email: caller.email,
    at: now,
  });
  if (flag.status === 409) {
    throw new HttpError(403, "already_done", "First-time setup was already completed.");
  }
  if (!flag.ok) throw new HttpError(500, "flag_failed", "Could not start setup. Check the service account permissions.");

  // 2. Give the Super Admin badge (custom claim).
  const upd = await fetch(
    "https://identitytoolkit.googleapis.com/v1/projects/" + projectId(env) + "/accounts:update",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ localId: caller.uid, customAttributes: JSON.stringify({ role: "superAdmin" }) }),
    }
  );
  if (!upd.ok) {
    // undo the flag so you can try again after fixing the problem
    await firestore(env, token, "DELETE", "platformSettings/superAdminBootstrap", "", null);
    throw new HttpError(500, "claim_failed", "Could not set the Super Admin role. Check the service account permissions.");
  }

  // 3. Record the account and the event.
  await firestore(env, token, "PATCH", "adminAccounts/" + caller.uid, "", {
    uid: caller.uid,
    email: caller.email,
    role: "superAdmin",
    department: "all",
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  await audit(env, token, request, "super_admin_bootstrap", caller, { role: "superAdmin" });

  return { ok: true, message: "Super Admin role set. Sign out and in again, or refresh your login." };
}

/* ---------------- security helpers ---------------- */

// Asks Firebase to check the caller's login token and returns who they are.
async function verifyCaller(request, env) {
  requireSettings(env, ["FIREBASE_API_KEY"]);
  serviceAccount(env);
  const m = (request.headers.get("Authorization") || "").match(/^Bearer (.+)$/);
  if (!m) throw new HttpError(401, "no_login", "Please sign in first.");

  const res = await fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(String(env.FIREBASE_API_KEY).trim()),
    {
      method: "POST",
      // Some Firebase keys only work from your website address; send it so the key is accepted.
      headers: { "Content-Type": "application/json", Referer: String(env.ALLOWED_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "") + "/" },
      body: JSON.stringify({ idToken: m[1] }),
    }
  );
  if (!res.ok) {
    let why = "";
    try { why = (await res.text()).slice(0, 300); } catch (e) {}
    console.error("Firebase lookup failed:", res.status, why);
    if (/INVALID_ID_TOKEN|TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED/.test(why)) {
      throw new HttpError(401, "bad_login", "Your login has expired. Please sign in again.");
    }
    throw new HttpError(502, "server_key", "The server could not check your login with Firebase. This is a server setting problem (FIREBASE_API_KEY or its restrictions), not your password.");
  }

  const data = await res.json();
  const user = data.users && data.users[0];
  if (!user || user.disabled) throw new HttpError(401, "bad_login", "This account cannot be used.");

  let claims = {};
  try {
    claims = user.customAttributes ? JSON.parse(user.customAttributes) : {};
  } catch (e) {
    claims = {};
  }
  return { uid: user.localId, email: String(user.email || "").toLowerCase(), claims: claims };
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function requireSettings(env, names) {
  for (const n of names) {
    if (!env[n]) {
      console.error("Missing Worker setting:", n);
      throw new HttpError(500, "not_configured", "The server is not fully set up yet.");
    }
  }
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 2000) throw new HttpError(413, "too_large", "Request too large.");
  try {
    const v = text ? JSON.parse(text) : {};
    return v && typeof v === "object" ? v : {};
  } catch (e) {
    throw new HttpError(400, "bad_json", "Invalid request.");
  }
}

/* ---------------- audit log ---------------- */

async function audit(env, token, request, action, actor, details) {
  try {
    await firestore(env, token, "POST", "auditLogs", "", {
      action: action,
      actorUid: actor.uid,
      actorEmail: actor.email,
      details: details || {},
      ip: request.headers.get("CF-Connecting-IP") || "",
      userAgent: (request.headers.get("User-Agent") || "").slice(0, 200),
      at: new Date(),
    });
  } catch (e) {
    console.error("Audit log failed:", e && e.message); // never block the main action
  }
}

/* ---------------- Google access token (service account) ---------------- */

// Uses FIREBASE_SERVICE_ACCOUNT (JSON) if set, otherwise the 3 separate settings.
function serviceAccount(env) {
  if (env.FIREBASE_SERVICE_ACCOUNT) return JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    throw new HttpError(500, "not_configured", "Server settings are missing: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY.");
  }
  return {
    project_id: env.FIREBASE_PROJECT_ID,
    client_email: env.FIREBASE_CLIENT_EMAIL,
    private_key: String(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, "\n"),
  };
}

function projectId(env) {
  return serviceAccount(env).project_id;
}

function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function getAccessToken(env) {
  if (cachedToken.value && Date.now() < cachedToken.expires - 60000) return cachedToken.value;

  const sa = serviceAccount(env);
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(
    enc.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/cloud-platform",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      })
    )
  );
  const unsigned = header + "." + claim;

  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(unsigned));

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + b64url(new Uint8Array(sig)),
    }),
  });
  if (!res.ok) throw new HttpError(500, "token_failed", "Could not connect to Google. Check the service account.");
  const data = await res.json();
  cachedToken = { value: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

/* ---------------- Firestore (REST) ---------------- */

function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  return { mapValue: { fields: toFields(v) } };
}

function toFields(obj) {
  const out = {};
  Object.keys(obj).forEach((k) => (out[k] = toValue(obj[k])));
  return out;
}

// method POST + path "collection" + query "documentId=X" = create only (409 if it exists)
// method PATCH + path "collection/docId" = create or overwrite
async function firestore(env, token, method, path, query, data) {
  const url = FS_BASE + projectId(env) + "/databases/(default)/documents/" + path + (query ? "?" + query : "");
  const init = { method: method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } };
  if (data) init.body = JSON.stringify({ fields: toFields(data) });
  return fetch(url, init);
}

/* ---------------- response helpers ---------------- */

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const h = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && allowed.indexOf(origin) !== -1) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, cors),
  });
}
