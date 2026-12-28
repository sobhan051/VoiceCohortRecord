"""Questionnaire flow: form structure, voice processing, anomaly checks,
and submission lifecycle."""
import json
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime

from app.services.audio_processor import process_audio_file
from fastapi import APIRouter, Depends, File, Form, UploadFile, BackgroundTasks
from sqlalchemy import and_, desc
from sqlalchemy.orm import Session

from app import models
from app.core.config import UPLOAD_DIR
from app.db.session import get_db, SessionLocal
from app.services.ai_engine import PromptGenerator, get_last_usage
from app.services.visibility import normalize_answers
from app.services.responses import upsert_response, delete_section_responses

from app.services.health_check import (
    queue_user_health_check,
    is_health_check_eligible,
)

router = APIRouter()


def accumulate_token_usage(current, usage):
    """Add an (input, output) usage tuple onto the stored "input,output" string.

    ``current`` is the existing submissions.token_used value (or None).
    Returns the new "input,output" string with the usage SUMMED onto whatever
    was already recorded for this submission.
    """
    try:
        parts = str(current or "0,0").split(",")
        cur_in = int(parts[0]) if parts and parts[0].strip() else 0
        cur_out = int(parts[1]) if len(parts) > 1 and parts[1].strip() else 0
    except (ValueError, TypeError):
        cur_in = cur_out = 0
    return f"{cur_in + usage[0]},{cur_out + usage[1]}"


@router.get("/get-form-structure")
def get_form(form_id: str = None, db: Session = Depends(get_db)):
    form_obj = None
    if form_id:
        try:
            fid = int(form_id)
            form_obj = db.query(models.Form).filter(models.Form.form_id == fid).first()
        except ValueError:
            pass

    query = db.query(models.Section)
    if form_id:
        try:
            fid = int(form_id)
            query = query.filter(models.Section.form_id == fid)
        except ValueError:
            pass
    sections = query.order_by(models.Section.sort_order).all()
    result = []
    for s in sections:
        qs = db.query(models.Question).filter(
            models.Question.section_id == s.section_id
        ).order_by(models.Question.sort_order).all()
        result.append({
            "section_key": s.section_key,
            "name_fa": s.name_fa,
            "depends_on_vcode": s.depends_on_vcode,
            "depends_on_value": s.depends_on_value,
            "max_recording_seconds": getattr(s, "max_recording_seconds", None) or 300,
            "questions": qs
        })

    if form_obj:
        return {
            "form_id": form_obj.form_id,
            "form_name": form_obj.form_name,
            "sections": result
        }
    return result


# ---------------- Section sanity check (non-blocking) ----------------
# The sanity pass calls Gemini, which can take tens of seconds. Running it
# inside the request would hold the worker (and previously the whole event
# loop) hostage. Instead, the POST endpoint validates and queues the job,
# returning a check_id immediately; the client polls the result endpoint.

_anomaly_jobs = {}                 # check_id -> {"status", "warnings"/"error", ...}
_anomaly_jobs_lock = threading.Lock()
_ANOMALY_JOB_TTL_SECONDS = 600     # finished jobs are forgotten after 10 min


def _purge_old_anomaly_jobs():
    """Drop finished jobs older than the TTL (called under the lock)."""
    cutoff = time.time() - _ANOMALY_JOB_TTL_SECONDS
    for cid in [
        cid for cid, job in _anomaly_jobs.items()
        if job.get("status") in ("done", "error") and job.get("finished_at", 0) < cutoff
    ]:
        _anomaly_jobs.pop(cid, None)


