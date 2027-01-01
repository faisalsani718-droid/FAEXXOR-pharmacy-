// FX PHARMARKET - Head Office API + Pharmacy Partner system (Cloudflare Worker)
// Head office: /whoami, /bootstrap.  Pharmacy partners: /pharmacy/upload, /submit, /document, /review.
// Needs an R2 bucket bound to this Worker with the variable name DOCS.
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
      else if (path === "/pharmacy/upload") result = await pharmacyUpload(request, env);
      else if (path === "/pharmacy/submit") result = await pharmacySubmit(request, env);
      else if (path === "/pharmacy/document") result = await pharmacyDocument(request, env, cors);
      else if (path === "/pharmacy/review") result = await pharmacyReview(request, env);
      else throw new HttpError(404, "not_found", "Unknown route.");
      if (result instanceof Response) return result;
      return json(result, 200, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        const out = { ok: false, code: err.code, message: err.message };
        if (err.missing) out.missing = err.missing;
        return json(out, err.status, cors);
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

async function readJson(request, max) {
  const text = await request.text();
  if (text.length > (max || 2000)) throw new HttpError(413, "too_large", "Request too large.");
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

/* =====================================================================
   PHARMACY PARTNER SYSTEM (Stage 1)
   Routes (all POST):
     /pharmacy/upload    raw file body. Query: ?id=<applicantUid>&type=<docType>&name=<fileName>
     /pharmacy/submit    JSON {id, response?}  checks the documents, moves draft -> pending
     /pharmacy/document  JSON {id, docType}    returns the file (owner or staff only)
     /pharmacy/review    JSON {id, action, notes?, reason?, message?}  (staff only)
   Documents live in the PRIVATE R2 bucket bound to this Worker as DOCS.
   The application's Firestore document ID is the applicant's UID.
   ===================================================================== */

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per document
const DOC_TYPES = ["pharmacyLicence", "pharmacistRegistration", "cacRegistration", "otherDocument"];
const OPEN_STATUSES = ["draft", "information_required"]; // applicant may upload / submit

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);
}

function checkId(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) {
    throw new HttpError(400, "bad_id", "Invalid application.");
  }
  return v;
}

// Look at the first bytes of the file (not the name) to decide what it really is.
function sniffFile(buf) {
  const b = new Uint8Array(buf.slice(0, 8));
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return { mime: "application/pdf", ext: "pdf" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { mime: "image/png", ext: "png" };
  }
  return null;
}

function randomHex(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(a, (x) => x.toString(16).padStart(2, "0")).join("");
}

function needStorage(env) {
  if (!env.DOCS || typeof env.DOCS.put !== "function") {
    throw new HttpError(500, "storage_not_connected", "Document storage (R2) is not connected to this server yet.");
  }
}

/* ---------- Firestore read helpers ---------- */

function fromValue(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromValue);
  if ("mapValue" in v) return fromFields(v.mapValue.fields || {});
  return null;
}

function fromFields(f) {
  const out = {};
  Object.keys(f || {}).forEach((k) => (out[k] = fromValue(f[k])));
  return out;
}

// Returns the document's data, or null if it does not exist.
async function getDoc(env, token, path) {
  const url = FS_BASE + projectId(env) + "/databases/(default)/documents/" + path;
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(500, "db_failed", "Could not read the database.");
  const d = await res.json();
  return fromFields(d.fields || {});
}

