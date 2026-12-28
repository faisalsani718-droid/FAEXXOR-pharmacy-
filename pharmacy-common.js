/* FX PHARMARKET - Pharmacy Partner portal: shared helpers.
   Load AFTER firebase.js (it uses the global `auth`). Plain script, no modules.
   Used by pharmacy-register.js and pharmacy-status.js. */
(function () {
  "use strict";

  // Your Cloudflare Worker (the trusted backend). Change only if the Worker address changes.
  var WORKER_URL = "https://fx-head-office-api.fxpharmacy.workers.dev";

  var MAX_BYTES = 5 * 1024 * 1024; // 5 MB, same limit as the Worker
  var ALLOWED_EXT = ["pdf", "jpg", "jpeg", "png"];

  // The documents an applicant can upload.
  var DOC_TYPES = [
    { type: "pharmacyLicence", title: "Pharmacy operating licence", required: true,
      hint: "Your current premises or operating licence for this pharmacy." },
    { type: "pharmacistRegistration", title: "Pharmacist professional registration", required: true,
      hint: "Evidence of the responsible pharmacist's professional registration." },
    { type: "cacRegistration", title: "Business registration (CAC)", required: false, conditional: "cac",
      hint: "Certificate of incorporation or business name registration." },
    { type: "otherDocument", title: "Other supporting document", required: false,
      hint: "Optional: anything else that helps us verify your pharmacy." }
  ];

  function extOf(name) {
    var i = String(name || "").lastIndexOf(".");
    return i < 0 ? "" : String(name).slice(i + 1).toLowerCase();
  }

  function fmtSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
    return (n / 1048576).toFixed(1) + " MB";
  }

  // Returns an error message, or "" if the file is acceptable.
  function validateFile(file) {
    if (!file) return "Please choose a file.";
    if (ALLOWED_EXT.indexOf(extOf(file.name)) === -1) return "Only PDF, JPG, JPEG or PNG files are accepted.";
    if (file.size === 0) return "This file is empty.";
    if (file.size > MAX_BYTES) return "This file is " + fmtSize(file.size) + ". The maximum is 5 MB.";
    return "";
  }

  function readReply(res) {
    return res.json().catch(function () { return null; }).then(function (d) {
      if (!res.ok || !d || d.ok === false) {
        var e = new Error((d && d.message) || "The server could not complete this request.");
        e.code = (d && d.code) || "server";
        e.missing = d && d.missing;
        throw e;
      }
      return d;
    });
  }

  function currentToken() {
    if (!auth.currentUser) return Promise.reject(Object.assign(new Error("Please sign in first."), { code: "no_user" }));
    return auth.currentUser.getIdToken();
  }

  // POST JSON to the Worker with the user's Firebase login.
  function api(path, body) {
    return currentToken().then(function (token) {
      return fetch(WORKER_URL + path, {
        method: "POST",
        headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
    }).then(readReply);
  }

  // Upload one file (raw bytes) with progress.
  function upload(id, type, file, onProgress) {
    return currentToken().then(function (token) {
      return new Promise(function (resolve, reject) {
        var x = new XMLHttpRequest();
        x.open("POST", WORKER_URL + "/pharmacy/upload?id=" + encodeURIComponent(id) +
          "&type=" + encodeURIComponent(type) + "&name=" + encodeURIComponent(file.name));
        x.setRequestHeader("Authorization", "Bearer " + token);
        x.setRequestHeader("Content-Type", file.type || "application/octet-stream");
        x.upload.onprogress = function (e) {
          if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
        };
        x.onload = function () {
          var d = null;
          try { d = JSON.parse(x.responseText); } catch (e) { /* not json */ }
          if (x.status >= 200 && x.status < 300 && d && d.ok) { resolve(d); return; }
          var er = new Error((d && d.message) || "The upload did not complete.");
          er.code = (d && d.code) || "upload_failed";
          reject(er);
        };
        x.onerror = function () {
          var er = new Error("Network problem while uploading.");
          er.code = "network";
          reject(er);
        };
        x.send(file);
      });
    });
  }

  // Opens a stored document in a new tab (owner or admin). Call from a tap handler.
  function openDocument(id, type) {
    var tab = window.open("", "_blank"); // opened first so phone browsers do not block it
    return currentToken().then(function (token) {
      return fetch(WORKER_URL + "/pharmacy/document", {
        method: "POST",
        headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ id: id, docType: type })
      });
    }).then(function (res) {
      if (!res.ok) return readReply(res);
      return res.blob().then(function (blob) {
        var url = URL.createObjectURL(blob);
        if (tab) tab.location.href = url; else window.location.href = url;
        setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
      });
    }).catch(function (e) {
      if (tab) tab.close();
      throw e;
    });
  }

  // Turns Firebase / Worker / network errors into plain words.
  function friendlyError(e) {
    var c = e && e.code;
    var map = {
      "auth/email-already-in-use": "An account with this email already exists. If you already started a pharmacy application, tap \"Continue my application\" above and sign in. Otherwise use a different email address.",
      "auth/invalid-email": "That email address does not look right.",
      "auth/weak-password": "Please choose a stronger password (at least 8 characters, with letters and numbers).",
      "auth/network-request-failed": "No internet connection. Please check your network and try again.",
      "auth/user-not-found": "No account was found with that email.",
      "auth/wrong-password": "That password is not correct.",
      "auth/invalid-credential": "The email or password is not correct.",
      "auth/invalid-login-credentials": "The email or password is not correct.",
      "auth/too-many-requests": "Too many attempts. Please wait a few minutes and try again.",
      "auth/user-disabled": "This account has been disabled. Please contact FX PHARMARKET support.",
      "permission-denied": "Permission was refused by the database. Please sign in again; if it continues, contact support.",
      "unavailable": "The service is temporarily unavailable. Please try again in a moment.",
      "network": "We could not reach the server. Please check your internet and try again.",
      "storage_not_connected": "Document storage is not switched on yet. Please contact FX PHARMARKET support.",
      "too_large": "A file is larger than 5 MB.",
      "bad_file": "A file is not a real PDF, JPG or PNG. Please choose a different file.",
      "locked": "This application can no longer be changed.",
      "missing_documents": "Some required documents are missing or did not upload. Please add them and try again."
    };
    if (c && map[c]) return map[c];
    if (e && e.name === "TypeError") return map.network;
    return (e && e.message) ? e.message : "Something went wrong. Please try again.";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtDate(ts) {
    if (!ts) return "";
    var d = ts.toDate ? ts.toDate() : new Date(ts);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) + ", " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  // Simple menu toggle shared by both pages.
  function initMenu() {
    var b = document.getElementById("burger"), m = document.getElementById("menu");
    if (!b || !m) return;
    b.addEventListener("click", function () {
      var open = m.classList.toggle("open");
      b.setAttribute("aria-expanded", open ? "true" : "false");
    });
    m.addEventListener("click", function (e) { if (e.target.tagName === "A") m.classList.remove("open"); });
  }

  window.FXP = {
    WORKER_URL: WORKER_URL, MAX_BYTES: MAX_BYTES, DOC_TYPES: DOC_TYPES,
    validateFile: validateFile, fmtSize: fmtSize, api: api, upload: upload,
    openDocument: openDocument, friendlyError: friendlyError, esc: esc, fmtDate: fmtDate, initMenu: initMenu
  };
})();
