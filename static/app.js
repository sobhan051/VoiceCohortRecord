// app.js – Full client‑side logic with non‑blocking anomaly warnings

let mediaRecorder;
let audioChunks = [];
let recordingStates = {};
let activeRecordingSection = null;
// let audioContext = null;
// let analyserNode = null;
// let silenceDetectionActive = false;
// const SILENCE_THRESHOLD = 0.01;
// const SILENCE_DURATION_MS = 3500;
// let silenceStartTime = null;
let recordingStartTime = null;
const MIN_RECORDING_MS = 3000;

let sessionContext = {};           // { v_code: value } – current submission only (this is what gets submitted)
let crossFormContext = {};         // { v_code: value } – read-only parents from other forms (never submitted)
let sessionConfidence = {};        // { v_code: 0..1 } – AI confidence per field
let sessionConfidenceReasons = {}; // { v_code: reason } – why confidence is below 1
let sectionMetaMap = {};          // { section_key: { depends_on_vcode, depends_on_value, max_recording_seconds } }
// ponytail: per-section footer player + hard-limit state; one shared <audio> is enough
let sectionLimitTimers = {};      // { section_key: timeoutId }
let sectionTickers = {};          // { section_key: intervalId }
let sectionElapsed = {};          // { section_key: ms }
let limitHitBySection = {};       // { section_key: true } – stopped by cap, waits for send/discard
let playbackAudio = null;         // shared HTMLAudioElement for own-take preview
let playbackSection = null;
let playbackUrl = null;
let fieldWarnings = {};           // { v_code: [ { message, severity } ] }
let currentSubmissionId = null;   // set once a patient/submission is started
let questionRulesMap = {};        // { v_code: {logic, rules} } – question dependency rules (visibility_rules)
let lastAudioBySection = {};      // { section_key: Blob } – kept so a failed send can be retried without re-recording
let sectionProgressData = {};     // { section_key: { name_fa, total, answered } } – for the progress panel
let adminViewMode = false;
let adminSubmissionId = null;
let adminFormName = '';

document.addEventListener('DOMContentLoaded', async () => {
    const urlParams = new URLSearchParams(window.location.search);
    adminViewMode = urlParams.get('admin_view') === 'true';
    adminSubmissionId = urlParams.get('submission_id');
    // Render from the URL param ONLY. localStorage may hold a stale form id
    // from an older visit (it is never refreshed on reorder), which would
    // render a different form than the one the dashboard link pointed to.
    const selectedFormId = urlParams.get('form_id') || '';

    try {
        const url = selectedFormId ? `/get-form-structure?form_id=${selectedFormId}` : '/get-form-structure';
        const res = await fetch(url);
        const data = await res.json();

        if (data && data.form_name && data.sections) {
            adminFormName = data.form_name;
            updateProgressPanelTitle(adminFormName);
            renderForm(data.sections);
        } else {
            renderForm(Array.isArray(data) ? data : []);
        }
        updateQuestionVisibility();
    } catch (err) {
        console.error("Failed to load form structure:", err);
        document.getElementById('form-container').innerHTML =
            `<div class="bg-red-50 text-red-600 p-4 rounded-xl border border-red-200">خطا در دریافت اطلاعات از سرور. لطفا اتصال دیتابیس را بررسی کنید.</div>`;
    }

    if (adminViewMode && adminSubmissionId) {
        await loadAdminSubmissionData(adminSubmissionId);
    } else {
        autoStartFromSession();
    }
    maybeShowFormGuide();
});

// ---------- First-visit guided tour (localStorage only, per device) ----------
// ponytail: interactive tour over the real controls — no media files
function formGuideSeenKey() {
    const fid = new URLSearchParams(window.location.search).get('form_id') || 'default';
    return `vcr_seen_form_video_${fid}`;
}
function maybeShowFormGuide() {
    let seen = null;
    try { seen = localStorage.getItem(formGuideSeenKey()); } catch (e) {}
    if (seen) return;
    startFormTour(false);
}
function firstSectionKey() {
    const sect = document.querySelector('section[id^="sect-"]');
    return sect ? sect.id.replace('sect-', '') : null;
}
function formTourSteps() {
    const k = firstSectionKey();
    const steps = [];
    if (k) {
        steps.push({ selector: `#btn-${k}`, title: 'ضبط صدا', text: 'برای هر بخش روی «ثبت با صدا» بزنید، بعد سوال را کامل یا خلاصه بخوانید و جواب را بلند بگویید.' });
        steps.push({ selector: `#foot-record-${k}`, title: 'توقف و ضبط مجدد', text: 'همین دکمه پایین بخش هم ضبط را شروع و با «توقف» تمام می‌کند؛ بعد از توقف تبدیل به «ضبط مجدد» می‌شود. سقف زمانی هم کنار آن است.' });
        steps.push({ selector: `#foot-send-${k}`, title: 'گوش دادن و ارسال', text: 'بعد از توقف، نوار پخش همین‌جا ظاهر می‌شود — ضبط را گوش کنید، بعد «ارسال» بزنید تا هوش مصنوعی فرم را پر کند. با سطل‌آشغال هم می‌توانید ضبط را دور بیندازید.' });
    }
    // ponytail: volume meter only exists mid-recording, so its guidance lives
    // in the record step text above; these target always-visible UI instead.
    steps.push({ selector: '#progress-section-list', title: 'نوار پیگیری بخش‌ها', text: 'این فهرست نشان می‌دهد هر بخش چند سوال جواب داده شده؛ با زدن روی هر بخش مستقیم به همان‌جا می‌روید.', minWidth: 1025 });
    steps.push({ selector: '#panel-submit-btn', title: 'ثبت و ذخیره', text: 'با «ثبت و خروج» پیشرفت ذخیره می‌شود (پیش‌نویس) و وقتی همه بخش‌ها کامل شد، «ثبت نهایی» فعال می‌شود.', minWidth: 1025 });
    steps.push({ selector: '#progress-panel-toggle', title: 'پیشرفت و ثبت', text: 'پیشرفت بخش‌ها و دکمه ثبت نهایی پشت این دکمه است؛ بازش کنید تا بخش‌ها را ببینید و بین آن‌ها جابه‌جا شوید.', maxWidth: 1024 });
    return steps;
}
function startFormTour(manual) {
    if (typeof window.startTour !== 'function') return;
    const finish = () => { try { localStorage.setItem(formGuideSeenKey(), '1'); } catch (e) {} };
    if (!manual) {
        // Sections render async — wait for the first one before stepping.
        let tries = 0;
        const wait = setInterval(() => {
            tries++;
            if (firstSectionKey() || tries > 40) {
                clearInterval(wait);
                if (firstSectionKey()) window.startTour(formTourSteps(), finish);
                else finish();
            }
        }, 250);
    } else {
        if (firstSectionKey()) window.startTour(formTourSteps(), finish);
    }
}

function updateProgressPanelTitle(formName) {
    const titleEl = document.getElementById('progress-panel-title');
    if (titleEl) {
        titleEl.textContent = formName;
        titleEl.style.fontSize = '1.1rem';
        titleEl.style.fontWeight = '700';
        titleEl.style.color = '#1e40af';
    }
}