// Updates ONLY the listed fields (creates the document if missing).
async function patchFields(env, token, path, data) {
  const mask = Object.keys(data).map((k) => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const res = await firestore(env, token, "PATCH", path, mask, data);
  if (!res.ok) {
    console.error("patchFields failed:", path, res.status);
    throw new HttpError(500, "db_failed", "Could not save to the database.");
  }
}

async function setDoc(env, token, path, data) {
  const res = await firestore(env, token, "PATCH", path, "", data);
  if (!res.ok) {
    console.error("setDoc failed:", path, res.status);
    throw new HttpError(500, "db_failed", "Could not save to the database.");
  }
}

async function addDoc(env, token, collection, data) {
  try {
    await firestore(env, token, "POST", collection, "", data);
  } catch (e) {
    console.error("addDoc failed:", collection, e && e.message);
  }
}

/* ---------- who is staff? ---------- */

async function isStaff(env, token, caller) {
  if (STAFF_ROLES.indexOf(caller.claims.role) !== -1) return true;
  const u = await getDoc(env, token, "users/" + caller.uid);
  if (u && (u.role === "admin" || u.role === "superAdmin") && u.superAdmin === true) return true;
  const a = await getDoc(env, token, "adminAccounts/" + caller.uid);
  return !!(a && a.status === "active" && STAFF_ROLES.indexOf(a.role) !== -1);
}

async function requireStaff(env, token, caller) {
  if (!(await isStaff(env, token, caller))) {
    throw new HttpError(403, "no_access", "Only authorised administrators can do this.");
  }
}

/* ---------- Firebase login badge (custom claims) ---------- */

async function lookupClaims(env, token, uid) {
  const res = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + projectId(env) + "/accounts:lookup", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: [uid] }),
  });
  if (!res.ok) throw new HttpError(500, "claims_failed", "Could not check the applicant's account.");
  const d = await res.json();
  const u = d.users && d.users[0];
  if (!u) throw new HttpError(404, "no_applicant", "The applicant's account was not found.");
  try { return u.customAttributes ? JSON.parse(u.customAttributes) : {}; } catch (e) { return {}; }
}

async function setClaims(env, token, uid, claims) {
  const res = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + projectId(env) + "/accounts:update", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: uid, customAttributes: JSON.stringify(claims) }),
  });
  if (!res.ok) throw new HttpError(500, "claims_failed", "Could not update the pharmacy permissions.");
}

/* ---------- route: upload ---------- */

async function pharmacyUpload(request, env) {
  needStorage(env);
  const caller = await verifyCaller(request, env);
  const q = new URL(request.url).searchParams;
  const id = checkId(q.get("id"));
  const type = q.get("type");
  const fileName = cleanText(q.get("name"), 120) || "document";
  if (DOC_TYPES.indexOf(type) === -1) throw new HttpError(400, "bad_type", "Unknown document type.");
  if (caller.uid !== id) throw new HttpError(403, "not_yours", "This is not your application.");

  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_FILE_BYTES + 1024) throw new HttpError(413, "too_large", "The file is too large. Maximum is 5 MB.");
  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) throw new HttpError(400, "empty_file", "The file is empty.");
  if (buf.byteLength > MAX_FILE_BYTES) throw new HttpError(413, "too_large", "The file is too large. Maximum is 5 MB.");
  const kind = sniffFile(buf);
  if (!kind) throw new HttpError(415, "bad_file", "Only PDF, JPG and PNG files are allowed.");

  const token = await getAccessToken(env);
  const app = await getDoc(env, token, "pharmacyApplications/" + id);
  if (!app || app.applicantUid !== caller.uid) throw new HttpError(404, "no_application", "Application not found.");
  if (OPEN_STATUSES.indexOf(app.status) === -1) {
    throw new HttpError(409, "locked", "This application can no longer be changed.");
  }

  const old = await getDoc(env, token, "pharmacyApplications/" + id + "/documents/" + type);
  const key = "applications/" + caller.uid + "/" + type + "-" + randomHex(10) + "." + kind.ext;
  await env.DOCS.put(key, buf, {
    httpMetadata: { contentType: kind.mime },
    customMetadata: { uid: caller.uid, docType: type },
  });
  await setDoc(env, token, "pharmacyApplications/" + id + "/documents/" + type, {
    docType: type,
    key: key,
    contentType: kind.mime,
    size: buf.byteLength,
    originalName: fileName,
    uploadedAt: new Date(),
    uploadedBy: caller.uid,
  });
  if (old && old.key && old.key !== key) {
    try { await env.DOCS.delete(old.key); } catch (e) { console.error("old file delete failed"); }
  }
  await audit(env, token, request, "pharmacy_document_uploaded", caller, { docType: type, size: buf.byteLength });
  return { ok: true, docType: type, size: buf.byteLength, name: fileName, contentType: kind.mime };
}

/* ---------- route: submit ---------- */

