/* FX PHARMARKET - Pharmacy Applications for the Super Admin (inside admin-dashboard.html)
   Shows every application, lets staff read the documents, and sends every decision
   (approve, reject, request information, suspend...) to the trusted Worker.
   The browser itself NEVER changes an application's status.
   Needs: firebase.js (globals auth, db), pharmacy-common.js (FXP). Starts only for a Super Admin. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return FXP.esc(s); };

  var LABEL = {
    draft: "Draft", pending: "Pending", under_review: "Under review", information_required: "Info required",
    approved: "Approved", rejected: "Rejected", suspended: "Suspended"
  };
  var PILLS = [
    ["all", "All"], ["pending", "Pending"], ["under_review", "Under review"], ["information_required", "Info required"],
    ["approved", "Approved"], ["rejected", "Rejected"], ["suspended", "Suspended"], ["draft", "Drafts"]
  ];
  var ACTION_LABEL = {
    submitted: "Application submitted", resubmitted: "Applicant sent information", start_review: "Review started",
    approve: "Approved", reject: "Rejected", request_info: "More information requested", suspend: "Suspended",
    reactivate: "Reactivated", note: "Internal note"
  };

  var started = false, apps = [], filter = "all", query = "", openId = null, busy = false;

  /* ---------- start (Super Admin only) ---------- */
  function init() {
    if (started) return;
    var root = $("paRoot");
    if (!root) return;
    started = true;
    var tab = document.querySelector('.tab[data-tab="pharmacies"]');
    if (tab) tab.hidden = false;

    root.innerHTML =
      '<div class="pa-wrap">' +
      '<div class="pa-stats" id="paStats"></div>' +
      '<div class="pa-bar"><input class="pa-search" id="paSearch" type="search" placeholder="Search pharmacy, pharmacist, licence or ID" aria-label="Search applications"></div>' +
      '<div class="pa-bar"><div class="pa-pills" id="paPills"></div></div>' +
      '<div id="paList"><div class="pa-empty">Loading applications...</div></div>' +
      '</div>';

    var modal = document.createElement("div");
    modal.className = "pa-modal";
    modal.id = "paModal";
    modal.innerHTML = '<div class="pa-sheet" role="dialog" aria-modal="true" aria-label="Application details"><div class="pa-top"><h3 id="paTitle"></h3><button class="pa-x" id="paClose" type="button" aria-label="Close">&times;</button></div><div class="pa-body" id="paBody"></div></div>';
    document.body.appendChild(modal);

    $("paSearch").addEventListener("input", function () { query = this.value.trim().toLowerCase(); renderList(); });
    $("paPills").addEventListener("click", function (e) {
      var f = e.target.getAttribute && e.target.getAttribute("data-f");
      if (f) { filter = f; renderList(); }
    });
    $("paStats").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-f]") : null;
      if (b) { filter = b.getAttribute("data-f"); renderList(); }
    });
    $("paList").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-open]") : null;
      if (b) openDetail(b.getAttribute("data-open"));
    });
    $("paClose").addEventListener("click", closeDetail);
    modal.addEventListener("click", function (e) { if (e.target === modal) closeDetail(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeDetail(); });

    db.collection("pharmacyApplications").onSnapshot(function (snap) {
      apps = [];
      snap.forEach(function (d) { var x = d.data(); x._id = d.id; apps.push(x); });
      apps.sort(function (a, b) { return ms(b.submittedAt || b.createdAt) - ms(a.submittedAt || a.createdAt); });
      renderList();
      badge();
      if (openId) paintDetail();
    }, function (err) {
      $("paList").innerHTML = '<div class="pa-err">Could not load applications: ' + esc(FXP.friendlyError(err)) +
        '<br>Check that the Firestore rules for pharmacy applications are published and that your account has superAdmin = true.</div>';
    });
  }
  window.fxPharmacyInit = init;
  if (window.FX_IS_SUPER) init();

  function ms(t) { return t && t.toMillis ? t.toMillis() : 0; }
  function count(st) { return apps.filter(function (a) { return a.status === st; }).length; }

  function badge() {
    var n = count("pending");
    var b = $("paBadge");
    if (b) { b.textContent = n; b.hidden = !n; }
  }

  /* ---------- list ---------- */
  function renderList() {
    var tiles = [
      ["all", apps.filter(function (a) { return a.status !== "draft"; }).length, "Total applications", false],
      ["pending", count("pending"), "Pending", count("pending") > 0],
      ["under_review", count("under_review"), "Under review", false],
      ["information_required", count("information_required"), "Info required", false],
      ["approved", count("approved"), "Approved pharmacies", false],
      ["rejected", count("rejected"), "Rejected", false],
      ["suspended", count("suspended"), "Suspended", false]
    ];
    $("paStats").innerHTML = tiles.map(function (t) {
      return '<button type="button" class="pa-stat' + (t[3] ? " hot" : "") + (filter === t[0] ? " on" : "") + '" data-f="' + t[0] + '"><b>' + t[1] + "</b><span>" + esc(t[2]) + "</span></button>";
    }).join("");
    $("paPills").innerHTML = PILLS.map(function (p) {
      return '<button type="button" class="pa-pill' + (filter === p[0] ? " on" : "") + '" data-f="' + p[0] + '">' + esc(p[1]) + "</button>";
    }).join("");

    var rows = apps.filter(function (a) {
      if (filter === "all") { if (a.status === "draft") return false; } else if (a.status !== filter) return false;
      if (!query) return true;
      return [a.applicationId, a.pharmacyName, a.pharmacistName, a.licenceNumber, a.email, a.phone, a.city]
        .join(" ").toLowerCase().indexOf(query) !== -1;
    });

    if (!rows.length) {
      $("paList").innerHTML = '<div class="pa-empty">' + (apps.length ? "No applications match this view." : "No pharmacy applications yet.") + "</div>";
      return;
    }
    var html = '<table class="pa-table"><thead><tr><th>Application ID</th><th>Pharmacist</th><th>Pharmacy</th><th>Phone</th><th>Location</th><th>Licence no.</th><th>Submitted</th><th>Status</th><th></th></tr></thead><tbody>';
    rows.forEach(function (a) {
      html += "<tr>" +
        '<td data-l="Application ID" class="pa-id">' + esc(a.applicationId || a._id) + "</td>" +
        '<td data-l="Pharmacist">' + esc(a.pharmacistName) + "</td>" +
        '<td data-l="Pharmacy"><b>' + esc(a.pharmacyName) + "</b></td>" +
        '<td data-l="Phone">' + esc(a.phone) + "</td>" +
        '<td data-l="Location">' + esc([a.city, a.state].filter(Boolean).join(", ")) + "</td>" +
        '<td data-l="Licence no.">' + esc(a.licenceNumber) + "</td>" +
        '<td data-l="Submitted">' + esc(shortDate(a.submittedAt || a.createdAt)) + "</td>" +
        '<td data-l="Status"><span class="pa-badge pa-b-' + esc(a.status) + '">' + esc(LABEL[a.status] || a.status) + "</span></td>" +
        '<td class="pa-act"><button type="button" class="pa-btn sm" data-open="' + esc(a._id) + '">View</button></td></tr>';
    });
    $("paList").innerHTML = html + "</tbody></table>";
  }

  function shortDate(t) {
    if (!t || !t.toDate) return "";
    return t.toDate().toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
  }

  /* ---------- detail ---------- */
  var extra = { docs: null, history: null, notes: null, error: "" };

  function openDetail(id) {
    openId = id;
    extra = { docs: null, history: null, notes: null, error: "" };
    $("paModal").classList.add("show");
    document.body.style.overflow = "hidden";
    paintDetail();
    loadExtra(id);
  }

  function closeDetail() {
    if (!openId) return;
    openId = null;
    $("paModal").classList.remove("show");
    document.body.style.overflow = "";
  }

  function find(id) { return apps.filter(function (a) { return a._id === id; })[0]; }

  function loadExtra(id) {
    var ref = db.collection("pharmacyApplications").doc(id);
    function grab(name, key) {
      return ref.collection(name).get().then(function (q) {
        var out = []; q.forEach(function (d) { var x = d.data(); x._id = d.id; out.push(x); });
        extra[key] = out;
      }).catch(function (e) { extra[key] = []; extra.error = FXP.friendlyError(e); });
    }
    Promise.all([grab("documents", "docs"), grab("history", "history"), grab("internalNotes", "notes")]).then(function () {
      if (openId === id) paintDetail();
    });
  }

  function row(k, v, full) { return '<div' + (full ? ' class="full"' : "") + "><span>" + esc(k) + "</span><b>" + esc(v || "-") + "</b></div>"; }

  function paintDetail() {
    var a = find(openId);
    if (!a) { $("paBody").innerHTML = '<div class="pa-err">This application is no longer available.</div>'; return; }
    $("paTitle").textContent = (a.pharmacyName || "Pharmacy") + " - " + (a.applicationId || a._id);

    // keep what the admin is typing while the page refreshes
    var keep = { reason: val("paReason"), message: val("paMessage"), notes: val("paNotes") };
    var openForm = document.getElementById("paForm") ? document.getElementById("paForm").getAttribute("data-action") : "";

    var h = "";
    h += '<div class="pa-card"><span class="pa-badge pa-b-' + esc(a.status) + '">' + esc(LABEL[a.status] || a.status) + "</span>";
    if (a.rejectionReason) h += '<div class="pa-note-box" style="margin-top:12px"><b>Rejection reason</b><br>' + esc(a.rejectionReason) + "</div>";
    if (a.infoRequest) h += '<div class="pa-note-box" style="margin-top:12px"><b>Information requested</b><br>' + esc(a.infoRequest) + "</div>";
    if (a.applicantResponse) h += '<div class="pa-note-box" style="margin-top:12px"><b>Applicant reply</b><br>' + esc(a.applicantResponse) + "</div>";
    if (a.suspensionReason) h += '<div class="pa-note-box" style="margin-top:12px"><b>Suspension reason</b><br>' + esc(a.suspensionReason) + "</div>";
    h += "</div>";

    h += '<div class="pa-card"><h4>Pharmacist</h4><div class="pa-kv">' +
      row("Full name", a.pharmacistName) + row("Email", a.email) + row("Phone", a.phone) +
      row("Professional registration no.", a.professionalRegistrationNumber) + row("Qualification", a.professionalQualification) + "</div></div>";

    h += '<div class="pa-card"><h4>Pharmacy</h4><div class="pa-kv">' +
      row("Pharmacy name", a.pharmacyName) + row("Pharmacy phone", a.pharmacyPhone) + row("Pharmacy email", a.pharmacyEmail) +
      row("City / State", [a.city, a.state].filter(Boolean).join(", ")) + row("Address", a.pharmacyAddress, true) +
      row("Licence number", a.licenceNumber) + row("Issuing authority", a.issuingAuthority) +
      row("CAC registered", a.cacApplicable ? "Yes" : "No") + row("CAC number", a.cacRegistrationNumber) +
      row("Submitted", FXP.fmtDate(a.submittedAt)) + row("Shop ID", a.shopId) + "</div></div>";

    h += '<div class="pa-card" id="paDocsCard"><h4>Verification documents</h4>';
    if (extra.docs === null) h += "<small>Loading documents...</small>";
    else {
      var byType = {}; extra.docs.forEach(function (d) { byType[d._id] = d; });
      FXP.DOC_TYPES.forEach(function (t) {
        if (t.conditional === "cac" && a.cacApplicable !== true && !byType[t.type]) return;
        var d = byType[t.type];
        h += '<div class="pa-doc"><div><b>' + esc(t.title) + "</b>" +
          (d ? "<small>" + esc(d.originalName || "") + " - " + esc(FXP.fmtSize(d.size || 0)) + " - " + esc(shortDate(d.uploadedAt)) + "</small>"
             : '<span class="pa-missing">' + (t.required || (t.conditional && a.cacApplicable) ? "Not uploaded" : "Not provided") + "</span>") + "</div>" +
          (d ? '<button type="button" class="pa-btn sm" data-view="' + t.type + '">Review</button>' : "") + "</div>";
      });
    }
    h += '<div id="paDocMsg"></div></div>';

    h += '<div class="pa-card"><h4>Decision</h4>' + actionsHtml(a) + '<div id="paFormHost"></div><div id="paMsg" style="margin-top:12px"></div></div>';

    h += '<div class="pa-card"><h4>Application history</h4>';
    if (extra.history === null) h += "<small>Loading...</small>";
    else {
      var items = extra.history.slice().sort(function (x, y) { return ms(x.at) - ms(y.at); });
      h += '<ul class="pa-tl"><li><b>Application started</b><small>' + esc(FXP.fmtDate(a.createdAt)) + "</small></li>" +
        items.map(function (x) {
          return "<li><b>" + esc(ACTION_LABEL[x.action] || x.action) + "</b>" + (x.note ? esc(x.note) : "") + "<small>" + esc(FXP.fmtDate(x.at)) + "</small></li>";
        }).join("") + "</ul>";
    }
    h += "</div>";

    h += '<div class="pa-card"><h4>Internal notes <small style="text-transform:none;letter-spacing:0">(never shown to the applicant)</small></h4>';
    if (extra.notes === null) h += "<small>Loading...</small>";
    else if (!extra.notes.length) h += "<small>No internal notes yet.</small>";
    else {
      h += '<ul class="pa-tl">' + extra.notes.slice().sort(function (x, y) { return ms(x.at) - ms(y.at); }).map(function (x) {
        return "<li><b>" + esc(ACTION_LABEL[x.action] || "Note") + "</b>" + esc(x.note) + "<small>" + esc(x.byEmail || "") + " - " + esc(FXP.fmtDate(x.at)) + "</small></li>";
      }).join("") + "</ul>";
    }
    if (a.status !== "draft") {
      h += '<div class="pa-form" style="margin-top:14px"><label for="paNoteOnly">Add an internal note</label><textarea id="paNoteOnly" maxlength="1000" placeholder="Visible to staff only"></textarea>' +
        '<div><button type="button" class="pa-btn sm" id="paNoteBtn">Save note</button></div></div>';
    }
    h += "</div>";
    if (extra.error) h += '<div class="pa-err">' + esc(extra.error) + "</div>";

    $("paBody").innerHTML = h;
    wireDetail(a);
    if (openForm) showForm(openForm, a, keep);
  }

  function val(id) { var e = $(id); return e ? e.value : ""; }

  function actionsHtml(a) {
    var s = a.status, b = [];
    if (s === "pending") b.push(["start_review", "Start review", ""]);
    if (s === "pending" || s === "under_review") {
      b.push(["approve", "Approve", "go"], ["request_info", "Request more information", "warn"], ["reject", "Reject", "bad"]);
    }
    if (s === "approved") b.push(["suspend", "Suspend pharmacy", "bad"]);
    if (s === "suspended") b.push(["reactivate", "Reactivate pharmacy", "go"]);
    if (!b.length) {
      var why = { draft: "The applicant has not submitted yet.", information_required: "Waiting for the applicant to reply.", rejected: "This application was rejected." }[s] || "";
      return "<small>" + esc(why) + "</small>";
    }
    return '<div class="pa-actions">' + b.map(function (x) {
      return '<button type="button" class="pa-btn ' + x[2] + '" data-act="' + x[0] + '">' + esc(x[1]) + "</button>";
    }).join("") + "</div>";
  }

  function wireDetail(a) {
    var body = $("paBody");
    body.onclick = function (e) {
      var t = e.target;
      var v = t.getAttribute && t.getAttribute("data-view");
      if (v) {
        FXP.openDocument(a._id, v).catch(function (err) {
          $("paDocMsg").innerHTML = '<div class="pa-err" style="margin-top:10px">' + esc(FXP.friendlyError(err)) + "</div>";
        });
        return;
      }
      var act = t.getAttribute && t.getAttribute("data-act");
      if (act) {
        if (act === "start_review") { send(a, act, {}); return; }
        showForm(act, a, {});
      }
    };
    var nb = $("paNoteBtn");
    if (nb) nb.onclick = function () {
      var text = val("paNoteOnly").trim();
      if (text.length < 2) { say("err", "Please write a note first."); return; }
      send(a, "add_note", { notes: text });
    };
  }

  var FORMS = {
    approve: { title: "Approve this pharmacy?", help: "This creates the pharmacy shop and gives the pharmacist their pharmacy role. The applicant is notified.", btn: "Confirm approval", cls: "go" },
    reject: { title: "Reject this application", field: "reason", label: "Reason for rejection (the applicant will see this)", btn: "Confirm rejection", cls: "bad" },
    request_info: { title: "Request more information", field: "message", label: "What do you need? (the applicant will see this)", btn: "Send request", cls: "warn" },
    suspend: { title: "Suspend this pharmacy", field: "reason", label: "Reason for suspension (the pharmacist will see this)", btn: "Confirm suspension", cls: "bad" },
    reactivate: { title: "Reactivate this pharmacy?", help: "The pharmacist regains their pharmacy role.", btn: "Confirm reactivation", cls: "go" }
  };

  function showForm(act, a, keep) {
    var f = FORMS[act];
    if (!f) return;
    var host = $("paFormHost");
    if (!host) return;
    var h = '<div class="pa-form" id="paForm" data-action="' + act + '"><b>' + esc(f.title) + "</b>";
    if (f.help) h += "<small>" + esc(f.help) + "</small>";
    if (f.field) {
      var id = f.field === "reason" ? "paReason" : "paMessage";
      h += '<label for="' + id + '">' + esc(f.label) + '</label><textarea id="' + id + '" maxlength="' + (f.field === "reason" ? 500 : 1000) + '">' + esc(keep[f.field] || "") + "</textarea>";
    }
    h += '<label for="paNotes">Internal note <span style="font-weight:500">(optional, staff only)</span></label><textarea id="paNotes" maxlength="1000">' + esc(keep.notes || "") + "</textarea>" +
      '<div class="pa-actions"><button type="button" class="pa-btn ' + f.cls + '" id="paConfirm">' + esc(f.btn) + '</button><button type="button" class="pa-btn" id="paCancel">Cancel</button></div></div>';
    host.innerHTML = h;
    $("paCancel").onclick = function () { host.innerHTML = ""; };
    $("paConfirm").onclick = function () {
      var payload = { notes: val("paNotes").trim() };
      if (f.field === "reason") payload.reason = val("paReason").trim();
      if (f.field === "message") payload.message = val("paMessage").trim();
      if (f.field && (payload.reason || payload.message || "").length < 5) {
        say("err", "Please write at least a short explanation (5 characters or more).");
        return;
      }
      send(a, act, payload);
    };
    host.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function say(kind, text) {
    var m = $("paMsg");
    if (m) m.innerHTML = '<div class="pa-' + (kind === "ok" ? "ok" : "err") + '">' + esc(text) + "</div>";
  }

  function toast(text) {
    var t = document.createElement("div");
    t.className = "pa-toast"; t.textContent = text;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 3200);
  }

  function send(a, action, extraBody) {
    if (busy) return;
    busy = true;
    var btns = document.querySelectorAll("#paBody button");
    Array.prototype.forEach.call(btns, function (b) { b.disabled = true; });
    var body = { id: a._id, action: action };
    Object.keys(extraBody).forEach(function (k) { body[k] = extraBody[k]; });
    FXP.api("/pharmacy/review", body).then(function () {
      toast(action === "add_note" ? "Note saved" : "Done: " + (ACTION_LABEL[action] || action));
      extra.docs = extra.history = extra.notes = null;
      var host = $("paFormHost"); if (host) host.innerHTML = "";
      loadExtra(a._id);
    }).catch(function (e) {
      say("err", FXP.friendlyError(e));
      Array.prototype.forEach.call(btns, function (b) { b.disabled = false; });
    }).then(function () { busy = false; });
  }
})();