def _run_section_anomaly_job(check_id, filtered_answers, questions_meta,
                             confidence_reasons, transcript, submission_id):
    """Background worker: run the AI sanity pass and record its warnings.

    Runs on its own thread with its own DB session (needed only for the
    best-effort token-usage bookkeeping), so the request path is never
    blocked by the AI call.
    """
    try:
        warnings = PromptGenerator.check_anomalies(
            filtered_answers, questions_meta, confidence_reasons, transcript
        )
        # Token usage of this sanity check, stored as "input,output" on the
        # submission — summed onto any previously recorded usage. Best-effort
        # bookkeeping: never let it fail the anomaly check itself.
        if submission_id:
            usage = get_last_usage()
            if usage:
                job_db = SessionLocal()
                try:
                    sub = job_db.query(models.Submission).filter(
                        models.Submission.submission_id == int(submission_id)
                    ).first()
                    if sub:
                        sub.token_used = accumulate_token_usage(sub.token_used, usage)
                        job_db.commit()
                except Exception:
                    job_db.rollback()
                finally:
                    job_db.close()
        with _anomaly_jobs_lock:
            job = _anomaly_jobs.get(check_id)
            if job is not None:
                job["status"] = "done"
                job["warnings"] = warnings or []
                job["finished_at"] = time.time()
    except Exception as e:
        print(f"Per‑section anomaly check error: {e}")
        with _anomaly_jobs_lock:
            job = _anomaly_jobs.get(check_id)
            if job is not None:
                job["status"] = "error"
                job["error"] = str(e)
                job["finished_at"] = time.time()


@router.post("/check-section-anomalies")
def check_section_anomalies(
    payload: dict,   # expects { "section_key": "...", "answers": {...} }
    db: Session = Depends(get_db)
):
    """Queue a per-section sanity pass and return immediately.

    Returns ``{"check_id": ..., "status": "queued"}``; the warnings are
    fetched afterwards from
    ``GET /check-section-anomalies/result/{check_id}``.
    """
    section_key = payload.get("section_key")
    answers = payload.get("answers", {})
    confidence_reasons = payload.get("confidence_reasons", None)
    submission_id = payload.get("submission_id", None)

    if not section_key:
        return {"error": "section_key is required"}

    # Find the section
    section = db.query(models.Section).filter(
        models.Section.section_key == section_key
    ).first()
    if not section:
        return {"error": "Section not found"}

    # Get questions for that section
    questions = db.query(models.Question).filter(
        models.Question.section_id == section.section_id
    ).all()

    # Cross-form parents: evaluate against the user's other forms too.
    # Client payload wins; this only affects applicability, not persistence.
    try:
        from app.services.forms import get_cross_form_answers as _xfa
        _sub = None
        if submission_id:
            _sub = db.query(models.Submission).filter(
                models.Submission.submission_id == int(submission_id)).first()
        if _sub is not None:
            _merged = _xfa(db, _sub.user_id, exclude_submission_id=_sub.submission_id)
            _merged.update(answers or {})
            answers = _merged
    except Exception:
        pass

    normalized_answers, applicable_map = normalize_answers(questions, answers)


    questions_meta = [
        {
            "v_code": q.v_code,
            "question_text_fa": q.question_text_fa,
            "response_type": q.response_type,
            "unit": q.unit,
            "coding_options": q.coding_options,
        }
        for q in questions
        if applicable_map.get(q.v_code, True)
    ]

    relevant_vcodes = {q.v_code for q in questions}
    filtered_answers = {v: normalized_answers[v] for v in relevant_vcodes if v in normalized_answers}

    transcript = None
    if submission_id:
        try:
            saved = db.query(models.Response).filter(
                and_(
                    models.Response.submission_id == int(submission_id),
                    models.Response.transcript.isnot(None),
                    models.Response.v_code.in_(list(relevant_vcodes)),
                )
            ).order_by(
                desc(models.Response.processed_at),
                desc(models.Response.response_id),
            ).limit(1).first()

            if saved and saved.transcript:
                transcript = saved.transcript
        except (ValueError, AttributeError):
            pass

    # Queue the AI sanity pass on a background thread and return at once.
    check_id = uuid.uuid4().hex
    with _anomaly_jobs_lock:
        _purge_old_anomaly_jobs()
        _anomaly_jobs[check_id] = {"status": "pending"}

    # Daemon thread: never blocks the request, dies with the process.
    threading.Thread(
        target=_run_section_anomaly_job,
        args=(check_id, filtered_answers, questions_meta,
              confidence_reasons, transcript, submission_id),
        daemon=True,
        name=f"sanity-{check_id[:8]}",
    ).start()

    return {"check_id": check_id, "status": "queued"}