async function pharmacySubmit(request, env) {
  needStorage(env);
  const caller = await verifyCaller(request, env);
  const body = await readJson(request, 4000);
  const id = checkId(body.id);
  if (caller.uid !== id) throw new HttpError(403, "not_yours", "This is not your application.");

  const token = await getAccessToken(env);
  const app = await getDoc(env, token, "pharmacyApplications/" + id);
  if (!app || app.applicantUid !== caller.uid) throw new HttpError(404, "no_application", "Application not found.");
  if (OPEN_STATUSES.indexOf(app.status) === -1) {
    throw new HttpError(409, "already_submitted", "This application was already submitted.");
  }

  const required = ["pharmacyLicence", "pharmacistRegistration"];
  if (app.cacApplicable === true) required.push("cacRegistration");
  const missing = [];
  for (const t of required) {
    const d = await getDoc(env, token, "pharmacyApplications/" + id + "/documents/" + t);
    let present = false;
    if (d && d.key) {
      const head = await env.DOCS.head(d.key);
      present = !!head;
    }
    if (!present) missing.push(t);
  }
  if (missing.length) {
    const e = new HttpError(422, "missing_documents", "Required documents are missing or did not upload.");
    e.missing = missing;
    throw e;
  }

  const now = new Date();
  const first = app.status === "draft";
  const fields = { status: "pending", updatedAt: now };
  if (first) fields.submittedAt = now; else fields.resubmittedAt = now;
  const note = cleanText(body.response, 1000);
  if (note) fields.applicantResponse = note;
  await patchFields(env, token, "pharmacyApplications/" + id, fields);
  await addDoc(env, token, "pharmacyApplications/" + id + "/history", {
    action: first ? "submitted" : "resubmitted",
    fromStatus: app.status,
    toStatus: "pending",
    byUid: caller.uid,
    byEmail: caller.email,
    note: note,
    at: now,
  });
  await audit(env, token, request, first ? "pharmacy_application_submitted" : "pharmacy_application_resubmitted", caller, { id: id });
  return { ok: true, status: "pending" };
}

/* ---------- route: document (download) ---------- */

async function pharmacyDocument(request, env, cors) {
  needStorage(env);
  const caller = await verifyCaller(request, env);
  const body = await readJson(request, 1000);
  const id = checkId(body.id);
  if (DOC_TYPES.indexOf(body.docType) === -1) throw new HttpError(400, "bad_type", "Unknown document type.");

  const token = await getAccessToken(env);
  const owner = caller.uid === id;
  if (!owner) await requireStaff(env, token, caller);

  const d = await getDoc(env, token, "pharmacyApplications/" + id + "/documents/" + body.docType);
  if (!d || !d.key) throw new HttpError(404, "no_document", "Document not found.");
  const obj = await env.DOCS.get(d.key);
  if (!obj) throw new HttpError(404, "no_document", "Document not found.");
  if (!owner) await audit(env, token, request, "pharmacy_document_viewed", caller, { id: id, docType: body.docType });

  const headers = Object.assign({
    "Content-Type": d.contentType || "application/octet-stream",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  }, cors);
  return new Response(obj.body, { status: 200, headers: headers });
}

/* ---------- route: review (staff only) ---------- */

// from-statuses allowed for each action
const REVIEW_RULES = {
  start_review: { from: ["pending"], to: "under_review" },
  approve: { from: ["pending", "under_review"], to: "approved" },
  reject: { from: ["pending", "under_review"], to: "rejected" },
  request_info: { from: ["pending", "under_review"], to: "information_required" },
  suspend: { from: ["approved"], to: "suspended" },
  reactivate: { from: ["suspended"], to: "approved" },
  add_note: { from: ["pending", "under_review", "information_required", "approved", "rejected", "suspended"], to: null },
};

const REVIEW_MESSAGES = {
  start_review: ["Application under review", "Our verification team is now reviewing your application."],
  approve: ["Pharmacy approved", "Congratulations! Your pharmacy has been approved to join FX PHARMARKET."],
  reject: ["Application needs attention", "Your application was not approved. Please open your status page to review the feedback."],
  request_info: ["More information required", "Additional information is required before your application can proceed."],
  suspend: ["Pharmacy suspended", "Your pharmacy account has been suspended. Please contact FX PHARMARKET support."],
  reactivate: ["Pharmacy reactivated", "Your pharmacy account is active again."],
};