async function loadAdminSubmissionData(submissionId) {
    try {
        const res = await fetch(`/api/admin/submission/${submissionId}`);
        const data = await res.json();
        if (data.error) {
            showToast('خطا در بارگذاری اطلاعات: ' + data.error);
            return;
        }

        currentSubmissionId = submissionId;

        document.getElementById('pt-first').value = data.user?.first_name || '';
        document.getElementById('pt-last').value = data.user?.last_name || '';
        document.getElementById('pt-national').value = data.user?.national_code || '';
        document.getElementById('pt-phone').value = data.user?.phone_number || '';
        document.getElementById('patient-card').classList.remove('hidden');

        const userBadge = document.getElementById('patient-card-badge');
        if (userBadge) {
            userBadge.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg> مشاهده توسط مدیر`;
        }

        if (data.responses && data.responses.length > 0) {
            const answers = {};
            const confidence = {};
            data.responses.forEach(resp => {
                if (resp.extracted_value) {
                    answers[resp.v_code] = resp.extracted_value;
                }
                if (resp.ai_confidence) {
                    confidence[resp.v_code] = resp.ai_confidence;
                }
            });

            Object.entries(answers).forEach(([vcode, val]) => {
                if (val !== null && val !== undefined) sessionContext[vcode] = String(val);
            });
            Object.entries(confidence).forEach(([vcode, conf]) => {
                if (conf !== null && conf !== undefined) sessionConfidence[vcode] = conf;
            });

            applyAiResults(answers);
        }

        // Cross-form answers: parent fields that live in another form the
        // user already submitted. Required for visibility_rules /
        // deactive_options on the current form to evaluate against parents
        // recorded elsewhere (e.g. A4 gender in form 1 -> disable option 19
        // of K1 in form 2).
        if (data.cross_form_answers) {
            Object.entries(data.cross_form_answers).forEach(([vcode, val]) => {
                if (val === null || val === undefined || val === '') return;
                if (sessionContext[vcode] === undefined) {
                    sessionContext[vcode] = String(val);
                }
            });
        }

        updateQuestionVisibility();

        document.getElementById('status-badge').textContent = data.status === 'completed' ? 'تکمیل شده' : 'پیش‌نویس';

        makeFormReadOnly();
        setupAdminViewButtons();

        updateProgressPanel();
    } catch (err) {
        console.error('Failed to load admin submission data:', err);
        showToast('خطا در بارگذاری اطلاعات پاسخ‌ها');
    }
}

function makeFormReadOnly() {
    document.querySelectorAll('input[data-vcode], select[data-vcode], textarea[data-vcode]').forEach(input => {
        input.readOnly = true;
        input.disabled = true;
        input.classList.add('bg-gray-100');
    });
    document.querySelectorAll('section[id^="sect-"] button[id^="btn-"]').forEach(btn => {
        btn.style.display = 'none';
    });
    document.querySelectorAll('.sect-footer').forEach(el => { el.style.display = 'none'; });
}

function setupAdminViewButtons() {
    const submitBtn = document.getElementById('panel-submit-btn');
    if (!submitBtn) return;

    const footer = submitBtn.parentElement;
    footer.innerHTML = `
        <div class="flex flex-col gap-3 w-full">
            <button type="button" onclick="runAdminFormCheck()"
                    class="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-4 rounded-xl transition-all text-sm shadow-sm">
                <span class="flex items-center justify-center gap-2">
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
                    </svg>
                    بررسی فرم
                </span>
            </button>
            <button type="button" onclick="window.location.href='/dashboard?section=submissions'"
                    class="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold py-3 px-4 rounded-xl transition-all text-sm">
                <span class="flex items-center justify-center gap-2">
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 19l-7-7m0 0l7-7m-7 7h18"/>
                    </svg>
                    بازگشت به داشبورد
                </span>
            </button>
        </div>`;
}

async function runAdminFormCheck() {
    const footer = document.querySelector('#progress-panel .panel-footer');
    const btn = document.querySelector('#progress-panel .panel-footer button');
    if (!btn) return;

    const originalHTML = btn.innerHTML;
    btn.innerHTML = `<span class="flex items-center justify-center gap-2"><svg class="animate-spin h-5 w-5" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg> در حال بررسی...</span>`;
    btn.disabled = true;

    try {
        const res = await fetch('/check-final-anomalies', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                submission_id: currentSubmissionId,
                answers: sessionContext,
                confidence_reasons: sessionConfidenceReasons,
            })
        });
        const data = await res.json();
        const warnings = (!data.error && data.warnings) ? data.warnings : [];

        fieldWarnings = {};
        warnings.forEach(w => {
            if (!fieldWarnings[w.v_code]) fieldWarnings[w.v_code] = [];
            fieldWarnings[w.v_code].push({
                message: w.message,
                severity: w.severity || 'warning'
            });
        });

        applyFieldWarnings();
        updateSectionBadges();
        updateWarningPanel();

        if (warnings.length > 0) {
            const list = document.getElementById('warning-list');
            if (list) list.classList.add('active');
            showToast(`${warnings.length} مورد یافت شد`);
        } else {
            showToast('موردی یافت نشد - فرم صحیح است');
        }
    } catch (err) {
        console.error('Admin form check failed:', err);
        showToast('خطا در بررسی فرم');
    } finally {
        btn.innerHTML = originalHTML;
        btn.disabled = false;
    }
}

// Add this helper function at the top
function getBestAudioMimeType() {
    // Priority order with bitrate recommendations
    const mimeTypes = [
        { 
            mime: 'audio/webm', 
            label: 'webm',
            bitrate: 32000,  // 32 kbps - optimal for speech
            codec: 'opus'
        },
        { 
            mime: 'audio/mp4', 
            label: 'm4a',
            bitrate: 64000,  // 64 kbps for AAC
            codec: 'aac'
        },
        { 
            mime: 'audio/ogg', 
            label: 'ogg',
            bitrate: 64000,  // 64 kbps for Vorbis
            codec: 'vorbis'
        },
        { 
            mime: 'audio/wav', 
            label: 'wav',
            bitrate: null,   // Uncompressed
            codec: 'pcm'
        }
    ];
    
    for (const mt of mimeTypes) {
        if (MediaRecorder.isTypeSupported(mt.mime)) {
            console.log(`Using format: ${mt.mime} (${mt.codec} @ ${mt.bitrate ? mt.bitrate/1000 + 'kbps' : 'uncompressed'})`);
            return mt;
        }
    }
    
    // Fallback to browser default
    console.warn('No preferred format supported, using browser default');
    return { mime: '', label: 'default', bitrate: null, codec: 'unknown' };
}


// ---------- Session-based Patient / Submission gate ----------
function changePatient() {
    // Redirect to the dashboard to pick a different user
    window.location.href = '/dashboard';
}

async function autoStartFromSession() {
    const errEl = document.getElementById('pt-error');
    
    // Read user session from localStorage (set by dashboard on login)
    const saved = localStorage.getItem('vcr_user');
    if (!saved) {
        errEl.textContent = 'نشست کاربری یافت نشد. لطفاً ابتدا وارد شوید.';
        errEl.classList.remove('hidden');
        setTimeout(() => { window.location.href = '/login'; }, 3000);
        return;
    }

    let userData;
    try {
        userData = JSON.parse(saved);
    } catch {
        errEl.textContent = 'اطلاعات نشست نامعتبر است. لطفاً دوباره وارد شوید.';
        errEl.classList.remove('hidden');
        localStorage.removeItem('vcr_user');
        setTimeout(() => { window.location.href = '/login'; }, 3000);
        return;
    }

    // Pre-fill the patient card with user data
    document.getElementById('pt-first').value = userData.first_name || '';
    document.getElementById('pt-last').value = userData.last_name || '';
    document.getElementById('pt-national').value = userData.national_code || '';
    document.getElementById('pt-phone').value = userData.phone_number || '';
    
    // Show the patient card
    document.getElementById('patient-card').classList.remove('hidden');

    // Auto-start submission using the user_id from session
    try {
        const urlFormId = new URLSearchParams(window.location.search).get('form_id');
        const body = { user_id: userData.user_id };
        if (urlFormId) body.form_id = urlFormId;
        const res = await fetch('/start-submission', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json();
        if (data.error) {
            errEl.textContent = data.error;
            errEl.classList.remove('hidden');
            // Make the failure impossible to miss (e.g. form locked by the
            // sequence gate) and prevent the misleading "session not started"
            // alert on submit: toast + disabled final-submit button.
            showToast(data.error);
            const submitBtn = document.getElementById('panel-submit-btn');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.title = data.error;
            }
            return;
        }

        currentSubmissionId = data.submission_id;
        const name = data.user_name || 'بیمار';

        // Update badge text
        document.getElementById('patient-card-subtitle').textContent =
            `بیمار: ${name} — شروع شده در ${new Date().toLocaleDateString('fa-IR')}`;

        // Progressive resume: prefill any sections this patient already answered
        loadExistingProgress(data);
        updateProgressPanel();
    } catch (err) {
        console.error('start-submission failed:', err);
        errEl.textContent = 'ارتباط با سرور با مشکل مواجه شد.';
        errEl.classList.remove('hidden');
    }
}

// ---------- Progressive resume ----------
// Prefill answers saved on a previous visit. Section done-badges are synced
// strictly by updateProgressPanel -> updateSectionDoneBadges (all questions
// answered), NOT by "this section has any saved answer".
function loadExistingProgress(data) {
    const answers = data.answers || {};
    const confidence = data.confidence || {};
    const answeredSections = data.answered_sections || [];

    // Cross-form answers first (parents living in another form the user
    // already submitted) so section depends_on / question visibility_rules
    // referencing them evaluate — current-form answers are seeded after and
    // take precedence.
    if (data.cross_form_answers) {
        Object.entries(data.cross_form_answers).forEach(([vcode, val]) => {
            if (val === null || val === undefined || val === '') return;
            if (sessionContext[vcode] === undefined) {
                sessionContext[vcode] = String(val);
            }
        });
    }

    // Seed client state so the final submit includes prior answers untouched.
    Object.entries(answers).forEach(([vcode, val]) => {
        if (val !== null && val !== undefined) sessionContext[vcode] = String(val);
    });
    Object.entries(confidence).forEach(([vcode, conf]) => {
        if (conf !== null && conf !== undefined) sessionConfidence[vcode] = conf;
    });

    // Cross-form parents (read-only): a depends_on_vcode / visibility_rule
    // parent may live in another form the user filled previously. Kept
    // separate so the final submit still sends current-form answers only.
    crossFormContext = {};
    Object.entries(data.cross_form_answers || {}).forEach(([vcode, val]) => {
        if (val === null || val === undefined || val === '') return;
        if (sessionContext[vcode] === undefined) crossFormContext[vcode] = String(val);
    });

    // Reuse the AI-fill routine to populate the inputs from saved answers.
    if (Object.keys(answers).length > 0 || Object.keys(crossFormContext).length > 0) {
        applyAiResults(answers);
        updateQuestionVisibility();
    }

    if (answeredSections.length > 0) {
        document.getElementById('status-badge').textContent =
            `ادامه پرسشنامه (${answeredSections.length} بخش دارای پاسخ)`;
    }
}

// Visually flag a section whose questions are ALL answered.
function markSectionAnswered(sectionKey) {
    const sectionEl = document.getElementById(`sect-${sectionKey}`);
    if (!sectionEl) return;
    sectionEl.classList.add('section-answered');

    const badge = document.getElementById(`badge-${sectionKey}`);
    if (badge && !badge.classList.contains('active')) {
        badge.innerHTML = '<span class="inline-flex items-center gap-1"><svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7"/></svg> تکمیل شد</span>';
        badge.classList.add('section-done-badge');
    }
}

// Sync the "تکمیل شد" badges with the strict per-section progress counts —
// a section with ANY unanswered question must NOT show as done, even if the
// user partially filled it and clicked ثبت و خروج earlier. Called from
// updateProgressPanel so the badges stay truthful on every answer change.
function updateSectionDoneBadges() {
    document.querySelectorAll('section[id^="sect-"]').forEach(sectionEl => {
        const sectionKey = sectionEl.id.replace('sect-', '');
        const data = sectionProgressData[sectionKey];
        const complete = !!(data && data.total > 0 && data.answered >= data.total);
        const badge = document.getElementById(`badge-${sectionKey}`);
        if (complete) {
            markSectionAnswered(sectionKey);
        } else {
            sectionEl.classList.remove('section-answered');
            if (badge && badge.classList.contains('section-done-badge')) {
                badge.classList.remove('section-done-badge');
                badge.innerHTML = '';
            }
        }
    });
}

// ---------- Volume meter (recording indicator; stop lives on the section bars) ----------
function showFloatingStopButton() {
    document.getElementById('volume-meter-container').classList.remove('hidden');
    document.getElementById('volume-meter-container').classList.add('flex');
}

function hideFloatingStopButton() {
    document.getElementById('volume-meter-container').classList.add('hidden');
    document.getElementById('volume-meter-container').classList.remove('flex');
}

// ---------- Section‑Level Visibility (DB rules) ----------
function sectionDependsMet(parentValue, expected) {
    if (parentValue === null || parentValue === undefined) return false;
    parentValue = String(parentValue).trim();
    if (parentValue === '' || parentValue.toUpperCase() === 'N/A') return false;
    expected = String(expected).trim();
    if (parentValue.includes(',')) {
        return parentValue.split(',').map(v => v.trim()).filter(Boolean).includes(expected);
    }
    return parentValue === expected;
}

function updateQuestionVisibility() {
    document.querySelectorAll('section[id^="sect-"]').forEach(sectionEl => {
        const sectionKey = sectionEl.id.replace('sect-', '');
        const meta = sectionMetaMap[sectionKey];
        let sectionShouldShow = true;

        if (meta && meta.depends_on_vcode) {
            // getEffectiveAnswer covers current + cross-form parents and
            // grouped BASE_0/BASE_1 entries.
            sectionShouldShow = sectionDependsMet(
                getEffectiveAnswer(meta.depends_on_vcode), meta.depends_on_value);
        }

        sectionEl.style.display = sectionShouldShow ? '' : 'none';
        sectionEl.style.opacity = sectionShouldShow ? '1' : '0';
    });

    // Question-level dependency rules (questions.visibility_rules JSONB)
    applyQuestionRulesVisibility();
}

// ---------- Question-Level Dependency Rules (visibility_rules JSONB) ----------
// Each rule may carry `deactive_options`: when the rule's parent answer
// matches, the listed option codes of the current question are disabled.
function normalizeRules(raw) {
    if (!raw) return null;
    let rules = raw;
    if (typeof rules === 'string') {
        try { rules = JSON.parse(rules); } catch (e) { return null; }
    }
    if (!rules || typeof rules !== 'object' || !Array.isArray(rules.rules)) return null;
    const clean = rules.rules
        .filter(r => r && r.v_code && Array.isArray(r.values) && r.values.length > 0)
        .map(r => {
            const rule = { v_code: String(r.v_code), values: r.values.map(String) };
            if (Array.isArray(r.deactive_options) && r.deactive_options.length > 0) {
                rule.deactive_options = r.deactive_options.map(String);
            }
            return rule;
        });
    if (clean.length === 0) return null;
    return { logic: rules.logic === 'any' ? 'any' : 'all', rules: clean };
}

// Effective answer for a parent v_code — collapses grouped BASE_0/BASE_1
// entries into one comma-joined value (multi-select semantics).
// Current-form answers win; cross-form parents (other forms the user
// filled previously) are the fallback and are never submitted.
function getEffectiveAnswer(vcode) {
    const direct = sessionContext[vcode];
    if (direct !== undefined && direct !== null && direct !== '') return String(direct);
    const cross = (typeof crossFormContext !== 'undefined') ? crossFormContext[vcode] : undefined;
    if (cross !== undefined && cross !== null && cross !== '') return String(cross);
    const entries = [];
    const collect = (store) => {
        Object.entries(store || {}).forEach(([key, val]) => {
            const m = key.match(/^(.+?)_(\d+)$/);
            if (m && m[1] === vcode && val !== undefined && val !== null && val !== '') {
                entries.push([parseInt(m[2]), String(val)]);
            }
        });
    };
    collect(sessionContext);
    collect(typeof crossFormContext !== 'undefined' ? crossFormContext : {});
    if (entries.length === 0) return null;
    entries.sort((a, b) => a[0] - b[0]);
    return entries.map(e => e[1]).join(',');
}

// Mirror of app/services/visibility.py — keep the two in sync.
// Tri-state evaluation: 'applicable' (dependency met), 'na' (dependency
// explicitly failed — a parent was ANSWERED with a non-qualifying value), or
// 'pending' (a parent hasn't been answered yet). The pending state is what
// keeps the progress bar from counting the question before its dependency is
// actually resolved by an answer.
function getQuestionRuleState(vcode) {
    const rules = questionRulesMap[vcode];
    if (!rules) return 'applicable';
    const results = rules.rules.map(rule => {
        let parentValue = getEffectiveAnswer(rule.v_code);
        if (parentValue === null || parentValue === undefined) return 'pending';
        parentValue = String(parentValue).trim();
        if (parentValue === '') return 'pending';
        if (parentValue.toUpperCase() === 'N/A') return 'fail';
        const allowed = rule.values.map(String);
        if (parentValue.includes(',')) {
            const selected = parentValue.split(',').map(v => v.trim()).filter(Boolean);
            return selected.some(v => allowed.includes(v)) ? 'pass' : 'fail';
        }
        return allowed.includes(parentValue) ? 'pass' : 'fail';
    });
    if (rules.logic === 'any') {
        if (results.includes('pass')) return 'applicable';
        if (results.includes('pending')) return 'pending';
        return 'na';
    }
    // logic "all"
    if (results.includes('pending')) return 'pending';
    return results.every(r => r === 'pass') ? 'applicable' : 'na';
}

// Returns the list of option codes that should be deactivated on the
// question owning these rules. Each rule may carry a `deactive_options`
// list — when that rule's parent answer matches, those option codes
// become unavailable (greyed out + uncheckable) on the current question.
function getDeactiveOptionsFor(vcode) {
    const rules = questionRulesMap[vcode];
    if (!rules) return [];
    const out = [];
    const seen = new Set();
    rules.rules.forEach(rule => {
        if (!Array.isArray(rule.deactive_options) || rule.deactive_options.length === 0) return;
        const state = evaluateRuleState(rule);
        if (state !== 'pass') return;
        rule.deactive_options.forEach(opt => {
            const k = String(opt);
            if (!seen.has(k)) {
                seen.add(k);
                out.push(k);
            }
        });
    });
    return out;
}

// Evaluate a single rule's parent match state without computing the full
// question tri-state ('pass' | 'fail' | 'pending').
function evaluateRuleState(rule) {
    let parentValue = getEffectiveAnswer(rule.v_code);
    if (parentValue === null || parentValue === undefined) return 'pending';
    parentValue = String(parentValue).trim();
    if (parentValue === '') return 'pending';
    if (parentValue.toUpperCase() === 'N/A') return 'fail';
    const allowed = rule.values.map(String);
    if (parentValue.includes(',')) {
        const selected = parentValue.split(',').map(v => v.trim()).filter(Boolean);
        return selected.some(v => allowed.includes(v)) ? 'pass' : 'fail';
    }
    return allowed.includes(parentValue) ? 'pass' : 'fail';
}

// Wrapper around JUST the control (options row / input box) — dimming for
// non-applicable/pending questions must never touch the question text, which
// stays fully readable (full opacity) while the field worker records.
function getControlWrapper(input) {
    if (input.type === 'radio' || input.type === 'checkbox') {
        return input.closest('.flex.flex-wrap') || input.closest('label') || input.parentElement;
    }
    return input.closest('.relative') || input.parentElement;
}

// Disable + clear + tag «غیرمرتبط» on every question whose dependency is not
// met, and restore fields whose dependency becomes satisfied. Runs inside
// updateQuestionVisibility() so it re-evaluates on every answer change.
// NOTE: only the controls (options/inputs) are dimmed — the question text is
// never greyed out or lightened.
function applyQuestionRulesVisibility() {
    Object.keys(questionRulesMap).forEach(vcode => {
        const state = getQuestionRuleState(vcode);

        // Every rendered input of this question: plain v_code + grouped BASE_N
        const inputs = Array.from(document.querySelectorAll('[data-vcode]'))
            .filter(inp => inp.dataset.vcode === vcode ||
                (inp.dataset.vcode + '_').startsWith(vcode + '_'));

        const isGrouped = Object.values(groupedQuestionsMap).some(qs =>
            qs.some(q => q.v_code === vcode));

        if (state === 'na') {
            inputs.forEach(input => {
                if (input.type === 'radio' || input.type === 'checkbox') {
                    input.checked = false;
                } else {
                    if (input.dataset.origPlaceholder === undefined) {
                        input.dataset.origPlaceholder = input.placeholder || '';
                    }
                    input.value = '';
                    input.placeholder = 'غیرمرتبط';
                }
                input.disabled = true;
                input.dataset.na = '1';
                const control = getControlWrapper(input);
                if (control) control.classList.add('opacity-50');
            });
            if (isGrouped) {
                Object.keys(sessionContext).forEach(k => {
                    const m = k.match(/^(.+?)_(\d+)$/);
                    if (m && m[1] === vcode) sessionContext[k] = 'N/A';
                });
            } else {
                sessionContext[vcode] = 'N/A';
            }
        } else {
            // 'applicable' → enabled; 'pending' → disabled + dimmed but NOT
            // N/A-marked, so the progress bar doesn't count it until its
            // dependency is resolved by answering the parent.
            inputs.forEach(input => {
                input.disabled = state === 'pending';
                delete input.dataset.na;
                if (input.type !== 'radio' && input.type !== 'checkbox' &&
                    state === 'applicable' && input.dataset.origPlaceholder !== undefined) {
                    input.placeholder = input.dataset.origPlaceholder;
                }
                const control = getControlWrapper(input);
                if (control) control.classList.toggle('opacity-50', state === 'pending');
            });
            // Drop any auto "N/A" state (e.g. the parent was cleared again)
            Object.keys(sessionContext).forEach(k => {
                const m = k.match(/^(.+?)_(\d+)$/);
                if ((k === vcode || (m && m[1] === vcode)) &&
                    String(sessionContext[k]).toUpperCase() === 'N/A') {
                    delete sessionContext[k];
                }
            });
        }

        // «غیرمرتبط» badge(s) — only when the dependency is explicitly false
        const badges = [];
        const plainBadge = document.getElementById(`na-badge-${vcode}`);
        if (plainBadge) badges.push(plainBadge);
        document.querySelectorAll(`[id^="na-badge-${vcode}_"]`).forEach(b => badges.push(b));
        badges.forEach(b => { b.style.display = state === 'na' ? 'inline-block' : 'none'; });

        // Per-rule deactive_options: grey out + uncheck option codes whose
        // parent rule currently passes. Independent of the question's overall
        // tri-state, so it works for both applicable and na states.
        applyDeactiveOptionsFor(vcode);
    });
}

// Per-question option-level deactivation. Scoped to radio / checkbox inputs
// (the only response types that have option codes). When a rule lists
// deactive_options and the parent answer matches, the matching option cards
// become unselectable, the input is unchecked, and the label is dimmed.
function applyDeactiveOptionsFor(vcode) {
    const deactive = getDeactiveOptionsFor(vcode);
    if (deactive.length === 0) {
        // Re-enable any previously-deactivated option for this question
        const prev = document.querySelectorAll('input[type="radio"][data-vcode="' + vcode + '"][data-deactive="1"], input[type="checkbox"][data-vcode="' + vcode + '"][data-deactive="1"]');
        prev.forEach(inp => {
            inp.disabled = !!inp.dataset.na;
            delete inp.dataset.deactive;
            const label = inp.closest('label');
            if (label) {
                label.classList.remove('opacity-40', 'pointer-events-none', 'cursor-not-allowed');
                label.title = '';
            }
        });
        return;
    }
    const deactiveSet = new Set(deactive.map(String));
    const selector = [
        'input[type="radio"][data-vcode="' + vcode + '"]',
        'input[type="checkbox"][data-vcode="' + vcode + '"]',
    ].join(',');
    const inputs = Array.from(document.querySelectorAll(selector));
    inputs.forEach(inp => {
        const label = inp.closest('label');
        if (deactiveSet.has(String(inp.value))) {
            if (inp.checked) inp.checked = false;
            inp.disabled = true;
            inp.dataset.deactive = '1';
            if (label) {
                label.classList.add('opacity-40', 'pointer-events-none', 'cursor-not-allowed');
                label.title = 'این گزینه توسط قوانین فرم غیرفعال شده است';
            }
        } else {
            // Only re-enable if the option is NOT also N/A-tagged by visibility
            if (inp.dataset.deactive === '1') {
                inp.disabled = !!inp.dataset.na;
                delete inp.dataset.deactive;
                if (label) {
                    label.classList.remove('opacity-40', 'pointer-events-none', 'cursor-not-allowed');
                    label.title = '';
                }
            }
        }
    });
}

// ---------- Rendering ----------
// ---------- Grouped (multi-entry) Questions ----------
let groupEntryCounts = {};
let groupedQuestionsMap = {}; // { group_pair: [question_objects] }
let groupedQuestionsSections = {}; // { group_pair: section_key }

function extractGroupedQuestions(sections) {
    groupedQuestionsMap = {};
    groupedQuestionsSections = {};
    sections.forEach(section => {
        // Collect grouped questions but DON'T remove them from section.questions
        // Progress counting needs the full count
        (section.questions || []).forEach(q => {
            if (q.group_pair) {
                if (!groupedQuestionsMap[q.group_pair]) groupedQuestionsMap[q.group_pair] = [];
                groupedQuestionsMap[q.group_pair].push(q);
                groupedQuestionsSections[q.group_pair] = section.section_key;
            }
        });
    });
}

function renderGroupContainer(groupPair) {
    const questions = groupedQuestionsMap[groupPair] || [];
    if (!groupEntryCounts[groupPair]) groupEntryCounts[groupPair] = 1;
    const count = groupEntryCounts[groupPair];
    let entriesHtml = '';
    for (let idx = 0; idx < count; idx++) {
        entriesHtml += renderGroupEntry(groupPair, questions, idx);
    }
    const label = questions.length > 0 ? questions[0].question_text_fa.split(' ').slice(0,3).join(' ') : groupPair;
    return `
        <div class="md:col-span-2 group-container" id="group-${groupPair}" data-group-pair="${groupPair}">
            <div class="bg-blue-50 border-2 border-blue-100 rounded-2xl p-4 space-y-4">
                <div class="flex items-center justify-between mb-2">
                    <h3 class="text-sm font-bold text-blue-700">${label}</h3>
                    <span class="text-xs text-blue-500 bg-blue-100 px-2 py-1 rounded-full" id="group-count-${groupPair}">${count} ردیف</span>
                </div>
                <div id="group-entries-${groupPair}" class="space-y-4">
                    ${entriesHtml}
                </div>
                <button type="button" onclick="addGroupEntry('${groupPair}')" 
                    class="flex items-center gap-2 text-sm text-blue-600 hover:text-blue-800 font-medium mt-2 transition">
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6v6m0 0v6m0-6h6m-6 0H6"/>
                    </svg>
                    افزودن ردیف جدید
                </button>
            </div>
        </div>
    `;
}

function renderGroupEntry(groupPair, questions, idx) {
    const fields = questions.map(q => {
        const indexedVcode = q.v_code + '_' + idx;
        return renderQuestion({ ...q, v_code: indexedVcode, _groupPair: groupPair, _groupIdx: idx });
    }).join('');
    const removeBtn = idx > 0 ? `
        <button type="button" onclick="removeGroupEntry('${groupPair}', ${idx})"
            class="absolute top-2 left-2 text-red-400 hover:text-red-600 transition p-1">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
            </svg>
        </button>` : '';
    return `
        <div class="group-entry border border-gray-200 rounded-xl p-3 bg-white relative" data-group="${groupPair}" data-idx="${idx}">
            ${removeBtn}
            <div class="text-xs text-gray-400 mb-2 font-medium">ردیف ${idx + 1}</div>
            <div class="grid grid-cols-1 md:grid-cols-${Math.min(questions.length, 3)} gap-x-6 gap-y-4">
                ${fields}
            </div>
        </div>
    `;
}

function addGroupEntry(groupPair) {
    const entries = document.querySelectorAll(`.group-entry[data-group="${groupPair}"]`);
    const lastEntry = entries[entries.length - 1];
    if (lastEntry) {
        const inputs = lastEntry.querySelectorAll('input[data-vcode], select[data-vcode], textarea[data-vcode]');
        const allFilled = Array.from(inputs).every(inp => {
            if (inp.type === 'radio' || inp.type === 'checkbox') {
                // For radio/checkbox, at least one in the group must be checked
                const name = inp.name;
                const groupInputs = lastEntry.querySelectorAll(`input[name="${name}"]`);
                return Array.from(groupInputs).some(gi => gi.checked);
            }
            return inp.value && inp.value.trim() !== '';
        });
        if (!allFilled) {
            showToast('لطفاً تمام فیلدهای ردیف قبلی را پر کنید');
            return;
        }
    }

    groupEntryCounts[groupPair] = (groupEntryCounts[groupPair] || 1) + 1;
    const newIdx = groupEntryCounts[groupPair] - 1;
    const questions = groupedQuestionsMap[groupPair] || [];
    const container = document.getElementById('group-entries-' + groupPair);
    if (!container) return;

    const tmpDiv = document.createElement('div');
    tmpDiv.innerHTML = renderGroupEntry(groupPair, questions, newIdx);
    container.appendChild(tmpDiv.firstElementChild);

    const counter = document.getElementById('group-count-' + groupPair);
    if (counter) counter.textContent = groupEntryCounts[groupPair] + ' ردیف';
    updateProgressPanel();
}

function addGroupEntrySilent(groupPair) {
    groupEntryCounts[groupPair] = (groupEntryCounts[groupPair] || 1) + 1;
    const newIdx = groupEntryCounts[groupPair] - 1;
    const questions = groupedQuestionsMap[groupPair] || [];
    const container = document.getElementById('group-entries-' + groupPair);
    if (!container) return;
    const tmpDiv = document.createElement('div');
    tmpDiv.innerHTML = renderGroupEntry(groupPair, questions, newIdx);
    container.appendChild(tmpDiv.firstElementChild);
    const counter = document.getElementById('group-count-' + groupPair);
    if (counter) counter.textContent = groupEntryCounts[groupPair] + ' ردیف';
}

function removeGroupEntry(groupPair, idx) {
    const entries = document.querySelectorAll(`.group-entry[data-group="${groupPair}"]`);
    if (entries.length <= 1) {
        showToast('حداقل یک ردیف الزامی است');
        return;
    }
    const entry = document.querySelector(`.group-entry[data-group="${groupPair}"][data-idx="${idx}"]`);
    if (entry) entry.remove();
    const remaining = document.querySelectorAll(`.group-entry[data-group="${groupPair}"]`);
    groupEntryCounts[groupPair] = remaining.length;
    const counter = document.getElementById('group-count-' + groupPair);
    if (counter) counter.textContent = remaining.length + ' ردیف';
    updateProgressPanel();
}

function collectGroupedAnswers() {
    document.querySelectorAll('.group-entry').forEach(entry => {
        const groupPair = entry.dataset.group;
        const idx = parseInt(entry.dataset.idx);
        entry.querySelectorAll('[data-vcode]').forEach(inp => {
            const rawVcode = inp.dataset.vcode;
            if (rawVcode && /_\d+$/.test(rawVcode)) {
                // N/A-tagged (dependency not met) fields keep their "N/A" state
                if (inp.dataset.na === '1') return;
                // Pending (dependency not yet resolved) fields stay disabled
                // and untouched — don't overwrite their state
                if (inp.disabled) return;
                if (inp.type === 'radio') {
                    if (inp.checked) sessionContext[rawVcode] = inp.value;
                } else if (inp.type === 'checkbox') {
                    const allChecked = entry.querySelectorAll(`input[type="checkbox"][data-vcode="${rawVcode}"]:checked`);
                    sessionContext[rawVcode] = Array.from(allChecked).map(c => c.value).join(',');
                } else {
                    sessionContext[rawVcode] = inp.value;
                }
            }
        });
    });
}

function applyGroupedAiResults(data, sectionKey) {
    // First pass: figure out how many rows each group needs
    const groupMaxIdx = {}; // { groupPair: maxIdx }

    Object.entries(data).forEach(([vcode, val]) => {
        if (val === null || val === undefined || val === '') return;
        // Find which group this vcode belongs to
        let baseVcode = vcode;
        let idx = 0;
        const match = vcode.match(/^(.+?)_(\d+)$/);
        if (match) {
            baseVcode = match[1];
            idx = parseInt(match[2]);
        }
        // Check if this base vcode is in any group
        for (const [gp, questions] of Object.entries(groupedQuestionsMap)) {
            if (questions.some(q => q.v_code === baseVcode)) {
                if (!groupMaxIdx[gp] || idx > groupMaxIdx[gp]) groupMaxIdx[gp] = idx;
                break;
            }
        }
    });

    // Reset to exactly ONE empty row per group of this section — a re-record
    // replaces the section, so rows filled by the older extraction must not
    // survive (clearSectionAiState can't unmount them since addGroupEntrySilent
    // appends beyond the template row).
    if (sectionKey) {
        Object.entries(groupedQuestionsMap).forEach(([gp, qs]) => {
            if (groupedQuestionsSections[gp] !== sectionKey) return;
            const container = document.getElementById(`group-entries-${gp}`);
            if (!container) return;
            const entries = container.querySelectorAll(`.group-entry[data-group="${gp}"]`);
            for (let i = entries.length - 1; i > 0; i--) entries[i].remove();
            const first = container.querySelector(`.group-entry[data-group="${gp}"][data-idx="0"]`);
            if (first) {
                first.querySelectorAll('input[data-vcode], select[data-vcode], textarea[data-vcode]').forEach(input => {
                    if (input.type === 'checkbox' || input.type === 'radio') input.checked = false;
                    else input.value = '';
                    delete input.dataset.na;
                });
            }
            groupEntryCounts[gp] = 1;
            const counter = document.getElementById(`group-count-${gp}`);
            if (counter) counter.textContent = '1 ' + '\u0631\u062f\u06cc\u0641';
            // Keep answer keys in sync with the reset rows
            qs.forEach(q => {
                Object.keys(sessionContext).forEach(k => {
                    if (k === q.v_code || (new RegExp(`^${q.v_code}_\\d+$`)).test(k)) delete sessionContext[k];
                });
            });
        });
    }

    // Auto-add rows for groups that need more than currently exist
    Object.entries(groupMaxIdx).forEach(([gp, maxIdx]) => {
        const currentCount = groupEntryCounts[gp] || 1;
        for (let i = currentCount; i <= maxIdx; i++) {
            addGroupEntrySilent(gp);
        }
    });

    // Second pass: fill in the values — only for grouped questions
    Object.entries(data).forEach(([vcode, val]) => {
        if (val === null || val === undefined || val === '') return;
        let baseVcode = vcode;
        let idx = 0;
        const match = vcode.match(/^(.+?)_(\d+)$/);
        if (match) {
            baseVcode = match[1];
            idx = parseInt(match[2]);
        }
        // Check if this vcode belongs to a grouped question; skip non-grouped
        let isGrouped = false;
        let targetVcode = vcode;
        for (const [gp, questions] of Object.entries(groupedQuestionsMap)) {
            if (questions.some(q => q.v_code === baseVcode)) {
                isGrouped = true;
                if (!match) targetVcode = baseVcode + '_0';
                break;
            }
        }
        if (!isGrouped) return;
        const inputs = document.querySelectorAll(`[data-vcode="${targetVcode}"]`);
        const isCheckboxGroup = inputs.length > 0 && inputs[0].type === 'checkbox';
        let checkSet = null;
        if (isCheckboxGroup) {
            checkSet = new Set(String(val).split(',').map(c => c.trim()).filter(Boolean));
        }
        inputs.forEach(input => {
            if (input.type === 'radio') {
                if (input.value == val) {
                    input.checked = true;
                    const lbl = input.closest('label');
                    if (lbl) lbl.classList.add('ai-updated');
                    setTimeout(() => { if (lbl) lbl.classList.remove('ai-updated'); }, 3000);
                } else {
                    input.checked = false;
                }
            } else if (input.type === 'checkbox') {
                const shouldCheck = checkSet ? checkSet.has(String(input.value)) : String(input.value) === String(val).trim();
                input.checked = shouldCheck;
                if (shouldCheck) {
                    input.classList.add('ai-updated');
                    const lbl = input.closest('label');
                    if (lbl) lbl.classList.add('ai-updated');
                }
                setTimeout(() => {
                    input.classList.remove('ai-updated');
                    const lbl = input.closest('label');
                    if (lbl) lbl.classList.remove('ai-updated');
                }, 3000);
            } else {
                input.value = String(val);
                input.classList.add('ai-updated');
                setTimeout(() => input.classList.remove('ai-updated'), 3000);
            }
        });
        // Dispatch change on first matching input to sync sessionContext
        if (inputs.length > 0) {
            inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
        }
    });
}

function getIndexedGroupAnswers(groupPair) {
    const questions = groupedQuestionsMap[groupPair] || [];
    const results = [];
    const count = groupEntryCounts[groupPair] || 1;
    for (let idx = 0; idx < count; idx++) {
        const entry = {};
        let hasValue = false;
        questions.forEach(q => {
            const vc = q.v_code + '_' + idx;
            const val = sessionContext[vc];
            if (val !== undefined && val !== null && val !== '') {
                entry[q.v_code] = val;
                hasValue = true;
            }
        });
        if (hasValue) results.push(entry);
    }
    return results;
}


function renderForm(sections) {
    const container = document.getElementById('form-container');
    container.innerHTML = '';

    // Extract grouped questions before rendering
    extractGroupedQuestions(sections);

    // Build section progress data
    sectionProgressData = {};
    sections.forEach(section => {
        sectionMetaMap[section.section_key] = {
            depends_on_vcode: section.depends_on_vcode || null,
            depends_on_value: section.depends_on_value || null,
            max_recording_seconds: Math.max(10, Math.min(3600, parseInt(section.max_recording_seconds) || 300))
        };
        sectionProgressData[section.section_key] = {
            name_fa: section.name_fa,
            total: section.questions ? section.questions.length : 0,
            answered: 0
        };

        // Collect question-level dependency rules (before the grouped filter)
        (section.questions || []).forEach(q => {
            const rules = normalizeRules(q.visibility_rules);
            if (rules) questionRulesMap[q.v_code] = rules;
        });

        // Place each group container at the sort_order position of its first
        // question, so groups keep their place inside the section instead of
        // always jumping to the top. Members of the group render inside the
        // container as back-to-back rows in sort order.
        const fullQuestions = section.questions || [];
        const sectionGroups = Object.keys(groupedQuestionsMap)
            .filter(gp => groupedQuestionsSections[gp] === section.section_key);
        const groupFirstVcode = {};
        sectionGroups.forEach(gp => {
            const first = fullQuestions.find(q => q.group_pair === gp);
            if (first) groupFirstVcode[gp] = first.v_code;
        });
        const renderedGroups = new Set();
        let bodyHtml = fullQuestions.map(q => {
            if (q.group_pair) {
                if (groupFirstVcode[q.group_pair] === q.v_code) {
                    renderedGroups.add(q.group_pair);
                    return renderGroupContainer(q.group_pair);
                }
                return ''; // later members of the group render inside its rows
            }
            return renderQuestion(q);
        }).join('');
        // Safety net: a group whose first question wasn't matched still renders
        bodyHtml += sectionGroups
            .filter(gp => !renderedGroups.has(gp))
            .map(gp => renderGroupContainer(gp)).join('');

        // Non-grouped questions only (for anything else that uses the list)
        section.questions = fullQuestions.filter(q => !q.group_pair);

        const sectHtml = `
            <section class="bg-white p-6 md:p-8 rounded-3xl shadow-sm border border-gray-100"
                     id="sect-${section.section_key}">
                <div class="flex justify-between items-center mb-6 pb-4 border-b border-gray-50">
                    <h2 class="text-xl font-bold text-gray-800 flex items-center gap-2">
                        ${section.name_fa}
                        <span id="badge-${section.section_key}" class="section-warning-badge"></span>
                    </h2>
                    <button onclick="toggleRecording('${section.section_key}')"
                            id="btn-${section.section_key}"
                            class="flex items-center gap-2 px-5 py-2.5 bg-gray-100 rounded-2xl hover:bg-gray-200 transition-all group">
                        <span id="icon-${section.section_key}">
                            <svg class="w-6 h-6 text-gray-500 group-hover:text-blue-600" fill="currentColor" viewBox="0 0 24 24">
                                <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/>
                            </svg>
                        </span>
                        <span id="text-${section.section_key}" class="text-sm font-bold">ثبت با صدا</span>
                    </button>
                </div>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-6">
                    ${bodyHtml}
                </div>
                <div class="sect-footer" id="foot-${section.section_key}">
                    <div class="sect-controls">
                        <button type="button" id="foot-record-${section.section_key}" onclick="toggleRecording('${section.section_key}')" class="sect-btn sect-btn-record">
                            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>
                            <span id="foot-record-text-${section.section_key}">ضبط</span>
                        </button>
                        <span class="sect-timer" id="foot-timer-${section.section_key}" dir="ltr"></span>
                        <button type="button" id="foot-send-${section.section_key}" onclick="sendFootRecording('${section.section_key}')" class="sect-btn sect-btn-send" disabled>
                            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>
                            <span>ارسال</span>
                        </button>
                        <button type="button" id="foot-trash-${section.section_key}" onclick="discardFootRecording('${section.section_key}')" class="sect-btn sect-btn-trash" disabled aria-label="دور انداختن ضبط">
                            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                        </button>
                    </div>
                    <div class="playbar" id="playbar-${section.section_key}" style="display:none">
                        <button type="button" id="playbar-play-${section.section_key}" onclick="togglePlayback('${section.section_key}')" class="playbar-play" aria-label="پخش">
                            <svg id="playbar-play-icon-${section.section_key}" class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                            <span class="eq" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
                        </button>
                        <input type="range" id="playbar-range-${section.section_key}" min="0" max="1000" value="0" step="1" oninput="seekPlayback('${section.section_key}', this.value)">
                        <span class="ptime" id="playbar-time-${section.section_key}" dir="ltr">0:00 / 0:00</span>
                    </div>
                    <div class="limit-prompt" id="limit-prompt-${section.section_key}" style="display:none">
                        <svg class="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
                        <span>سقف زمانی به پایان رسید — ضبط متوقف شد؛ از دکمه‌های بالا ارسال یا دور بیندازید.</span>
                    </div>
                </div>
            </section>
        `;
        container.insertAdjacentHTML('beforeend', sectHtml);
    });
    // Init footer states (idle, timer hint shows the cap).
    Object.keys(sectionMetaMap).forEach(k => syncSectionControls(k, 'idle'));

}

// ---------- Progress Panel ----------
function updateProgressPanel() {
    // Count answered questions per visible section (unique vcode per question)
    const visibleSections = document.querySelectorAll('section[id^="sect-"]:not([style*="display: none"])');
    visibleSections.forEach(sectionEl => {
        const sectionKey = sectionEl.id.replace('sect-', '');
        if (!sectionProgressData[sectionKey]) return;
        let answered = 0;
        const countedVcodes = new Set();
        sectionEl.querySelectorAll('[data-vcode]').forEach(input => {
            const vcode = input.dataset.vcode;
            if (!vcode || countedVcodes.has(vcode)) return;
            // Skip indexed/grouped vcodes (e.g. D1__1, D1__2) — handled separately below
            if (/_\d+$/.test(vcode)) return;
            countedVcodes.add(vcode);
            const isNa = input.dataset.na === '1';
            if (input.type === 'checkbox') {
                const checked = sectionEl.querySelectorAll(
                    `input[type="checkbox"][data-vcode="${vcode}"]:checked`
                );
                if (isNa || checked.length > 0) answered++;
            } else if (input.type === 'radio') {
                const checked = sectionEl.querySelector(
                    `input[type="radio"][data-vcode="${vcode}"]:checked`
                );
                if (isNa || checked) answered++;
            } else if (isNa || (input.value && input.value.trim() !== '')) {
                answered++;
            }
        });
        // Count grouped answers — only the first row (idx=0) counts toward progress
        Object.entries(groupedQuestionsMap).forEach(([gp, questions]) => {
            if (groupedQuestionsSections[gp] !== sectionKey) return;
            questions.forEach(q => {
                const vc = q.v_code + '_0';
                if (countedVcodes.has(vc)) return;
                countedVcodes.add(vc);
                const input0 = document.querySelector(`[data-vcode="${vc}"]`);
                
                if (input0 && input0.dataset.na === '1') { answered++; return; }

                if (input0 && input0.disabled) return;
                const val = sessionContext[vc];
                if (val !== undefined && val !== null && val !== '') {
                    answered++;
                }
            });
        });
        sectionProgressData[sectionKey].answered = answered;
    });

    // Build the list HTML
    const listEl = document.getElementById('progress-section-list');
    let totalAnswered = 0;
    let totalQuestions = 0;
    let html = '';

    Object.entries(sectionProgressData).forEach(([key, data]) => {
        // Skip sections that are currently hidden
        const sectionEl = document.getElementById(`sect-${key}`);
        const isVisible = !sectionEl || sectionEl.style.display !== 'none';
        if (!isVisible) return;

        totalAnswered += data.answered;
        totalQuestions += data.total;

        const pct = data.total > 0 ? Math.round((data.answered / data.total) * 100) : 0;
        let countClass = 'empty';
        let barClass = 'pb-empty';
        if (data.answered === data.total && data.total > 0) {
            countClass = 'complete';
            barClass = 'pb-complete';
        } else if (data.answered > 0) {
            countClass = 'partial';
            barClass = 'pb-partial';
        }

        html += `
            <div class="progress-section-item" onclick="scrollToSection('${key}')">
                <span class="sec-name" title="${data.name_fa}">${data.name_fa}</span>
                <span class="sec-count ${countClass}" dir="ltr">${data.answered} / ${data.total}</span>
            </div>
            <div class="px-3 pb-1">
                <div class="progress-bar-track">
                    <div class="progress-bar-fill ${barClass}" style="width: ${pct}%"></div>
                </div>
            </div>`;
    });

    if (!html) {
        html = '<div class="text-center py-8 text-gray-400 text-xs">هیچ قسمتی نمایش داده نشده است</div>';
    }
    listEl.innerHTML = html;

    // Update overall progress
    const overallPct = totalQuestions > 0 ? Math.round((totalAnswered / totalQuestions) * 100) : 0;
    const ringEl = document.getElementById('overall-ring');
    const barFillEl = document.getElementById('overall-bar-fill');
    if (ringEl) {
        ringEl.textContent = overallPct + '%';
        ringEl.className = 'overall-ring ' + (
            overallPct === 100 ? 'bg-green-500' :
            overallPct > 0 ? 'bg-amber-500' :
            'bg-gray-300'
        );
    }
    if (barFillEl) {
        barFillEl.style.width = overallPct + '%';
        barFillEl.className = 'progress-bar-fill ' + (
            overallPct === 100 ? 'pb-complete' :
            overallPct > 0 ? 'pb-partial' :
            'pb-empty'
        );
    }

    // Update submit button state — two visual modes:
    //   incomplete -> gray "ثبت و خروج" (saves progress, stays draft)
    //   all answered -> green "ثبت نهایی" (server marks the form completed)
    const submitBtn = document.getElementById('panel-submit-btn');
    if (submitBtn) {
        const allAnswered = totalQuestions > 0 && totalAnswered >= totalQuestions;
        if (totalAnswered === 0) {
            submitBtn.disabled = true;
            submitBtn.innerHTML = 'هیچ پاسخی ثبت نشده';
        } else if (allAnswered) {
            submitBtn.disabled = false;
            submitBtn.className = submitBtn.className.replace(/bg-\S+ hover:bg-\S+/g, 'bg-emerald-600 hover:bg-emerald-700');
            submitBtn.innerHTML = `<span class="flex items-center justify-center gap-2">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/>
                </svg>
                ثبت نهایی
            </span>`;
        } else {
            submitBtn.disabled = false;
            submitBtn.className = submitBtn.className.replace(/bg-\S+ hover:bg-\S+/g, 'bg-slate-500 hover:bg-slate-600');
            submitBtn.innerHTML = `<span class="flex items-center justify-center gap-2">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/>
                </svg>
                ثبت و خروج (${totalAnswered} از ${totalQuestions})
            </span>`;
        }
    }

    // Update status badge in header
    const badgeEl = document.getElementById('status-badge');
    if (badgeEl && totalQuestions > 0) {
        if (overallPct === 100) {
            badgeEl.innerHTML = '<span class="inline-flex items-center gap-1.5"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> همه بخش‌ها تکمیل شد</span>';
            badgeEl.className = 'bg-green-50 text-green-600 px-3 sm:px-4 py-2 rounded-full text-xs sm:text-sm font-medium whitespace-nowrap';
        } else {
            badgeEl.textContent = `${totalAnswered} از ${totalQuestions}`;
            badgeEl.className = 'bg-blue-50 text-blue-600 px-3 sm:px-4 py-2 rounded-full text-xs sm:text-sm font-medium whitespace-nowrap';
        }
    }

    // Keep the per-section "تکمیل شد" badges truthful (only fully-answered
    // sections show the green done state).
    updateSectionDoneBadges();
}

function scrollToSection(sectionKey) {
    const el = document.getElementById(`sect-${sectionKey}`);
    if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function toggleProgressPanel() {
    const panel = document.getElementById('progress-panel');
    panel.classList.toggle('open');
}

function renderQuestion(q) {
    if (q.response_type === 'MultiSelect') {
        let options = q.coding_options;
        if (typeof options === 'string') {
            try { options = JSON.parse(options); } catch (e) { options = {}; }
        }
        return `
            <div class="md:col-span-2 space-y-3">
                <div class="flex items-center gap-2 flex-wrap">
                    <label class="block text-gray-700 font-bold">${q.question_text_fa}</label>
                    <span id="na-badge-${q.v_code}" style="display:none" class="text-xs bg-gray-100 text-gray-400 px-2 py-0.5 rounded-full border border-gray-200">غیرمرتبط</span>
                </div>
                <div class="flex flex-wrap gap-4">
                    ${Object.entries(options || {}).map(([key, val]) => `
                        <label class="flex items-center gap-3 border-2 border-gray-100 px-4 py-3 rounded-2xl cursor-pointer hover:border-blue-200 hover:bg-blue-50 transition-all">
                            <input type="checkbox" name="${q.v_code}[]" value="${key}" data-vcode="${q.v_code}" class="w-5 h-5 cursor-pointer">
                            <span class="text-base">${val}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `;
    }
    if (q.response_type === 'Categorical' || q.response_type === 'Dichotomous') {
        let options = q.coding_options;
        if (typeof options === 'string') {
            try { options = JSON.parse(options); } catch (e) { options = {}; }
        }
        return `
            <div class="md:col-span-2 space-y-3">
                <div class="flex items-center gap-2 flex-wrap">
                    <label class="block text-gray-700 font-bold">${q.question_text_fa}</label>
                    <span id="na-badge-${q.v_code}" style="display:none" class="text-xs bg-gray-100 text-gray-400 px-2 py-0.5 rounded-full border border-gray-200">غیرمرتبط</span>
                </div>
                <div class="flex flex-wrap gap-4">
                    ${Object.entries(options || {}).map(([key, val]) => `
                        <label class="flex items-center gap-3 border-2 border-gray-100 px-4 py-3 rounded-2xl cursor-pointer hover:border-blue-200 hover:bg-blue-50 transition-all">
                            <input type="radio" name="${q.v_code}" value="${key}" data-vcode="${q.v_code}" class="w-5 h-5 cursor-pointer">
                            <span class="text-base">${val}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `;
    }
    return `
        <div class="flex flex-col gap-2 relative">
            <div class="flex items-center gap-2 flex-wrap">
                <label class="text-gray-600 text-sm font-medium">${q.question_text_fa}</label>
                <span id="na-badge-${q.v_code}" style="display:none" class="text-xs bg-gray-100 text-gray-400 px-2 py-0.5 rounded-full border border-gray-200">غیرمرتبط</span>
            </div>
            <div class="relative">
                <input type="text" data-vcode="${q.v_code}"
                       class="w-full bg-gray-50 border-2 border-gray-100 rounded-2xl px-4 py-3 outline-none focus:border-blue-500 focus:bg-white transition-all shadow-inner"
                       placeholder="${q.unit ? 'واحد: ' + q.unit : '---'}">
            </div>
        </div>
    `;
}

// ---------- Section footer controls: record/stop/rerecord + play bar + send ----------
// ponytail: capture-then-send (no auto-send); limit stops capture and asks send/discard
function sectionLimit(sectionKey) {
    const m = sectionMetaMap[sectionKey];
    const v = m ? parseInt(m.max_recording_seconds) : 300;
    return Math.max(10, Math.min(3600, v || 300));
}
function fmtClock(totalSec) {
    // ponytail: MediaRecorder webm blobs report Infinity until seeked — never render NaN
    if (!isFinite(totalSec)) return '0:00';
    totalSec = Math.max(0, Math.floor(totalSec || 0));
    return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}
function syncSectionControls(sectionKey, state) {
    // state: idle | recording | recorded | sending
    const footRec = document.getElementById(`foot-record-${sectionKey}`);
    const footRecText = document.getElementById(`foot-record-text-${sectionKey}`);
    const footTrash = document.getElementById(`foot-trash-${sectionKey}`);
    const footSend = document.getElementById(`foot-send-${sectionKey}`);
    const playbar = document.getElementById(`playbar-${sectionKey}`);
    const timer = document.getElementById(`foot-timer-${sectionKey}`);
    const limit = sectionLimit(sectionKey);
    const hasBlob = !!lastAudioBySection[sectionKey];
    if (footRec) {
        footRec.classList.remove('sect-btn-record', 'sect-btn-stop', 'sect-btn-rerecord');
        if (state === 'recording') {
            footRec.classList.add('sect-btn-stop');
            if (footRecText) footRecText.textContent = 'توقف';
        } else if (state === 'recorded' || state === 'sending' || hasBlob) {
            footRec.classList.add('sect-btn-rerecord');
            if (footRecText) footRecText.textContent = 'ضبط مجدد';
        } else {
            footRec.classList.add('sect-btn-record');
            if (footRecText) footRecText.textContent = 'ضبط';
        }
        footRec.disabled = state === 'sending';
    }
    if (footTrash) footTrash.disabled = !hasBlob || state === 'recording' || state === 'sending';
    if (footSend) footSend.disabled = !hasBlob || state === 'recording' || state === 'sending';
    if (playbar) playbar.style.display = hasBlob ? 'flex' : 'none';
    if (timer && (state === 'idle' && !hasBlob)) { timer.textContent = ''; timer.classList.remove('limit-near', 'limit-hit'); }
    if (timer && state === 'idle' && hasBlob && !timer.textContent) timer.textContent = `سقف ${fmtClock(limit)}`;
}
function stopPlayback(sectionKey) {
    if (playbackSection && playbackSection !== sectionKey && playbackAudio) {
        try { playbackAudio.pause(); } catch (e) {}
    }
    if (playbackSection === sectionKey && playbackAudio) {
        try { playbackAudio.pause(); } catch (e) {}
        playbackSection = null;
    }
    const btn = document.getElementById(`playbar-play-${sectionKey}`);
    const bar = document.getElementById(`playbar-${sectionKey}`);
    const range = document.getElementById(`playbar-range-${sectionKey}`);
    if (btn) btn.classList.remove('is-playing');
    if (bar) bar.classList.remove('is-playing');
    if (range) range.value = 0;
    const ic = document.getElementById(`playbar-play-icon-${sectionKey}`);
    if (ic) ic.innerHTML = '<path d="M8 5v14l11-7z"/>';
}
function togglePlayback(sectionKey) {
    const blob = lastAudioBySection[sectionKey];
    if (!blob || recordingStates[sectionKey]) return;
    if (playbackSection === sectionKey && playbackAudio && !playbackAudio.paused) {
        playbackAudio.pause();
        return;
    }
    stopPlayback(sectionKey);
    if (playbackUrl) { try { URL.revokeObjectURL(playbackUrl); } catch (e) {} }
    playbackUrl = URL.createObjectURL(blob);
    if (!playbackAudio) {
        playbackAudio = new Audio();
        playbackAudio.preload = 'metadata';
    }
    playbackSection = sectionKey;
    playbackAudio.src = playbackUrl;
    const btn = document.getElementById(`playbar-play-${sectionKey}`);
    const bar = document.getElementById(`playbar-${sectionKey}`);
    const range = document.getElementById(`playbar-range-${sectionKey}`);
    const time = document.getElementById(`playbar-time-${sectionKey}`);
    const ic = document.getElementById(`playbar-play-icon-${sectionKey}`);
    playbackAudio.ontimeupdate = () => {
        const d = playbackAudio.duration || 0, c = playbackAudio.currentTime || 0;
        if (range && isFinite(d) && d > 0) range.value = Math.round((c / d) * 1000);
        if (time) time.textContent = `${fmtClock(c)} / ${fmtClock(d)}`;
    };
    const begin = () => playbackAudio.play().catch(() => stopPlayback(sectionKey));
    playbackAudio.onloadedmetadata = () => {
        const d = playbackAudio.duration;
        if (d === Infinity) {
            // webm/opus blobs report Infinity until seeked — force a metadata scan, then play
            const onDur = () => {
                playbackAudio.removeEventListener('durationchange', onDur);
                try { playbackAudio.currentTime = 0; } catch (e) {}
                if (time) time.textContent = `0:00 / ${fmtClock(playbackAudio.duration)}`;
                begin();
            };
            playbackAudio.addEventListener('durationchange', onDur);
            try { playbackAudio.currentTime = 1e6; } catch (e) { begin(); }
        } else {
            if (time) time.textContent = `0:00 / ${fmtClock(d)}`;
            begin();
        }
    };
    playbackAudio.onplay = () => {
        if (btn) btn.classList.add('is-playing');
        if (bar) bar.classList.add('is-playing');
        if (ic) ic.innerHTML = '<rect x="6" y="6" width="12" height="12" rx="2" />';
    };
    const resetUi = () => stopPlayback(sectionKey);
    playbackAudio.onpause = resetUi;
    playbackAudio.onended = resetUi;
    playbackAudio.onerror = () => stopPlayback(sectionKey);
    if (range) range.value = 0;
    if (time) time.textContent = '0:00 / 0:00';
    // Safety net: if metadata events never fire (odd codec), still try to play.
    setTimeout(() => {
        if (playbackSection === sectionKey && playbackAudio && playbackAudio.paused && playbackAudio.currentTime === 0) begin();
    }, 2500);
}
function seekPlayback(sectionKey, v) {
    if (playbackSection !== sectionKey || !playbackAudio) return;
    const d = playbackAudio.duration || 0;
    if (isFinite(d) && d > 0) playbackAudio.currentTime = (parseInt(v) / 1000) * d;
}
function sendFootRecording(sectionKey) {
    const prompt = document.getElementById(`limit-prompt-${sectionKey}`);
    if (prompt) prompt.style.display = 'none';
    delete limitHitBySection[sectionKey];
    stopPlayback(sectionKey);
    const text = document.getElementById(`text-${sectionKey}`);
    if (text) text.innerText = 'در حال تحلیل...';
    syncSectionControls(sectionKey, 'sending');
    sendAudioToServer(sectionKey, null);
}
function discardFootRecording(sectionKey) {
    const prompt = document.getElementById(`limit-prompt-${sectionKey}`);
    if (prompt) prompt.style.display = 'none';
    delete limitHitBySection[sectionKey];
    stopPlayback(sectionKey);
    delete lastAudioBySection[sectionKey];
    delete lastAudioBySection[`${sectionKey}_format`];
    syncSectionControls(sectionKey, 'idle');
    resetButtonUI(sectionKey);
    showToast('ضبط دور انداخته شد — می‌توانید دوباره ضبط کنید.');
}
function onRecordingCaptured(sectionKey) {
    stopPlayback(sectionKey);
    const wasLimit = !!limitHitBySection[sectionKey];
    syncSectionControls(sectionKey, 'recorded');
    resetButtonUI(sectionKey);
    // Top button becomes "rerecord" affordance (no auto-send anymore).
    const text = document.getElementById(`text-${sectionKey}`);
    if (text) text.innerText = hasAnyAnswerForSection(sectionKey) ? 'ضبط مجدد' : 'ضبط مجدد';
    if (wasLimit) {
        const prompt = document.getElementById(`limit-prompt-${sectionKey}`);
        if (prompt) prompt.style.display = 'flex';
        showToast('سقف زمانی بخش به پایان رسید — برای ارسال یا دور انداختن انتخاب کنید.');
    } else {
        showToast('ضبط نگه داشته شد — پخش کنید و سپس ارسال کنید.');
    }
}
function hasAnyAnswerForSection(sectionKey) { return !!lastAudioBySection[sectionKey]; }
function clearLimitTimer(sectionKey) {
    if (sectionLimitTimers[sectionKey]) { clearTimeout(sectionLimitTimers[sectionKey]); delete sectionLimitTimers[sectionKey]; }
    if (sectionTickers[sectionKey]) { clearInterval(sectionTickers[sectionKey]); delete sectionTickers[sectionKey]; }
    delete sectionElapsed[sectionKey];
}
function startLimitTimer(sectionKey) {
    clearLimitTimer(sectionKey);
    const limit = sectionLimit(sectionKey);
    const timerEl = document.getElementById(`foot-timer-${sectionKey}`);
    const t0 = Date.now();
    sectionElapsed[sectionKey] = 0;
    sectionTickers[sectionKey] = setInterval(() => {
        const el = Math.floor((Date.now() - t0) / 1000);
        if (timerEl) {
            timerEl.textContent = `${fmtClock(el)} / ${fmtClock(limit)}`;
            timerEl.classList.toggle('limit-near', limit - el <= 30 && limit - el > 0);
            timerEl.classList.toggle('limit-hit', limit - el <= 0);
        }
    }, 500);
    // Hard cap: stop capture, NEVER auto-send — user picks send/discard.
    sectionLimitTimers[sectionKey] = setTimeout(() => {
        if (!recordingStates[sectionKey]) return;
        limitHitBySection[sectionKey] = true;
        stopRecordingTracks(sectionKey);
    }, limit * 1000);
}
function stopRecordingTracks(sectionKey) {
    try { if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop(); } catch (e) {}
    try { if (mediaRecorder && mediaRecorder.stream) mediaRecorder.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    if (typeof audioContext !== 'undefined' && audioContext) {
        try { audioContext.close().catch(() => {}); } catch (e) {}
        audioContext = null; analyserNode = null;
    }
    try { silenceDetectionActive = false; } catch (e) {}
    recordingStates[sectionKey] = false;
    if (activeRecordingSection === sectionKey) activeRecordingSection = null;
    hideFloatingStopButton();
    clearLimitTimer(sectionKey);
}

// Modified toggleRecording function with bitrate control
async function toggleRecording(sectionKey) {
    const btn = document.getElementById(`btn-${sectionKey}`);
    const icon = document.getElementById(`icon-${sectionKey}`);
    const text = document.getElementById(`text-${sectionKey}`);

    if (!recordingStates[sectionKey] && !currentSubmissionId) {
        // No active session — redirect to login
        alert('لطفاً ابتدا وارد شوید.');
        window.location.href = '/login';
        return;
    }

    if (!recordingStates[sectionKey]) {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            
            // Get best supported format for this browser
            const audioFormat = getBestAudioMimeType();
            
            // Create MediaRecorder with optimal settings
            const options = {
                mimeType: audioFormat.mime
            };
            
            // Add bitrate for formats that support it
            if (audioFormat.bitrate) {
                options.audioBitsPerSecond = audioFormat.bitrate;
                console.log(`Setting bitrate: ${audioFormat.bitrate/1000}kbps`);
            }
            
            mediaRecorder = new MediaRecorder(stream, options);
            
            // Store the format info for later
            mediaRecorder.audioFormat = audioFormat;
            audioChunks = [];

            mediaRecorder.ondataavailable = e => audioChunks.push(e.data);
            mediaRecorder.onstop = () => {
                // Capture-then-send: hold the blob for preview, send only on user action.
                const fmt = mediaRecorder.audioFormat || { mime: '', label: 'webm' };
                const audioBlob = new Blob(audioChunks, { type: fmt.mime || '' });
                lastAudioBySection[sectionKey] = audioBlob;
                lastAudioBySection[`${sectionKey}_format`] = fmt;
                onRecordingCaptured(sectionKey);
            };

            // Start recording with data collection every second
            mediaRecorder.start(1000);
            recordingStartTime = Date.now();
            silenceStartTime = null;
            silenceDetectionActive = true;

            // Volume meter setup (unchanged from your original)
            audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const source = audioContext.createMediaStreamSource(stream);
            analyserNode = audioContext.createAnalyser();
            analyserNode.fftSize = 256;
            source.connect(analyserNode);

            const scriptProcessor = audioContext.createScriptProcessor(256, 1, 1);
            analyserNode.connect(scriptProcessor);
            scriptProcessor.connect(audioContext.destination);

            scriptProcessor.onaudioprocess = (event) => {
                if (!silenceDetectionActive) return;
                const input = event.inputBuffer.getChannelData(0);
                let sum = 0;
                for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
                const rms = Math.sqrt(sum / input.length);

                const meterFill = document.getElementById('volume-meter-fill');
                if (meterFill) {
                    const displayPercent = Math.min((rms / 0.2) * 100, 100);
                    meterFill.style.height = displayPercent + '%';
                    if (rms < 0.005) meterFill.style.backgroundColor = '#ef4444';
                    else if (rms > 0.25) meterFill.style.backgroundColor = '#f97316';
                    else if (rms > 0.15) meterFill.style.backgroundColor = '#eab308';
                    else meterFill.style.backgroundColor = '#22c55e';
                }

                if (Date.now() - recordingStartTime < MIN_RECORDING_MS) return;

                if (rms < SILENCE_THRESHOLD) {
                    if (silenceStartTime === null) {
                        silenceStartTime = Date.now();
                    } else if (Date.now() - silenceStartTime > SILENCE_DURATION_MS) {
                        scriptProcessor.disconnect();
                        if (activeRecordingSection) toggleRecording(activeRecordingSection);
                    }
                } else {
                    silenceStartTime = null;
                }
            };

            recordingStates[sectionKey] = true;
            activeRecordingSection = sectionKey;
            delete limitHitBySection[sectionKey];
            const lp = document.getElementById(`limit-prompt-${sectionKey}`);
            if (lp) lp.style.display = 'none';
            stopPlayback(sectionKey);
            showFloatingStopButton();
            document.getElementById('volume-meter-fill').style.height = '0%';

            btn.classList.add('mic-recording');
            text.innerText = "توقف ضبط";
            icon.innerHTML = `<svg class="w-6 h-6" fill="currentColor" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>`;
            syncSectionControls(sectionKey, 'recording');
            startLimitTimer(sectionKey);
        } catch (err) {
            console.error("Mic access denied:", err);
            alert("خطا: اجازه دسترسی به میکروفون داده نشده است.");
            activeRecordingSection = null;
            hideFloatingStopButton();
            clearLimitTimer(sectionKey);
        }
    } else {
        // Manual stop = capture, not send. Sending happens via footer send button.
        stopRecordingTracks(sectionKey);
        btn.classList.remove('mic-recording');
        text.innerText = "در حال ذخیره ضبط...";
    }
}

// Modified sendAudioToServer to handle format info
async function sendAudioToServer(sectionKey, blob, audioFormat) {
    // Hold onto the recording so any failure can be retried without re-recording.
    if (blob) {
        lastAudioBySection[sectionKey] = blob;
        lastAudioBySection[`${sectionKey}_format`] = audioFormat;
    }
    
    const audioBlob = blob || lastAudioBySection[sectionKey];
    if (!audioBlob) {
        alert("صدای ضبط‌شده‌ای برای ارسال یافت نشد. لطفا دوباره ضبط کنید.");
        return;
    }

    const savedFormat = lastAudioBySection[`${sectionKey}_format`] || audioFormat || { label: 'webm', bitrate: 32000 };
    
    const formData = new FormData();
    // Use appropriate file extension based on format
    const fileExtension = savedFormat.label === 'm4a' ? 'm4a' : savedFormat.label;
    formData.append("audio", audioBlob, `voice.${fileExtension}`);
    formData.append("section_key", sectionKey);
    formData.append("audio_format", savedFormat.label);  // Send format info to server
    formData.append("bitrate", savedFormat.bitrate || '');  // Send bitrate for logging
    
    if (currentSubmissionId) formData.append("submission_id", currentSubmissionId);

    // Log the actual file size for debugging
    console.log(`Uploading ${savedFormat.label} (${savedFormat.bitrate ? savedFormat.bitrate/1000 + 'kbps' : 'uncompressed'}): ${(audioBlob.size/1024).toFixed(2)} KB`);

    try {
        const response = await fetch("/process-voice", { method: "POST", body: formData });
        const result = await response.json();

        if (result.error) {
            console.error("Server returned error:", result.error);
            offerAudioRetry(sectionKey, `خطا در پردازش صدا: ${result.error}`);
            return;
        }

        if (result.data) {
            // A new recording REPLACES this section's previous answers —
            // clear old state before applying, so options selected by the
            // older extraction (multiselect checkboxes, grouped rows) do not
            // survive alongside the new values.
            clearSectionAiState(sectionKey);

            // Update session context — map plain grouped v_codes to __0
            Object.entries(result.data).forEach(([vcode, val]) => {
                if (val !== null && val !== undefined) {
                    let ctxKey = vcode;
                    if (!/_\d+$/.test(vcode)) {
                        // Check if this plain vcode belongs to a group
                        for (const [gp, qs] of Object.entries(groupedQuestionsMap)) {
                            if (qs.some(q => q.v_code === vcode)) {
                                ctxKey = vcode + '_0';
                                break;
                            }
                        }
                    }
                    sessionContext[ctxKey] = String(val);
                }
            });

            // Track AI confidence per field for the final submit
            if (result.confidence) {
                Object.entries(result.confidence).forEach(([vcode, conf]) => {
                    if (conf !== null && conf !== undefined) {
                        let ctxKey = vcode;
                        if (!/_\d+$/.test(vcode)) {
                            for (const [gp, qs] of Object.entries(groupedQuestionsMap)) {
                                if (qs.some(q => q.v_code === vcode)) {
                                    ctxKey = vcode + '_0';
                                    break;
                                }
                            }
                        }
                        sessionConfidence[ctxKey] = conf;
                    }
                });
            }

            // Track why each field's confidence is below 1
            if (result.confidence_reasons) {
                Object.entries(result.confidence_reasons).forEach(([vcode, reason]) => {
                    if (reason) {
                        let ctxKey = vcode;
                        if (!/_\d+$/.test(vcode)) {
                            for (const [gp, qs] of Object.entries(groupedQuestionsMap)) {
                                if (qs.some(q => q.v_code === vcode)) {
                                    ctxKey = vcode + '_0';
                                    break;
                                }
                            }
                        }
                        sessionConfidenceReasons[ctxKey] = String(reason);
                    }
                });
            }

            applyAiResults(result.data, sectionKey);

            updateQuestionVisibility();
            updateProgressPanel();
            // (updateProgressPanel -> updateSectionDoneBadges marks this
            // section "تکمیل شد" only if ALL its questions are now answered)
            
            // Clear stored audio on success
            delete lastAudioBySection[sectionKey];
            delete lastAudioBySection[`${sectionKey}_format`];
            stopPlayback(sectionKey);
            syncSectionControls(sectionKey, 'idle');

            // Sanity check — fire-and-forget, NON-BLOCKING. The server queues
            // the AI pass and returns a check_id at once; we poll for the
            // result so the UI (and other users' requests) never wait on it.
            runSectionSanityCheck(sectionKey, result.confidence_reasons || {});
        }
    } catch (err) {
        console.error("Fetch error:", err);
        offerAudioRetry(sectionKey, "ارتباط با سرور با مشکل مواجه شد.");
    } finally {
        resetButtonUI(sectionKey);
        // Keep preview available on failure so the user can retry via footer send.
        if (lastAudioBySection[sectionKey]) syncSectionControls(sectionKey, 'recorded');
    }
}

// On a failed send the recording is still in memory; let the user retry it with
// one click instead of re-recording the whole section.
let pendingRetrySection = null;

function offerAudioRetry(sectionKey, message) {
    console.error('[sendAudioToServer]', message);
    if (!lastAudioBySection[sectionKey]) {
        showToast('ارسال صدای ضبط‌شده ناموفق بود. لطفاً دوباره ضبط کنید.');
        return;
    }
    pendingRetrySection = sectionKey;
    document.getElementById('audio-retry-message').textContent =
        'ارسال صدای ضبط‌شده با مشکل مواجه شد. صدای شما حفظ شده و می‌توانید دوباره تلاش کنید.';
    document.getElementById('audio-retry-modal').classList.add('open');
}

function retryAudioSend() {
    const sectionKey = pendingRetrySection;
    closeAudioRetryModal();
    if (!sectionKey) return;
    // Re-show the analyzing state, then resend the held blob.
    const text = document.getElementById(`text-${sectionKey}`);
    if (text) text.innerText = "در حال تحلیل...";
    syncSectionControls(sectionKey, 'sending');
    sendAudioToServer(sectionKey, null);
}

function closeAudioRetryModal() {
    document.getElementById('audio-retry-modal').classList.remove('open');
    pendingRetrySection = null;
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAudioRetryModal();
});

// Non-blocking error notice (auto-dismisses after 5 seconds).
function showToast(message) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `<svg class="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
    </svg>`;
    const span = document.createElement('span');
    span.textContent = message;
    toast.appendChild(span);
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transition = 'opacity 0.3s';
        setTimeout(() => toast.remove(), 300);
    }, 5000);
}

// ---------- Section sanity check (non-blocking) ----------
// The server queues the Gemini sanity pass and returns a check_id at once.
// We poll the result endpoint in the background; field workers keep working
// while it runs and warnings appear as soon as they are ready.
const SANITY_POLL_INTERVAL_MS = 2500;
const SANITY_POLL_MAX_MS = 120000;   // give up polling after 2 minutes

async function runSectionSanityCheck(sectionKey, confidenceReasons) {
    const startedAt = Date.now();
    try {
        const resp = await fetch("/check-section-anomalies", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                section_key: sectionKey,
                answers: Object.assign({}, crossFormContext, sessionContext),
                confidence_reasons: confidenceReasons || {},
                submission_id: currentSubmissionId
            })
        });
        const data = await resp.json();
        if (data.error || !data.check_id) {
            console.error("Section sanity check queue failed:", data.error || data);
            return;
        }

        const checkId = data.check_id;
        while (Date.now() - startedAt < SANITY_POLL_MAX_MS) {
            await new Promise(r => setTimeout(r, SANITY_POLL_INTERVAL_MS));
            let pollData;
            try {
                const pollResp = await fetch(`/check-section-anomalies/result/${checkId}`);
                pollData = await pollResp.json();
            } catch (pollErr) {
                console.error("Sanity check polling failed:", pollErr);
                return;
            }
            if (pollData.status === "pending") continue;
            if (pollData.status === "error") {
                console.error("Section sanity check failed:", pollData.error);
                return;
            }
            // status "done" — surface the warnings if the section is still the
            // one being looked at; re-recording replaces them anyway.
            if (pollData.warnings && pollData.warnings.length > 0) {
                pollData.warnings.forEach(w => {
                    addFieldWarning(w.v_code, w.message, w.severity);
                });
                applyFieldWarnings();
                updateSectionBadges();
                updateWarningPanel();
            }
            return;
        }
        console.warn("Sanity check timed out polling for result", checkId);
    } catch (err) {
        console.error("Section sanity check failed:", err);
    }
}

// ---------- Warning UI functions ----------
// Add a warning for a field without stacking duplicates: re-recording a section
// or re-running the final check must not repeat the same message.
function addFieldWarning(vcode, message, severity) {
    if (!vcode || !message) return;
    const list = fieldWarnings[vcode] || (fieldWarnings[vcode] = []);
    if (list.some(w => w.message === message)) return;
    list.push({ message, severity: severity || 'warning' });
}

function applyFieldWarnings() {
    // Remove old warning styles from all inputs and their parent labels
    document.querySelectorAll('.field-warning, .field-critical').forEach(el => {
        el.classList.remove('field-warning', 'field-critical');
    });

    Object.entries(fieldWarnings).forEach(([vcode, warnings]) => {
        if (warnings.length === 0 || vcode === 'general') return;

        const input = document.querySelector(`[data-vcode="${vcode}"]`);
        if (!input) return;

        const hasCritical = warnings.some(w => w.severity === 'critical');
        const className = hasCritical ? 'field-critical' : 'field-warning';

        if (input.type === 'radio' || input.type === 'checkbox') {
            // Style the visible label card
            const label = input.closest('label');
            if (label) {
                label.classList.add(className);
            }
        } else {
            // Text / numeric – style the input itself
            input.classList.add(className);
        }
    });
}

function updateSectionBadges() {
    document.querySelectorAll('section[id^="sect-"]').forEach(sectionEl => {
        const sectionKey = sectionEl.id.replace('sect-', '');
        let count = 0;

        // Get all unique v_codes in this section that have warnings
        const warnedVcodes = new Set();
        sectionEl.querySelectorAll('[data-vcode]').forEach(input => {
            const vcode = input.dataset.vcode;
            if (vcode !== 'general' && fieldWarnings[vcode] && fieldWarnings[vcode].length > 0) {
                warnedVcodes.add(vcode);
            }
        });
        count = warnedVcodes.size;   // one count per field, regardless of warning count

        const badge = document.getElementById(`badge-${sectionKey}`);
        if (badge) {
            badge.textContent = count > 0 ? count : '';
            badge.classList.toggle('active', count > 0);
        }
    });
}

function updateWarningPanel() {
    const totalWarnings = Object.values(fieldWarnings).reduce((sum, arr) => sum + arr.length, 0);
    const toggleBtn = document.getElementById('warning-toggle-btn');
    const countSpan = document.getElementById('warning-count');
    const listEl = document.getElementById('warning-list');

    if (totalWarnings > 0) {
        toggleBtn.style.display = 'flex';
        countSpan.textContent = totalWarnings;
        // Build warning list
        listEl.innerHTML = '';
        Object.entries(fieldWarnings).forEach(([vcode, warnings]) => {
            warnings.forEach(w => {
                listEl.innerHTML += `<div class="warning-item"><span class="vcode">${vcode}</span>: ${w.message}</div>`;
            });
        });
    } else {
        toggleBtn.style.display = 'none';
        listEl.innerHTML = '';
        listEl.classList.remove('active');
    }
}

function toggleWarningPanel() {
    const list = document.getElementById('warning-list');
    list.classList.toggle('active');
}

// ---------- Section state reset (a re-record replaces the section) ----------
// The server deletes and re-saves a section's responses on every new
// recording. Mirror that on the client: before applying the new extraction,
// clear every answer key and input belonging to this section, so options
// selected by the OLDER extraction (multiselect checkboxes, surplus grouped
// rows, N/A tags) do not survive a re-record.
function clearSectionAiState(sectionKey) {
    const sect = document.getElementById(`sect-${sectionKey}`);
    if (!sect) return;

    // Every vcode rendered in this section (grouped inputs are indexed M3_0…)
    const vcodes = new Set();
    sect.querySelectorAll('[data-vcode]').forEach(input => {
        const vc = input.dataset.vcode;
        if (vc) vcodes.add(vc);
    });

    // Drop answer/confidence keys for these vcodes and their base forms
    // (a previous extraction may have stored "M3" for a grouped question).
    const isSectionKey = k => vcodes.has(k) || vcodes.has(k.replace(/_\d+$/, ''));
    [sessionContext, sessionConfidence, sessionConfidenceReasons, fieldWarnings].forEach(store => {
        Object.keys(store).forEach(k => {
            if (isSectionKey(k)) delete store[k];
        });
    });

    // Clear the rendered inputs (checkboxes/radios unselected, values empty).
    // Visibility/disabled state is re-resolved by updateQuestionVisibility().
    sect.querySelectorAll('input[data-vcode], select[data-vcode], textarea[data-vcode]').forEach(input => {
        if (input.type === 'checkbox' || input.type === 'radio') {
            input.checked = false;
        } else {
            input.value = '';
        }
        delete input.dataset.na;
    });

    applyFieldWarnings();
    updateSectionBadges();
    updateWarningPanel();
}

// ---------- Apply AI results (unchanged) ----------
function applyAiResults(data, sectionKey) {
    // Handle grouped (indexed) answers
    applyGroupedAiResults(data, sectionKey);

    Object.keys(data).forEach(vCode => {
        // Skip grouped v_codes (already handled above)
        if (/_\d+$/.test(vCode)) return;
        const val = data[vCode];
        if (val === null || val === undefined) return;

        // "N/A" = the AI judged this question not applicable (e.g. never
        // smoked → quit age). Tag the inputs instead of filling a value.
        if (val === 'N/A') {
            document.querySelectorAll(`[data-vcode="${vCode}"]`).forEach(input => {
                input.dataset.na = '1';
                if (input.type !== 'radio' && input.type !== 'checkbox') {
                    if (input.dataset.origPlaceholder === undefined) {
                        input.dataset.origPlaceholder = input.placeholder || '';
                    }
                    input.value = '';
                    input.placeholder = 'غیرمرتبط';
                }
                input.classList.add('ai-updated');
            });
            return;
        }

        const inputsForVCode = document.querySelectorAll(`[data-vcode="${vCode}"]`);
        const isMultiSelect = inputsForVCode.length > 0 && inputsForVCode[0].type === 'checkbox';
        if (isMultiSelect) {
            const codesSet = new Set(String(val).split(',').map(c => c.trim()).filter(Boolean));
            inputsForVCode.forEach(input => {
                if (input.type === 'checkbox') {
                    const shouldCheck = codesSet.has(input.value);
                    input.checked = shouldCheck;
                    const lbl = input.closest('label');
                    if (shouldCheck && lbl) lbl.classList.add('ai-updated');
                    setTimeout(() => { if (lbl) lbl.classList.remove('ai-updated'); }, 3000);
                }
            });
        } else {
            const inputs = document.querySelectorAll(`[data-vcode="${vCode}"]`);
            inputs.forEach(input => {
                if (input.type === 'radio') {
                    const shouldCheck = input.value == val;
                    input.checked = shouldCheck;
                    const lbl = input.closest('label');
                    if (lbl) {
                        if (shouldCheck) lbl.classList.add('ai-updated');
                        setTimeout(() => lbl.classList.remove('ai-updated'), 3000);
                    }
                } else {
                    input.value = String(val);
                    input.classList.add('ai-updated');
                    setTimeout(() => {
                        input.classList.remove('ai-updated');
                        if (input.closest('label')) input.closest('label').classList.remove('ai-updated');
                    }, 3000);
                }
            });
        }
    });
}

function resetButtonUI(sectionKey) {
    const btn = document.getElementById(`btn-${sectionKey}`);
    const icon = document.getElementById(`icon-${sectionKey}`);
    const text = document.getElementById(`text-${sectionKey}`);
    if (!btn || !icon || !text) return;

    btn.className = "flex items-center gap-2 px-5 py-2.5 bg-gray-100 rounded-2xl hover:bg-gray-200 transition-all group";
    // Top button mirrors the footer: after a capture it offers re-record.
    text.innerText = lastAudioBySection[sectionKey] ? "ضبط مجدد" : "ثبت با صدا";
    icon.innerHTML = `<svg class="w-6 h-6 text-gray-500 group-hover:text-blue-600" fill="currentColor" viewBox="0 0 24 24">
        <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/>
        <path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/>
    </svg>`;
}

// ---------- Manual Input Listener (clears field warnings on change) ----------
document.addEventListener('change', function(event) {
    const input = event.target;
    if (!input.dataset.vcode) return;

    // Collect grouped answers first
    collectGroupedAnswers();

    const vcode = input.dataset.vcode;
    let value;
    if (input.type === 'checkbox') {
        const checkboxes = document.querySelectorAll(`input[type="checkbox"][data-vcode="${vcode}"]:checked`);
        value = Array.from(checkboxes).map(cb => cb.value).join(',');
    } else if (input.type === 'radio') {
        if (input.checked) value = input.value;
        else return;
    } else {
        value = input.value;
    }

    sessionContext[vcode] = value;
    // A manual answer overrides any AI "not applicable" marking.
    delete input.dataset.na;
    // Remove warnings for this field when user manually edits
    delete fieldWarnings[vcode];
    applyFieldWarnings();
    updateSectionBadges();
    updateWarningPanel();

    updateQuestionVisibility();
    updateProgressPanel();
});


let finalSanityDone = false;
let allQuestionsAnswered = false;

async function submitFinalForm() {
    if (!currentSubmissionId) {
        alert('هنوز نشست پرسشنامه شروع نشده است. لطفاً صفحه را مجدداً بارگذاری کنید.');
        return;
    }

    const partial = !allQuestionsAnswered;
    const submitBtn = document.getElementById('panel-submit-btn');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = `<span class="flex items-center justify-center gap-2">
            <svg class="animate-spin h-4 w-4" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
            ${partial ? 'در حال ذخیره...' : 'در حال بررسی...'}
        </span>`;
    }

    try {
        if (!partial && !finalSanityDone) {
            const finalResp = await fetch('/check-final-anomalies', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    submission_id: currentSubmissionId,
                    answers: Object.assign({}, crossFormContext, sessionContext),
                    confidence_reasons: sessionConfidenceReasons,
                })
            });
            const finalData = await finalResp.json();
            const warnings = (!finalData.error && finalData.warnings) ? finalData.warnings : [];
            warnings.forEach(w => {
                addFieldWarning(w.v_code, w.message, w.severity);
            });
            finalSanityDone = true;

            if (warnings.length > 0) {
                applyFieldWarnings();
                updateSectionBadges();
                updateWarningPanel();
                const list = document.getElementById('warning-list');
                if (list) list.classList.add('active');
                // Scroll to the first flagged field so the user sees it.
                const first = warnings.find(w => w.v_code && w.v_code !== 'general');
                const el = first ? document.querySelector(`[data-vcode="${first.v_code}"]`) : null;
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                showToast(`${warnings.length} هشدار یافت شد — فیلدهای مشخص‌شده را در صورت نیاز اصلاح کنید و دوباره ثبت کنید.`);
                return; // don't save yet; next click saves without re-checking
            }
        }

        // Collect grouped answers before submit
        collectGroupedAnswers();

        // Build answer payload — group indexed keys under their base v_code
        const answersPayload = {};
        Object.entries(sessionContext).forEach(([key, val]) => {
            const match = key.match(/^(.+?)_(\d+)$/);
            if (match) {
                answersPayload[key] = val;
            } else {
                answersPayload[key] = val;
            }
        });

        const res = await fetch('/complete-submission', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                submission_id: currentSubmissionId,
                answers: answersPayload,
                confidence: sessionConfidence,
                partial: partial,
            })
        });
        const data = await res.json();
        if (data.error) {
            if (data.unanswered) {
                allQuestionsAnswered = false;
                updateProgressPanel();
                alert(`ثبت نهایی ممکن نیست: ${data.error}`);
                return;
            }
            alert(`خطا در ثبت نهایی: ${data.error}`);
            return;
        }
        if (data.status === 'draft') {
            try { sessionStorage.setItem('vcr_flash', `پاسخ‌های شما ذخیره شد  — از داشبورد می‌توانید به پاسخ دادن ادامه دهید.`); } catch (e) { /* ignore */ }
            currentSubmissionId = null;
            finalSanityDone = false;
            window.location.href = '/dashboard';
            return;
        }
        let msg = `اطلاعات با موفقیت ثبت شد. (${data.saved} پاسخ ذخیره شد)`;
        if (data.health_check && data.health_check.check_id) {
            msg += data.health_check.existing ? "\nچکاپ شما قبلاً ایجاد شده است." : "\n✓ چکاپ سلامت شما ایجاد شد — در داشبورد قابل مشاهده است.";
        }
        // No blocking alert — hand the message to the dashboard, which shows it
        // as a toast in the bottom-right corner after the redirect.
        try { sessionStorage.setItem('vcr_flash', msg); } catch (e) { /* ignore */ }
        if (data.health_check && data.health_check.check_id && !data.health_check.existing) {
            window.location.href = `/health-check/${data.health_check.check_id}`;
            return;
        }
        // Submission complete & responses saved in DB — return to the dashboard
        // (the health-check branch above keeps its own redirect target)
        currentSubmissionId = null;
        finalSanityDone = false;
        window.location.href = '/dashboard';
    } catch (err) {
        console.error('complete-submission failed:', err);
        alert('ارتباط با سرور با مشکل مواجه شد.');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            // Rebuild the two-state button (icon/color/label) from progress data.
            updateProgressPanel();
        }
    }
}