/* FX PHARMARKET - Pharmacy registration (pharmacy-register.html)
   Order of events when the applicant taps SUBMIT:
   1. create the Firebase account (skipped if already signed in with that email)
   2. save the user record as "pharmacy_pending"  (never an approved role)
   3. save the application as a DRAFT
   4. upload each document to the private R2 vault through the Worker
   5. ask the Worker to check the documents and move the draft to "pending"
   The success screen is shown ONLY after step 5 succeeds.
   Needs firebase.js (globals: auth, db) and pharmacy-common.js (FXP). */
(function () {
  "use strict";

  var STATES = ["Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno", "Cross River", "Delta",
    "Ebonyi", "Edo", "Ekiti", "Enugu", "FCT Abuja", "Gombe", "Imo", "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi",
    "Kwara", "Lagos", "Nasarawa", "Niger", "Ogun", "Ondo", "Osun", "Oyo", "Plateau", "Rivers", "Sokoto", "Taraba", "Yobe", "Zamfara"];

  var $ = function (id) { return document.getElementById(id); };
  var form = $("regForm");
  if (!form) return;

  var step = 1;
  var LAST = 4;
  var files = {};      // docType -> File chosen in this session
  var existing = {};   // docType -> true if already stored (resumed draft)
  var busy = false;
  var appIdText = "";

  FXP.initMenu();

  /* ---------- set-up ---------- */
  var stateSel = $("state");
  stateSel.innerHTML = '<option value="">Select state</option>' + STATES.map(function (s) {
    return "<option>" + s + "</option>";
  }).join("");

  Array.prototype.forEach.call(document.querySelectorAll("[data-toggle]"), function (b) {
    b.addEventListener("click", function () {
      var inp = $(b.getAttribute("data-toggle"));
      var show = inp.type === "password";
      inp.type = show ? "text" : "password";
      b.textContent = show ? "Hide" : "Show";
    });
  });

  $("cacApplicable").addEventListener("change", function () {
    $("cacWrap").hidden = !this.checked;
    renderDocs();
  });

  function val(id) { return String($(id).value || "").trim(); }

  /* ---------- field validation ---------- */
  function setErr(id, msg) {
    var f = $(id).closest(".field");
    if (!f) return;
    f.classList.toggle("invalid", !!msg);
    var m = f.querySelector(".msg");
    if (m && msg) m.textContent = msg;
  }

  function needText(id, label, min) {
    var ok = val(id).length >= (min || 2);
    setErr(id, ok ? "" : "Please enter " + label + ".");
    return ok;
  }

  function accountReady() {
    var u = auth.currentUser;
    return !!(u && !u.isAnonymous && u.email && u.email.toLowerCase() === val("email").toLowerCase());
  }

  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v); }
  function validPhone(v) { var d = v.replace(/[^\d]/g, ""); return /^[+\d][\d\s()-]*$/.test(v) && d.length >= 7 && d.length <= 15; }

  function validateStep(n) {
    var ok = true;
    function chk(r) { if (!r) ok = false; }
    if (n === 1) {
      chk(needText("fullName", "your full name", 3));
      var e = val("email");
      var eok = validEmail(e); setErr("email", eok ? "" : "Please enter a valid email address."); chk(eok);
      var p = val("phone");
      var pok = validPhone(p); setErr("phone", pok ? "" : "Please enter a valid phone number."); chk(pok);
      if (!accountReady()) {
        var pw = $("password").value;
        var pwok = pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);
        setErr("password", pwok ? "" : "Use at least 8 characters, with letters and numbers."); chk(pwok);
        var cok = pw === $("confirmPassword").value && $("confirmPassword").value.length > 0;
        setErr("confirmPassword", cok ? "" : "The passwords do not match."); chk(cok);
      } else {
        setErr("password", ""); setErr("confirmPassword", "");
      }
      chk(needText("profRegNo", "your professional registration number", 3));
    }
    if (n === 2) {
      chk(needText("pharmacyName", "the pharmacy name", 3));
      var pp = val("pharmacyPhone"); var ppok = validPhone(pp);
      setErr("pharmacyPhone", ppok ? "" : "Please enter a valid pharmacy phone number."); chk(ppok);
      var pe = val("pharmacyEmail"); var peok = validEmail(pe);
      setErr("pharmacyEmail", peok ? "" : "Please enter a valid pharmacy email."); chk(peok);
      chk(needText("pharmacyAddress", "the full pharmacy address", 8));
      chk(needText("city", "the city", 2));
      var sok = val("state") !== ""; setErr("state", sok ? "" : "Please select the state."); chk(sok);
      chk(needText("licenceNumber", "the pharmacy licence number", 3));
      chk(needText("issuingAuthority", "the issuing authority", 2));
      if ($("cacApplicable").checked) chk(needText("cacNumber", "the CAC registration number", 3));
    }
    if (n === 3) {
      var missing = FXP.DOC_TYPES.filter(function (d) { return isRequired(d) && !files[d.type] && !existing[d.type]; });
      FXP.DOC_TYPES.forEach(function (d) {
        var card = document.querySelector('.doc[data-type="' + d.type + '"]');
        if (!card) return;
        var miss = missing.indexOf(d) !== -1;
        card.classList.toggle("bad", miss);
        if (miss) card.querySelector(".doc-err").textContent = "This document is required.";
      });
      if (missing.length) {
        ok = false;
        showAlert("err", "Please add the required documents before continuing.");
      }
    }
    if (n === 4) {
      var dok = $("declaration").checked;
      $("declField").classList.toggle("invalid", !dok);
      chk(dok);
    }
    if (!ok && n !== 3) {
      showAlert("err", "Please correct the highlighted fields.");
      var first = document.querySelector('.panel.show .field.invalid');
      if (first) first.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    return ok;
  }

  Array.prototype.forEach.call(form.querySelectorAll("input,select,textarea"), function (el) {
    el.addEventListener("input", function () {
      var f = el.closest(".field");
      if (f && f.classList.contains("invalid")) f.classList.remove("invalid");
    });
  });

  /* ---------- alerts ---------- */
  function showAlert(kind, text) {
    var a = $("formAlert");
    a.className = "alert show " + kind;
    a.textContent = text;
  }
  function clearAlert() { var a = $("formAlert"); a.className = "alert"; a.textContent = ""; }

  /* ---------- step navigation ---------- */
  function goStep(n, quiet) {
    step = n;
    Array.prototype.forEach.call(document.querySelectorAll(".panel"), function (p) {
      p.classList.toggle("show", Number(p.getAttribute("data-panel")) === n);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".step"), function (s) {
      var k = Number(s.getAttribute("data-step"));
      s.classList.toggle("active", k === n);
      s.classList.toggle("done", k < n);
      s.querySelector(".dot").innerHTML = k < n ? '<svg class="ico"><use href="#i-check"/></svg>' : String(k);
    });
    $("btnBack").hidden = n === 1;
    $("btnNext").hidden = n === LAST;
    $("btnSubmit").hidden = n !== LAST;
    if (n === 3) renderDocs();
    if (n === 4) renderSummary();
    clearAlert();
    if (!quiet) {
      var top = $("apply");
      if (top) top.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  $("btnNext").addEventListener("click", function () { if (validateStep(step)) goStep(step + 1); });
  $("btnBack").addEventListener("click", function () { if (step > 1) goStep(step - 1); });

  /* ---------- documents ---------- */
  function isRequired(d) {
    if (d.conditional === "cac") return $("cacApplicable").checked;
    return d.required;
  }

  function renderDocs() {
    var list = $("docList");
    var html = "";
    FXP.DOC_TYPES.forEach(function (d) {
      if (d.conditional === "cac" && !$("cacApplicable").checked) return;
      var req = isRequired(d);
      var f = files[d.type];
      var has = !!f || existing[d.type];
      html += '<div class="doc' + (has ? " has" : "") + '" data-type="' + d.type + '">' +
        '<div class="doc-top"><div><h4>' + FXP.esc(d.title) + '<span class="tag ' + (req ? "req" : "optn") + '">' + (req ? "Required" : "Optional") + '</span></h4>' +
        '<p>' + FXP.esc(d.hint) + '</p></div>' +
        '<div><label class="btn btn-light btn-sm" style="cursor:pointer">' + (has ? "Replace file" : "Choose file") +
        '<input type="file" class="sr" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" data-type="' + d.type + '"></label></div></div>' +
        '<div class="doc-file"><svg class="ico"><use href="#i-doc"/></svg><b>' +
        (f ? FXP.esc(f.name) : "Already uploaded to your secure vault") + '</b><small>' + (f ? FXP.fmtSize(f.size) : "") + '</small>' +
        (f ? '<button type="button" class="linkbtn" data-remove="' + d.type + '">Remove</button>' : "") + '</div>' +
        '<div class="doc-err"></div>' +
        '<div class="bar"><i></i></div></div>';
    });
    list.innerHTML = html;
  }

  $("docList").addEventListener("change", function (e) {
    var inp = e.target;
    if (!inp.matches('input[type="file"]')) return;
    var type = inp.getAttribute("data-type");
    var file = inp.files && inp.files[0];
    var card = inp.closest(".doc");
    if (!file) return;
    var err = FXP.validateFile(file);
    if (err) {
      card.classList.remove("has");
      card.classList.add("bad");
      card.querySelector(".doc-err").textContent = err;
      inp.value = "";
      return;
    }
    files[type] = file;
    clearAlert();
    renderDocs();
  });

  $("docList").addEventListener("click", function (e) {
    var t = e.target.getAttribute && e.target.getAttribute("data-remove");
    if (!t) return;
    delete files[t];
    renderDocs();
  });

  /* ---------- summary ---------- */
  function renderSummary() {
    var rows = [
      ["Pharmacist", val("fullName")], ["Email", val("email")], ["Phone", val("phone")],
      ["Registration no.", val("profRegNo")], ["Pharmacy", val("pharmacyName")],
      ["Location", val("city") + ", " + val("state")], ["Licence no.", val("licenceNumber")],
      ["Issuing authority", val("issuingAuthority")]
    ];
    if ($("cacApplicable").checked) rows.push(["CAC number", val("cacNumber")]);
    var docs = FXP.DOC_TYPES.filter(function (d) { return files[d.type] || existing[d.type]; })
      .map(function (d) { return d.title; }).join(", ");
    rows.push(["Documents", docs || "None"]);
    $("summary").innerHTML = rows.map(function (r) {
      return "<div><span class=\"k\">" + FXP.esc(r[0]) + "</span><b>" + FXP.esc(r[1]) + "</b></div>";
    }).join("");
  }

  /* ---------- overlay ---------- */
  function overlay(on, title, text, pct) {
    $("overlay").classList.toggle("show", on);
    if (title) $("ovTitle").textContent = title;
    if (text != null) $("ovText").textContent = text;
    if (pct != null) $("ovBar").style.width = pct + "%";
  }

  function newApplicationId() {
    var d = new Date();
    var ymd = String(d.getFullYear()).slice(2) + ("0" + (d.getMonth() + 1)).slice(-2) + ("0" + d.getDate()).slice(-2);
    var chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", r = "";
    var a = crypto.getRandomValues(new Uint8Array(5));
    for (var i = 0; i < 5; i++) r += chars[a[i] % chars.length];
    return "FXP-" + ymd + "-" + r;
  }

  /* ---------- submit ---------- */
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (busy) return;
    // check every step again so nothing can be skipped
    for (var n = 1; n <= 4; n++) {
      if (!validateStep(n)) { goStep(n); validateStep(n); return; }
    }
    submitAll();
  });

  function submitAll() {
    busy = true;
    $("btnSubmit").disabled = true;
    clearAlert();
    overlay(true, "Submitting your application", "Preparing your secure account...", 3);

    var email = val("email").toLowerCase();
    var uid = null;

    var p = Promise.resolve();

    // 1. account
    p = p.then(function () {
      if (accountReady()) return auth.currentUser;
      overlay(true, null, "Creating your secure account...", 8);
      return auth.createUserWithEmailAndPassword(email, $("password").value).then(function (c) {
        return c.user.updateProfile({ displayName: val("fullName") }).catch(function () { }).then(function () { return c.user; });
      });
    });

    // 2. user record (pending, never approved)
    p = p.then(function (user) {
      uid = user.uid;
      overlay(true, null, "Saving your profile...", 14);
      var ref = db.collection("users").doc(uid);
      return ref.get().then(function (s) {
        if (s.exists) {
          var r = s.data().role;
          if (r !== "pharmacy_pending") {
            throw Object.assign(new Error("This email already belongs to a different type of account. Please use another email address for your pharmacy."), { code: "wrong_account" });
          }
          return;
        }
        return ref.set({
          email: email, name: val("fullName"), phone: val("phone"),
          role: "pharmacy_pending", accountType: "pharmacy",
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      });
    });

    // 3. application draft
    p = p.then(function () {
      overlay(true, null, "Saving your application...", 20);
      var ref = db.collection("pharmacyApplications").doc(uid);
      return ref.get().then(function (s) {
        var old = s.exists ? s.data() : null;
        if (old && old.status !== "draft") {
          throw Object.assign(new Error("You have already submitted an application. Please sign in to your status page to follow it."), { code: "already_submitted" });
        }
        appIdText = (old && old.applicationId) || newApplicationId();
        var data = {
          applicationId: appIdText, applicantUid: uid,
          pharmacistName: val("fullName"), email: email, phone: val("phone"),
          professionalRegistrationNumber: val("profRegNo"), professionalQualification: val("qualification"),
          pharmacyName: val("pharmacyName"), pharmacyPhone: val("pharmacyPhone"), pharmacyEmail: val("pharmacyEmail").toLowerCase(),
          pharmacyAddress: val("pharmacyAddress"), city: val("city"), state: val("state"),
          licenceNumber: val("licenceNumber"), issuingAuthority: val("issuingAuthority"),
          cacApplicable: $("cacApplicable").checked, cacRegistrationNumber: $("cacApplicable").checked ? val("cacNumber") : "",
          status: "draft", updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        if (!old) data.createdAt = firebase.firestore.FieldValue.serverTimestamp();
        return ref.set(data, { merge: true });
      });
    });

    // 4. uploads (one after another, with progress)
    p = p.then(function () {
      var list = FXP.DOC_TYPES.filter(function (d) { return files[d.type]; });
      var total = list.length, done = 0;
      return list.reduce(function (chain, d) {
        return chain.then(function () {
          var f = files[d.type];
          return FXP.upload(uid, d.type, f, function (pct) {
            var overall = 24 + Math.round(((done + pct / 100) / Math.max(total, 1)) * 60);
            overlay(true, "Uploading documents", d.title + " - " + pct + "%", overall);
          }).then(function () {
            done++;
            delete files[d.type];       // stored safely: never upload the same file twice
            existing[d.type] = true;
          });
        });
      }, Promise.resolve());
    });

    // 5. final check by the server, then pending
    p = p.then(function () {
      overlay(true, "Verifying your documents", "Almost done...", 92);
      return FXP.api("/pharmacy/submit", { id: uid });
    });

    p.then(function () {
      overlay(false);
      showDone();
    }).catch(function (e) {
      overlay(false);
      var msg = FXP.friendlyError(e);
      if (e && e.code === "missing_documents" && e.missing && e.missing.length) {
        msg += " Missing: " + e.missing.join(", ") + ".";
        e.missing.forEach(function (t) { delete existing[t]; });
        goStep(3);
      }
      showAlert("err", msg + (uid ? " Your progress is saved, so you can tap submit again to retry." : ""));
    }).then(function () {
      busy = false;
      $("btnSubmit").disabled = false;
    });
  }

  function showDone() {
    form.hidden = true;
    $("stepper").hidden = true;
    $("resume").hidden = true;
    clearAlert();
    $("doneId").textContent = "Application ID: " + appIdText;
    $("doneBox").hidden = false;
    $("apply").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /* ---------- continue an unfinished (draft) application ---------- */
  $("rGo").addEventListener("click", function () {
    var m = $("rMsg");
    function say(kind, text) { m.className = "alert show " + kind; m.textContent = text; }
    var e = String($("rEmail").value || "").trim(), pw = $("rPass").value;
    if (!validEmail(e) || !pw) { say("err", "Enter the email and password you registered with."); return; }
    var btn = $("rGo"); btn.disabled = true; say("info", "Signing in...");
    auth.signInWithEmailAndPassword(e, pw).then(function (c) {
      var uid = c.user.uid;
      return db.collection("pharmacyApplications").doc(uid).get().then(function (s) {
        if (!s.exists) {
          return auth.signOut().then(function () {
            say("err", "No pharmacy application was found for this account. Please start a new application below with a different email.");
          });
        }
        var a = s.data();
        if (a.status !== "draft") { window.location.href = "pharmacy-status.html"; return; }
        fillFrom(a);
        return db.collection("pharmacyApplications").doc(uid).collection("documents").get().then(function (q) {
          q.forEach(function (d) { existing[d.id] = true; });
          say("ok", "Welcome back. Your details are loaded. Please check them and add any missing documents.");
          $("resume").open = false;
          goStep(3);
        });
      });
    }).catch(function (err) {
      say("err", FXP.friendlyError(err));
    }).then(function () { btn.disabled = false; });
  });

  function fillFrom(a) {
    var map = {
      fullName: "pharmacistName", email: "email", phone: "phone", profRegNo: "professionalRegistrationNumber",
      qualification: "professionalQualification", pharmacyName: "pharmacyName", pharmacyPhone: "pharmacyPhone",
      pharmacyEmail: "pharmacyEmail", pharmacyAddress: "pharmacyAddress", city: "city", state: "state",
      licenceNumber: "licenceNumber", issuingAuthority: "issuingAuthority", cacNumber: "cacRegistrationNumber"
    };
    Object.keys(map).forEach(function (id) { if (a[map[id]] != null) $(id).value = a[map[id]]; });
    $("cacApplicable").checked = a.cacApplicable === true;
    $("cacWrap").hidden = !$("cacApplicable").checked;
    appIdText = a.applicationId || "";
    Array.prototype.forEach.call(document.querySelectorAll("[data-pw]"), function (el) { el.hidden = true; });
    $("email").readOnly = true;
  }

  goStep(1, true);
})();