async function pharmacyReview(request, env) {
  const caller = await verifyCaller(request, env);
  const body = await readJson(request, 6000);
  const id = checkId(body.id);
  const rule = REVIEW_RULES[body.action];
  if (!rule) throw new HttpError(400, "bad_action", "Unknown action.");

  const token = await getAccessToken(env);
  await requireStaff(env, token, caller);

  const app = await getDoc(env, token, "pharmacyApplications/" + id);
  if (!app) throw new HttpError(404, "no_application", "Application not found.");
  if (rule.from.indexOf(app.status) === -1) {
    throw new HttpError(409, "bad_status", "This action is not allowed while the application is " + app.status + ".");
  }

  const notes = cleanText(body.notes, 1000);

  // A note only: no status change, nothing sent to the applicant.
  if (body.action === "add_note") {
    if (notes.length < 2) throw new HttpError(400, "note_required", "Please write a note.");
    await addDoc(env, token, "pharmacyApplications/" + id + "/internalNotes", {
      note: notes, action: "note", byUid: caller.uid, byEmail: caller.email, at: new Date(),
    });
    await audit(env, token, request, "pharmacy_note_added", caller, { id: id });
    return { ok: true, status: app.status };
  }

  const reason = cleanText(body.reason, 500);
  const message = cleanText(body.message, 1000);
  if (body.action === "reject" && reason.length < 5) throw new HttpError(400, "reason_required", "Please give a rejection reason.");
  if (body.action === "suspend" && reason.length < 5) throw new HttpError(400, "reason_required", "Please give a suspension reason.");
  if (body.action === "request_info" && message.length < 5) throw new HttpError(400, "message_required", "Please say what information is needed.");

  const now = new Date();
  const base = { status: rule.to, reviewedAt: now, reviewedBy: caller.uid, updatedAt: now };
  const shopId = app.shopId || ("shop_" + id);

  if (body.action === "approve" || body.action === "reactivate") {
    // never overwrite a staff badge
    const claims = await lookupClaims(env, token, app.applicantUid);
    if (STAFF_ROLES.indexOf(claims.role) !== -1) {
      throw new HttpError(409, "is_staff", "This account is a staff account and cannot become a pharmacy.");
    }
    await setDoc(env, token, "pharmacies/" + shopId, {
      shopId: shopId,
      ownerUid: app.applicantUid,
      applicationId: app.applicationId || id,
      pharmacyName: app.pharmacyName || "",
      pharmacyPhone: app.pharmacyPhone || "",
      pharmacyEmail: app.pharmacyEmail || "",
      pharmacyAddress: app.pharmacyAddress || "",
      city: app.city || "",
      state: app.state || "",
      licenceNumber: app.licenceNumber || "",
      status: "active",
      approvedAt: app.approvedAt || now,
      approvedBy: app.approvedBy || caller.uid,
      createdAt: app.approvedAt || now,
      updatedAt: now,
    });
    await patchFields(env, token, "users/" + app.applicantUid, { role: "pharmacy", accountType: "pharmacy", shopId: shopId, pharmacyStatus: "approved" });
    await setClaims(env, token, app.applicantUid, { role: "pharmacy", shopId: shopId });
    base.shopId = shopId;
    if (body.action === "approve") { base.approvedAt = now; base.approvedBy = caller.uid; }
  }

  if (body.action === "suspend") {
    await patchFields(env, token, "pharmacies/" + shopId, { status: "suspended", suspendedAt: now, suspendedBy: caller.uid, suspensionReason: reason, updatedAt: now });
    await patchFields(env, token, "users/" + app.applicantUid, { pharmacyStatus: "suspended" });
    await setClaims(env, token, app.applicantUid, { role: "pharmacy_suspended", shopId: shopId });
    base.suspensionReason = reason;
  }
  if (body.action === "reject") base.rejectionReason = reason;
  if (body.action === "request_info") base.infoRequest = message;

  await patchFields(env, token, "pharmacyApplications/" + id, base);
  await addDoc(env, token, "pharmacyApplications/" + id + "/history", {
    action: body.action,
    fromStatus: app.status,
    toStatus: rule.to,
    byUid: caller.uid,
    note: reason || message || "",
    at: now,
  });
  // Internal review notes: readable by staff only (the applicant cannot read this collection).
  if (notes) {
    await addDoc(env, token, "pharmacyApplications/" + id + "/internalNotes", {
      note: notes, action: body.action, byUid: caller.uid, byEmail: caller.email, at: now,
    });
  }
  const m = REVIEW_MESSAGES[body.action];
  await addDoc(env, token, "notifications", {
    uid: app.applicantUid,
    type: "pharmacy_application",
    title: m[0],
    message: m[1],
    createdAt: now,
    read: false,
  });
  await audit(env, token, request, "pharmacy_" + body.action, caller, { id: id, from: app.status, to: rule.to });
  return { ok: true, status: rule.to, shopId: body.action === "approve" || body.action === "reactivate" ? shopId : null };
}