@router.get("/check-section-anomalies/result/{check_id}")
def check_section_anomalies_result(check_id: str):
    """Poll the status of a queued section sanity check.

    Returns ``{"status": "pending"}`` while the AI call runs, then
    ``{"status": "done", "warnings": [...]}`` or
    ``{"status": "error", "error": ...}``.
    """
    with _anomaly_jobs_lock:
        job = _anomaly_jobs.get(check_id)
        if job is None:
            return {"status": "error", "error": "check not found (expired or unknown)"}
        if job["status"] == "done":
            out = {"status": "done", "warnings": job.get("warnings", [])}
        elif job["status"] == "error":
            out = {"status": "error", "error": job.get("error", "unknown error")}
        else:
            out = {"status": "pending"}
    return out


@router.post("/check-final-anomalies")
def check_final_anomalies(
    payload: dict,   # { "submission_id": "...", "answers": {...}, "confidence_reasons": {...} }
    db: Session = Depends(get_db)
):
    """Form-level cross-section sanity pass, run at submit time.

    Gathers every answered field for the submission (grouping them by section,
    with the question context + option-code meanings) plus the verbatim
    transcripts of every recorded section, then asks the model to flag
    contradictions or unsafe combinations that span sections.
    """
    submission_id = payload.get("submission_id")
    answers = payload.get("answers", {}) or {}
    confidence_reasons = payload.get("confidence_reasons", {}) or {}
    if not submission_id:
        return {"error": "submission_id الزامی است"}
    try:
        sub_id = int(submission_id)
    except (ValueError, TypeError):
        return {"error": "شناسه ثبت نامعتبر است"}

    submission = db.query(models.Submission).filter(
        models.Submission.submission_id == sub_id
    ).first()
    if not submission:
        return {"error": "ثبت مورد نظر یافت نشد"}

    # Question + section metadata so we can group by section and decode options.
    questions_by_id = {q.question_id: q for q in db.query(models.Question).all()}
    sections_by_id = {s.section_id: s for s in db.query(models.Section).all()}

    # v_code -> question, and v_code -> section_key (via question.section_id).
    vcode_to_question = {q.v_code: q for q in questions_by_id.values()}
    vcode_to_section = {
        vc: sections_by_id[q.section_id].section_key
        for vc, q in vcode_to_question.items()
        if q.section_id in sections_by_id
    }

    # Evaluate dependencies with cross-form parents included; report only
    # on this submission's own answers.
    from app.services.forms import get_cross_form_answers
    _client_keys = set((answers or {}).keys())
    _eval = dict(get_cross_form_answers(db, submission.user_id, exclude_submission_id=sub_id))
    _eval.update(answers or {})
    normalized_answers, applicable_map = normalize_answers(
        list(vcode_to_question.values()), _eval
    )
    normalized_answers = {k: v for k, v in normalized_answers.items() if k in _client_keys}

    # Group the current answer set by section for the model.
    all_questions_meta = {}
    for vc, val in normalized_answers.items():
        if val is None or val == "":
            continue
        q = vcode_to_question.get(vc)
        if not q:
            continue
        if applicable_map.get(vc, True) is False:
            continue
        sk = vcode_to_section.get(vc, "سایر")
        all_questions_meta.setdefault(sk, []).append({
            "v_code": q.v_code,
            "question_text_fa": q.question_text_fa,
            "response_type": q.response_type,
            "unit": q.unit,
            "coding_options": q.coding_options,
        })

    # No transcripts here by design: answers may contain manual corrections
    # of misheard values, and stale speech must never be judged against them.
    # (Transcripts are only used by the per-section check on fresh extractions.)
    try:
        warnings = PromptGenerator.check_final_anomalies(
            normalized_answers, all_questions_meta, confidence_reasons
        )
        # Token usage of this final sanity pass, stored as "input,output" —
        # summed onto any previously recorded usage.
        usage = get_last_usage()
        if usage:
            submission.token_used = accumulate_token_usage(submission.token_used, usage)
            db.commit()
        return {"warnings": warnings}
    except Exception as e:
        print(f"Final anomaly check error: {e}")
        return {"error": str(e)}


