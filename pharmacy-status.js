/* FX PHARMARKET - Pharmacy application status (pharmacy-status.html)
   The applicant signs in, sees where the application stands, reads feedback,
   opens their own documents, and (only when more information is required)
   uploads extra files and resubmits.
   Needs firebase.js (globals: auth, db) and pharmacy-common.js (FXP). */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  FXP.initMenu();

  var current = null; // { uid, app }
  var rfiles = {};    // files chosen for the "more information" response

  var COPY = {
    draft: {
      title: "Application not finished",
      text: "Your application has been started but not submitted yet.",
      steps: ["Open the registration page and tap \"Continue my application\".", "Add any missing documents.", "Submit your application for review."]
    },
    pending: {
      title: "Application received",
      text: "Your application has been received and is awaiting review.",
      steps: ["No action is needed from you right now.", "Our verification team will begin reviewing your documents.", "Check this page for updates."]
    },
    under_review: {
      title: "Under review",
      text: "Our verification team is currently reviewing your application.",
      steps: ["Please keep your phone and email available.", "We may ask for additional information.", "You will be notified here when a decision is made."]
    },
    approved: {
      title: "Welcome to FX PHARMARKET",
      text: "Congratulations! Your pharmacy has been approved to join FX PHARMARKET.",
      steps: ["Your pharmacy profile has been created.", "Your shop dashboard for adding products and managing orders is being prepared and will be available to you soon.", "Keep this page: it will link to your shop when it opens."]
    },
    rejected: {
      title: "Action needed",
      text: "Your application requires attention. Please review the feedback provided.",
      steps: ["Read the feedback shown above.", "Contact FX PHARMARKET support if you would like to discuss the decision."]
    },
    information_required: {
      title: "More information needed",
      text: "Additional information is required before your application can proceed.",
      steps: ["Read what we have asked for above.", "Add your reply and any new documents below.", "Tap \"Send to verification team\". Your application returns to review."]
    },
    suspended: {
      title: "Pharmacy suspended",
      text: "Your pharmacy account is currently suspended.",
      steps: ["Read the reason shown above.", "Contact FX PHARMARKET support to resolve this."]
    }
  };

  var ACTION_LABEL = {
    submitted: "Application submitted", resubmitted: "Information sent for review", start_review: "Review started",
    approve: "Approved", reject: "Needs your attention", request_info: "More information requested",
    suspend: "Suspended", reactivate: "Reactivated"
  };

  function show(which) {
    ["vLoading", "vSignin", "vNone", "vApp"].forEach(function (id) { $(id).hidden = id !== which; });
  }

  function alertBox(id, kind, text) {
    var a = $(id);
    a.className = text ? "alert show " + kind : "alert";
    a.textContent = text || "";
  }

  /* ---------- sign in ---------- */
  $("siForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var email = String($("siEmail").value || "").trim(), pw = $("siPass").value;
    if (!email || !pw) { alertBox("siAlert", "err", "Enter your email and password."); return; }
    var b = $("siBtn"); b.disabled = true; alertBox("siAlert", "info", "Signing in...");
    auth.signInWithEmailAndPassword(email, pw).then(function () {
      alertBox("siAlert", "", "");
    }).catch(function (err) {
      alertBox("siAlert", "err", FXP.friendlyError(err));
    }).then(function () { b.disabled = false; });
  });

  $("siForgot").addEventListener("click", function () {
    var email = String($("siEmail").value || "").trim();
    if (!email) { alertBox("siAlert", "err", "Type your email above first, then tap Forgot password."); return; }
    auth.sendPasswordResetEmail(email).then(function () {
      alertBox("siAlert", "ok", "If an account exists for that email, a reset link has been sent.");
    }).catch(function (err) { alertBox("siAlert", "err", FXP.friendlyError(err)); });
  });

  $("signOutLink").addEventListener("click", function (e) {
    e.preventDefault();
    auth.signOut();
  });

  auth.onAuthStateChanged(function (user) {
    if (!user || user.isAnonymous) {
      $("signOutLink").hidden = true;
      current = null;
      show("vSignin");
      return;
    }
    $("signOutLink").hidden = false;
    show("vLoading");
    load(user);
  });

  /* ---------- load + render ---------- */
  function load(user) {
    var uid = user.uid;
    var ref = db.collection("pharmacyApplications").doc(uid);
    ref.get().then(function (s) {
      if (!s.exists) { show("vNone"); return; }
      var app = s.data();
      current = { uid: uid, app: app };
      renderMain(app);
      show("vApp");
      loadHistory(ref, app);
      loadDocs(ref, uid);
      loadMessages(uid);
    }).catch(function (e) {
      show("vSignin");
      alertBox("siAlert", "err", FXP.friendlyError(e));
    });
  }

  function renderMain(a) {
    var st = a.status || "draft";
    var c = COPY[st] || COPY.pending;
    var badge = $("stBadge");
    badge.className = "badge b-" + st;
    badge.textContent = st.replace(/_/g, " ");
    $("stId").textContent = a.applicationId ? "Application ID: " + a.applicationId : "";
    $("stTitle").textContent = c.title;
    $("stText").textContent = c.text;

    var note = "", head = "";
    if (st === "rejected" && a.rejectionReason) { head = "Feedback from our team"; note = a.rejectionReason; }
    if (st === "information_required" && a.infoRequest) { head = "What we need from you"; note = a.infoRequest; }
    if (st === "suspended" && a.suspensionReason) { head = "Reason"; note = a.suspensionReason; }
    $("stNote").hidden = !note;
    $("stNoteHead").textContent = head;
    $("stNoteBody").textContent = note;

    $("stSteps").innerHTML = c.steps.map(function (t) {
      return '<li><svg class="ico"><use href="#i-check"/></svg><span>' + FXP.esc(t) + "</span></li>";
    }).join("");

    if (st === "draft") {
      $("stSteps").innerHTML += '<li><svg class="ico"><use href="#i-info"/></svg><span><a href="pharmacy-register.html">Open the registration page</a></span></li>';
    }

    var rows = [
      ["Pharmacist", a.pharmacistName], ["Pharmacy", a.pharmacyName], ["Phone", a.phone],
      ["Location", [a.city, a.state].filter(Boolean).join(", ")], ["Licence no.", a.licenceNumber],
      ["Submitted", FXP.fmtDate(a.submittedAt)]
    ];
    $("stSummary").innerHTML = rows.map(function (r) {
      return "<div><span class=\"k\">" + FXP.esc(r[0]) + "</span><b>" + FXP.esc(r[1] || "-") + "</b></div>";
    }).join("");

    $("respond").hidden = st !== "information_required";
    if (st === "information_required") { rfiles = {}; renderRespondDocs(a); $("respText").value = ""; }
    alertBox("appAlert", "", "");
  }

  function loadHistory(ref, app) {
    ref.collection("history").get().then(function (q) {
      var items = [];
      q.forEach(function (d) { items.push(d.data()); });
      items.sort(function (x, y) { return tms(x.at) - tms(y.at); });
      var html = '<li><b>Application started</b><small>' + FXP.esc(FXP.fmtDate(app.createdAt)) + "</small></li>";
      items.forEach(function (h) {
        html += "<li><b>" + FXP.esc(ACTION_LABEL[h.action] || h.action) + "</b>" +
          (h.note ? "<span>" + FXP.esc(h.note) + "</span><br>" : "") +
          "<small>" + FXP.esc(FXP.fmtDate(h.at)) + "</small></li>";
      });
      $("stTimeline").innerHTML = html;
    }).catch(function () {
      $("stTimeline").innerHTML = "<li><small>Progress details are not available right now.</small></li>";
    });
  }

  function tms(t) { return t && t.toMillis ? t.toMillis() : 0; }

  function loadDocs(ref, uid) {
    ref.collection("documents").get().then(function (q) {
      var byType = {};
      q.forEach(function (d) { byType[d.id] = d.data(); });
      var html = "";
      FXP.DOC_TYPES.forEach(function (d) {
        var x = byType[d.type];
        if (!x) return;
        html += '<div class="doc-row"><div><b>' + FXP.esc(d.title) + "</b><small>" + FXP.esc(x.originalName || "") +
          " - " + FXP.esc(FXP.fmtSize(x.size || 0)) + "</small></div>" +
          '<button class="btn btn-light btn-sm" type="button" data-view="' + d.type + '">View</button></div>';
      });
      $("stDocs").innerHTML = html || '<small style="color:var(--ink-soft)">No documents on file.</small>';
    }).catch(function () {
      $("stDocs").innerHTML = '<small style="color:var(--ink-soft)">Documents are not available right now.</small>';
    });
  }

  $("stDocs").addEventListener("click", function (e) {
    var t = e.target.getAttribute && e.target.getAttribute("data-view");
    if (!t || !current) return;
    FXP.openDocument(current.uid, t).catch(function (err) { alertBox("appAlert", "err", FXP.friendlyError(err)); });
  });

  function loadMessages(uid) {
    db.collection("notifications").where("uid", "==", uid).limit(10).get().then(function (q) {
      var items = [];
      q.forEach(function (d) { items.push(d.data()); });
      if (!items.length) return;
      items.sort(function (x, y) { return tms(y.createdAt) - tms(x.createdAt); });
      $("stMsgs").innerHTML = items.map(function (m) {
        return '<div class="msg-item"><b>' + FXP.esc(m.title) + "</b>" + FXP.esc(m.message) +
          "<br><small>" + FXP.esc(FXP.fmtDate(m.createdAt)) + "</small></div>";
      }).join("");
    }).catch(function () { /* messages are optional */ });
  }

  /* ---------- "more information required" response ---------- */
  function renderRespondDocs(a) {
    var html = "";
    FXP.DOC_TYPES.forEach(function (d) {
      if (d.conditional === "cac" && a.cacApplicable !== true) return;
      var f = rfiles[d.type];
      html += '<div class="doc' + (f ? " has" : "") + '" data-type="' + d.type + '">' +
        '<div class="doc-top"><div><h4>' + FXP.esc(d.title) + "</h4><p>" + FXP.esc(f ? "New file ready to send" : "Add a file only if you want to replace or add this document.") + "</p></div>" +
        '<div><label class="btn btn-light btn-sm" style="cursor:pointer">' + (f ? "Replace file" : "Choose file") +
        '<input type="file" class="sr" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" data-type="' + d.type + '"></label></div></div>' +
        '<div class="doc-file"><svg class="ico"><use href="#i-doc"/></svg><b>' + FXP.esc(f ? f.name : "") + "</b><small>" + FXP.esc(f ? FXP.fmtSize(f.size) : "") + "</small>" +
        (f ? '<button type="button" class="linkbtn" data-remove="' + d.type + '">Remove</button>' : "") + "</div>" +
        '<div class="doc-err"></div><div class="bar"><i></i></div></div>';
    });
    $("respDocs").innerHTML = html;
  }

  $("respDocs").addEventListener("change", function (e) {
    var inp = e.target;
    if (!inp.matches('input[type="file"]')) return;
    var file = inp.files && inp.files[0];
    var card = inp.closest(".doc");
    if (!file) return;
    var err = FXP.validateFile(file);
    if (err) {
      card.classList.add("bad"); card.classList.remove("has");
      card.querySelector(".doc-err").textContent = err;
      inp.value = "";
      return;
    }
    rfiles[inp.getAttribute("data-type")] = file;
    renderRespondDocs(current.app);
  });

  $("respDocs").addEventListener("click", function (e) {
    var t = e.target.getAttribute && e.target.getAttribute("data-remove");
    if (!t) return;
    delete rfiles[t];
    renderRespondDocs(current.app);
  });

  $("respSend").addEventListener("click", function () {
    if (!current) return;
    var btn = $("respSend");
    var text = String($("respText").value || "").trim();
    var types = Object.keys(rfiles);
    if (!text && !types.length) { alertBox("appAlert", "err", "Please write a reply or add at least one document."); return; }
    btn.disabled = true;
    alertBox("appAlert", "info", "Sending...");
    var uid = current.uid;

    types.reduce(function (chain, type) {
      return chain.then(function () {
        var card = document.querySelector('#respDocs .doc[data-type="' + type + '"]');
        var bar = card && card.querySelector(".bar"), fill = bar && bar.querySelector("i");
        if (bar) bar.classList.add("on");
        return FXP.upload(uid, type, rfiles[type], function (p) { if (fill) fill.style.width = p + "%"; });
      });
    }, Promise.resolve()).then(function () {
      return FXP.api("/pharmacy/submit", { id: uid, response: text });
    }).then(function () {
      rfiles = {};
      alertBox("appAlert", "ok", "Thank you. Your information was sent to our verification team.");
      return db.collection("pharmacyApplications").doc(uid).get().then(function (s) {
        current.app = s.data();
        renderMain(current.app);
        alertBox("appAlert", "ok", "Thank you. Your information was sent to our verification team.");
        loadHistory(db.collection("pharmacyApplications").doc(uid), current.app);
        loadDocs(db.collection("pharmacyApplications").doc(uid), uid);
      });
    }).catch(function (e) {
      alertBox("appAlert", "err", FXP.friendlyError(e));
    }).then(function () { btn.disabled = false; });
  });
})();