@router.post("/start-submission")
def start_submission(
    payload: dict,   # { "user_id": "..." }  OR  { "user": { first_name, last_name, national_code, phone_number } }
    db: Session = Depends(get_db)
):
    """Create (or reuse) a respondent and open a draft submission for them.

    Returns the submission_id the questionnaire then attaches every answer to.
    """
    user = None

    # Path 1: an existing user was selected by id
    user_id = payload.get("user_id")
    if user_id:
        try:
            user = db.query(models.User).filter(models.User.user_id == int(user_id)).first()
        except (ValueError, AttributeError, TypeError):
            return {"error": "شناسه کاربر نامعتبر است"}
        if not user:
            return {"error": "کاربر یافت نشد"}

    # Path 2: inline user data — reuse by national_code (unique) or create
    if user is None:
        info = payload.get("user") or {}
        national_code = (info.get("national_code") or "").strip()
        if not national_code:
            return {"error": "کد ملی الزامی است"}

        user = db.query(models.User).filter(
            models.User.national_code == national_code
        ).first()
        if user is None:
            user = models.User(
                first_name=info.get("first_name"),
                last_name=info.get("last_name"),
                national_code=national_code,
                phone_number=info.get("phone_number"),
                role=info.get("role", 1),
            )
            db.add(user)
            db.flush()  # populate user_id without ending the transaction
    form = None
    form_id = payload.get("form_id")
    if form_id:
        try:
            form = db.query(models.Form).filter(models.Form.form_id == int(form_id)).first()
        except (ValueError, AttributeError, TypeError):
            return {"error": "شناسه فرم نامعتبر است"}
        if not form:
            return {"error": "فرم یافت نشد"}
    if form is None:
        from app.services.forms import is_form_fully_completed, locked_by_earlier_forms
        for f in db.query(models.Form).order_by(models.Form.sort_order, models.Form.form_id).all():
            if not locked_by_earlier_forms(db, user.user_id, f.form_id):
                form = f
                break
        if form is None:  # every form locked (shouldn't happen: first form has no predecessors)
            form = db.query(models.Form).order_by(models.Form.sort_order).first()
    if form is None:
        return {"error": "هیچ فرمی تعریف نشده است"}

    # Form sequence gate: earlier forms must be fully completed first.
    from app.services.forms import locked_by_earlier_forms
    blocked = locked_by_earlier_forms(db, user.user_id, form.form_id)
    if blocked:
        names = " و ".join(f.form_name for f in blocked)
        return {
            "error": f"برای شروع «{form.form_name}» ابتدا باید فرم «{names}» را کامل کنید",
            "locked": True,
        }

    submission = db.query(models.Submission).filter(
        and_(
            models.Submission.user_id == user.user_id,
            models.Submission.form_id == form.form_id,
        )
    ).order_by(desc(models.Submission.created_at)).first()

    if submission is None:
        submission = models.Submission(
            user_id=user.user_id, form_id=form.form_id, status="draft"
        )
        db.add(submission)
    elif submission.status != "draft":
        submission.status = "draft"

    db.commit()
    db.refresh(submission)


    saved_responses = db.query(models.Response).filter(
        models.Response.submission_id == submission.submission_id
    ).order_by(
        models.Response.processed_at.asc(),
        models.Response.response_id.asc(),
    ).all()

    section_key_by_qid = {}
    if saved_responses:
        section_by_id = {s.section_id: s.section_key for s in db.query(models.Section).all()}
        for q in db.query(models.Question).all():
            section_key_by_qid[q.question_id] = section_by_id.get(q.section_id)

    answers = {}
    confidence = {}
    answered_sections = set()
    for r in saved_responses:
        if r.extracted_value is None:
            continue
        # Use indexed key for grouped responses (e.g., D1_0, D1_1)
        answer_key = f"{r.v_code}_{r.group_index}" if r.group_index is not None else r.v_code
        answers[answer_key] = r.extracted_value
        if r.ai_confidence is not None:
            confidence[answer_key] = r.ai_confidence
        sk = section_key_by_qid.get(r.question_id)
        if sk:
            answered_sections.add(sk)

    # Cross-form context (read-only): parents living in another form the
    # user filled previously. Current submission wins; never persisted
    # from this payload — the client keeps it separate so submit only
    # sends current-form answers.
    from app.services.forms import get_cross_form_answers
    cross_form_answers = get_cross_form_answers(
        db, user.user_id, exclude_submission_id=submission.submission_id)
    for k in list(cross_form_answers):
        if k in answers:
            del cross_form_answers[k]

    return {
        "submission_id": str(submission.submission_id),
        "user_id": str(user.user_id),
        "user_name": f"{user.first_name or ''} {user.last_name or ''}".strip(),
        "national_code": user.national_code,
        "form_id": str(form.form_id),
        "form_name": form.form_name,
        "status": submission.status,
        "answers": answers,
        "confidence": confidence,
        "answered_sections": sorted(answered_sections),
        "cross_form_answers": cross_form_answers,
    }


def _maybe_trigger_health_check(db, background_tasks, user_id):
    """Queue the AI health check when every form is complete and none exists.

    Idempotent: skipped when a HealthCheck row already exists, and the queue
    dedupes per user. Returns the ``health_check`` payload fragment for the
    API response, or None.
    """
    try:
        existing = (
            db.query(models.HealthCheck)
            .filter(models.HealthCheck.user_id == user_id)
            .first()
        )
        if existing:
            return {"check_id": str(existing.check_id), "existing": True}
        if is_health_check_eligible(db, user_id):
            if queue_user_health_check(background_tasks, user_id):
                return {"status": "queued"}
    except Exception as e:
        print(f"[health trigger] failed: {e}")
    return None


@router.post("/complete-submission")
def complete_submission(
    payload: dict,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db)
):
    """Persist the final answer set (including manually typed fields) and mark
    the submission completed."""
    submission_id = payload.get("submission_id")
    if not submission_id:
        return {"error": "submission_id الزامی است"}
    try:
        sub_id = int(submission_id)
    except (ValueError, TypeError):
        return {"error": "شناسه ثبت نامعتبر است"}

    submission = db.query(models.Submission).filter(
        models.Submission.submission_id == sub_id
    ).first()
    if not submission:
        return {"error": "ثبت مورد نظر یافت نشد"}

    answers = payload.get("answers", {}) or {}
    confidence = payload.get("confidence", {}) or {}

    # Cache questions by v_code so manual-only fields still link to their question
    questions = {q.v_code: q for q in db.query(models.Question).all()}

    # Dependency context includes parents from other forms; only the
    # client's own keys are persisted below so cross-form values are
    # never duplicated into this submission.
    from app.services.forms import get_cross_form_answers
    _client_keys = set(answers.keys())
    _eval_answers = dict(get_cross_form_answers(
        db, submission.user_id, exclude_submission_id=sub_id))
    _eval_answers.update(answers)
    answers, _applicable_map = normalize_answers(list(questions.values()), _eval_answers)
    answers = {k: v for k, v in answers.items() if k in _client_keys}

    saved = 0
    for v_code, value in answers.items():
        if value is None or value == "":
            continue

        # Handle grouped v_codes (e.g., "D1_0", "D1_1")
        match = re.match(r'^(.+?)_(\d+)$', v_code)
        if match:
            base_vcode = match.group(1)
            group_idx = int(match.group(2))
            q = questions.get(base_vcode)
            existing = db.query(models.Response).filter(
                and_(
                    models.Response.submission_id == sub_id,
                    models.Response.v_code == base_vcode,
                    models.Response.group_index == group_idx,
                )
            ).first()
            is_voice = bool(existing.is_voice) if existing and str(existing.extracted_value) == str(value) else False
            upsert_response(
                db, sub_id, q, base_vcode, value,
                is_voice=is_voice,
                confidence=confidence.get(v_code),
                group_index=group_idx,
            )
        else:
            q = questions.get(v_code)
            existing = db.query(models.Response).filter(
                and_(
                    models.Response.submission_id == sub_id,
                    models.Response.v_code == v_code,
                )
            ).first()
            # Don't downgrade a voice answer to manual unless the value actually changed
            is_voice = bool(existing.is_voice) if existing and str(existing.extracted_value) == str(value) else False
            upsert_response(
                db, sub_id, q, v_code, value,
                is_voice=is_voice,
                confidence=confidence.get(v_code),
            )
        saved += 1

    partial = bool(payload.get("partial"))

    if partial:
        db.flush()
        from app.services.forms import get_form_completion
        comp = get_form_completion(db, submission.user_id, submission.form_id)
        if comp["fully_completed"]:
            submission.status = "completed"
        else:
            submission.status = "draft"
        submission.updated_at = datetime.now()
        db.commit()
        out = {
            "success": True,
            "status": submission.status,
            "saved": saved,
            "submission_id": str(sub_id),
            "unanswered": comp["required_total"] - comp["answered"],
        }
        # The partial save can still COMPLETE the form server-side (the client
        # counts optional questions too). Trigger the health check here as
        # well, otherwise a form finished this way never queues it.
        if submission.status == "completed":
            hi = _maybe_trigger_health_check(db, background_tasks, submission.user_id)
            if hi:
                out["health_check"] = hi
        return out

    from app.services.forms import get_form_completion
    db.flush()  # make the just-saved answers visible to the completion query
    comp = get_form_completion(db, submission.user_id, submission.form_id)
    if not comp["fully_completed"]:
        remaining = comp["required_total"] - comp["answered"]
        submission.status = "draft"
        submission.updated_at = datetime.now()
        db.commit()
        return {
            "error": f"{remaining} سوال الزامی هنوز بی‌پاسخ است — برای ثبت نهایی باید به همه سوالات الزامی پاسخ دهید",
            "unanswered": remaining,
            "status": "draft",
        }

    submission.status = "completed"
    submission.updated_at = datetime.now()
    db.commit()

    # --- Health check trigger: queued, non-blocking ---
    health_info = _maybe_trigger_health_check(db, background_tasks, submission.user_id)

    out = {"success": True, "submission_id": str(sub_id), "saved": saved}
    if health_info:
        out["health_check"] = health_info
    return out


@router.post("/process-voice")
def process_voice(
    section_key: str = Form(...),
    audio: UploadFile = File(...),
    submission_id: str = Form(None),
    audio_format: str = Form(None),
    bitrate: str = Form(None),       
    db: Session = Depends(get_db)
):
    # Log the incoming format for debugging
    print(f"Received audio: {audio.filename}")
    print(f"   Content-Type: {audio.content_type}")
    print(f"   Format: {audio_format}")
    print(f"   Bitrate: {bitrate}")
    print(f"   Size: {audio.size / 1024:.2f} KB")
    
    # Supported audio formats
    SUPPORTED_MIME_TYPES = {
        'audio/webm': 'webm',
        'audio/mp4': 'm4a',
        'audio/ogg': 'ogg',
        'audio/wav': 'wav',
        'audio/mpeg': 'mp3',
    }
    
    if audio.content_type not in SUPPORTED_MIME_TYPES:
        return {"error": f"فرمت صوتی پشتیبانی نمی‌شود. فرمت‌های مجاز: WebM, M4A, OGG, WAV"}
    
    # Find section & questions
    section = db.query(models.Section).filter(
        models.Section.section_key == section_key
    ).first()
    if not section:
        return {"error": "سکشن مورد نظر یافت نشد"}

    # Resolve the target submission
    sub_id = None
    submission = None
    if submission_id:
        try:
            sub_id = int(submission_id)
        except (ValueError, TypeError):
            return {"error": "شناسه ثبت نامعتبر است"}
        submission = db.query(models.Submission).filter(
            models.Submission.submission_id == sub_id
        ).first()
        if not submission:
            return {"error": "ثبت مورد نظر یافت نشد"}

    questions = db.query(models.Question).filter(
        models.Question.section_id == section.section_id
    ).all()

    # Save audio with original extension
    ext = SUPPORTED_MIME_TYPES[audio.content_type]
    unique_filename = f"{uuid.uuid4()}.{ext}"
    file_path = os.path.join(UPLOAD_DIR, unique_filename)

    with open(file_path, "wb") as buffer:
        shutil.copyfileobj(audio.file, buffer)

    try:
        result = PromptGenerator.process_audio(file_path, questions)
        # Token usage of the full voice process (audio sent -> JSON responses),
        # stored as "input,output" — SUMMED onto any previously recorded usage.
        if submission is not None:
            usage = get_last_usage()
            if usage:
                submission.token_used = accumulate_token_usage(submission.token_used, usage)
        extracted_data = result.get('data', {})
        transcript_text = result.get('transcript', '')
        confidence_map = result.get('confidence', {}) or {}
        merged = {}
        if sub_id:
            for r in db.query(models.Response).filter(
                models.Response.submission_id == sub_id
            ).all():
                if r.extracted_value is not None:
                    merged[r.v_code] = r.extracted_value
        new_values = {k: v for k, v in extracted_data.items() if v is not None}
        # The full answer set (old responses + new extraction) is used ONLY as
        # context for dependency resolution — never persisted as-is.
        merged.update(new_values)
        if submission is not None:
            try:
                from app.services.forms import get_cross_form_answers as _xfa2
                _x = _xfa2(db, submission.user_id, exclude_submission_id=sub_id)
                _x.update(merged)
                merged = _x
            except Exception:
                pass
        context, _applicable_map = normalize_answers(questions, merged)

        # Persist ONLY what the new recording actually produced. The section's
        # previous responses are deleted below, so old values must not be
        # resurrected here — otherwise a re-recorded multiselect keeps the
        # options selected by the older extraction that the new recording did
        # not mention.
        section_vcodes = {q.v_code for q in questions}
        filtered_data = {}
        for k, v in new_values.items():
            # A value the dependency rules rule out becomes N/A.
            filtered_data[k] = (
                "N/A" if str(context.get(k, v)).strip().upper() == "N/A" else v
            )
        # Keep N/A flags the NEW context forces for section questions the
        # recording did not mention (e.g. a parent answer changed).
        for k, v in context.items():
            if k in filtered_data:
                continue
            m = re.match(r'^(.+?)_(\d+)$', k)
            base = m.group(1) if m else k
            if base in section_vcodes and str(v).strip().upper() == "N/A":
                filtered_data[k] = "N/A"
        extracted_data = filtered_data
        
        # A new voice recording for this section replaces the previous state of this section.
        if sub_id:
            delete_section_responses(db, sub_id, questions)

        processed_slots = set()
        # Save responses
        for v_code, val in extracted_data.items():
            if val is None:
                continue

            group_idx = None
            storage_vcode = v_code
            base_vcode = v_code

            # Handle indexed v_codes like "D1_1"
            match = re.match(r'^(.+?)_(\d+)$', v_code)
            if match:
                base_vcode = match.group(1)
                group_idx = int(match.group(2))
                storage_vcode = base_vcode

                q = db.query(models.Question).filter(
                    models.Question.v_code == base_vcode
                ).first()
            else:
                q = db.query(models.Question).filter(
                    models.Question.v_code == v_code
                ).first()

                # If this is a grouped question, default to group_index=0
                if q and q.group_pair:
                    group_idx = 0

            # Avoid storing the same group slot twice (e.g. both "D1" and "D1_0").
            slot = (base_vcode, group_idx)
            if slot in processed_slots:
                continue
            processed_slots.add(slot)

            if q:
                upsert_response(
                    db,
                    sub_id,
                    q,
                    storage_vcode,
                    val,
                    transcript=transcript_text,
                    is_voice=True,
                    confidence=confidence_map.get(v_code),
                    group_index=group_idx,
                )

        db.commit()

        # Extraction succeeded: clean up the original + processed clips.
        for p in {file_path}:
            try:
                os.remove(p)
            except OSError:
                pass

        return {
            "data": extracted_data,
            "confidence": result.get("confidence", {}),
            "confidence_reasons": result.get("confidence_reasons", {}),
        }

    except Exception as e:
        print(f"CRITICAL ERROR: {str(e)}")
        return {"error": str(e)}