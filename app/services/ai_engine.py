import json
import os
import re
import threading
import time
from datetime import date

import httpx
from google import genai
from google.genai import errors
from google.genai.types import (
    GenerateContentConfig,
    HttpOptions,
    HttpRetryOptions,
    Part,
    ThinkingConfig,
)

from app.core import config
from app.services.visibility import parse_rules

# HTTP status codes worth retrying on a different key / after a backoff:
#   429 RESOURCE_EXHAUSTED  -> that key is out of quota / rate limited
#   503 UNAVAILABLE         -> model overloaded ("high demand")
#   500 INTERNAL            -> transient server error
_QUOTA_CODE = 429
_OVERLOAD_CODES = {500, 503}
_RETRYABLE_CODES = {_QUOTA_CODE} | _OVERLOAD_CODES

_PERSIAN_ARABIC_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩٫٬", "01234567890123456789.,")


def _today_jalali_str():
    """Return today's Iranian Shamsi (Jalali) date as YYYY-MM-DD."""
    today = date.today()
    gy, gm, gd = today.year, today.month, today.day
    g_d_m = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]
    gy2 = gy + 1 if gm > 2 else gy
    days = (
        355666
        + (365 * gy)
        + ((gy2 + 3) // 4)
        - ((gy2 + 99) // 100)
        + ((gy2 + 399) // 400)
        + gd
        + g_d_m[gm - 1]
    )
    jy = -1595 + (33 * (days // 12053))
    days %= 12053
    jy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        jy += (days - 1) // 365
        days = (days - 1) % 365
    if days < 186:
        jm = 1 + (days // 31)
        jd = 1 + (days % 31)
    else:
        jm = 7 + ((days - 186) // 30)
        jd = 1 + ((days - 186) % 30)
    return f"{jy:04d}-{jm:02d}-{jd:02d}"


def _build_thinking_config(model_name, level):
    """Build a model-compatible ThinkingConfig (Gemini 3.x vs 2.5 vs 2.0)."""
    m = (model_name or "").lower()
    if "gemini-2.0" in m:
        return None
    if "gemini-2.5" in m:
        budgets = {"minimal": 0, "low": 1024, "medium": 4096, "high": 8192}
        return ThinkingConfig(thinking_budget=budgets.get(level, 1024))
    return ThinkingConfig(thinking_level=level)


def _is_gemini_3_or_newer(model_name):
    m = (model_name or "").lower()
    return "gemini-3" in m or "gemini-4" in m


def _build_client(api_key=None):
    """Create a genai client wired through the optional outbound proxy."""
    retry_config = HttpRetryOptions(attempts=1)
    proxy_url = config.get_proxy_url()
    if proxy_url:
        sync_transport = httpx.HTTPTransport(proxy=proxy_url)
        http_config = HttpOptions(
            retry_options=retry_config,
            timeout=config.GENAI_TIMEOUT_MS,
            client_args={"transport": sync_transport},
        )
    else:
        http_config = HttpOptions(
            retry_options=retry_config,
            timeout=config.GENAI_TIMEOUT_MS,
        )
    return genai.Client(api_key=api_key, http_options=http_config)


class _KeyRotator:
    """Thread-safe round-robin offset so load is spread across the keys."""

    def __init__(self):
        self._lock = threading.Lock()
        self._counter = 0

    def order(self, n):
        """Return key indices [0, n) starting at the next rotating offset."""
        if n <= 0:
            return []
        with self._lock:
            start = self._counter % n
            self._counter = (self._counter + 1) % n
        return [(start + i) % n for i in range(n)]


_rotator = _KeyRotator()
_usage_local = threading.local()


def extract_token_usage(resp):
    """Return (input_tokens, output_tokens) from a genai response."""
    try:
        um = getattr(resp, "usage_metadata", None)
        if um is None:
            return (0, 0)
        inp = getattr(um, "prompt_token_count", 0) or 0
        out = (getattr(um, "candidates_token_count", 0) or 0) + (
            getattr(um, "thoughts_token_count", 0) or 0
        )
        return (int(inp), int(out))
    except Exception:
        return (0, 0)


def _record_usage(resp):
    """Remember the usage of the last successful AI call on this thread."""
    _usage_local.last = extract_token_usage(resp)


def get_last_usage():
    """(input_tokens, output_tokens) of the last AI call on this thread, or None."""
    return getattr(_usage_local, "last", None)


def _classify(err):
    """Map an exception to a retry decision: ('quota'|'transient'|'fatal')."""
    if isinstance(err, errors.APIError):
        code = getattr(err, "code", None)
        if code == _QUOTA_CODE:
            return "quota"
        if code in _OVERLOAD_CODES:
            return "transient"
        return "fatal"
    if isinstance(err, (httpx.TimeoutException, httpx.TransportError)):
        return "transient"
    return "fatal"


def _run_with_failover(call, primary):
    """Run ``call(client, model)`` across a chain of models and API keys."""
    models = [primary] + [m for m in config.FALLBACK_MODELS if m != primary]
    last_err = None
    for i, model in enumerate(models):
        try:
            return _try_keys(call, model)
        except Exception as e:
            kind = _classify(e)
            if kind != "transient" or i == len(models) - 1:
                raise
            print(f"[ai_engine] model {model} overloaded; switching to {models[i + 1]}")
            last_err = e
    raise last_err


def _try_keys(call, model):
    """One full key-failover pass against a single model."""
    keys = config.get_api_keys()
    if not keys:
        return call(_build_client(None), model)

    n = len(keys)
    order = _rotator.order(n)
    last_err = None
    quota_exhausted = set()

    for idx in order:
        try:
            return call(_build_client(keys[idx]), model)
        except Exception as e:
            kind = _classify(e)
            if kind == "fatal":
                raise
            last_err = e
            if kind == "quota":
                quota_exhausted.add(idx)
                print(f"[ai_engine] key #{idx} out of quota; trying next key")
            else:
                print(
                    f"[ai_engine] key #{idx} transient failure ({type(e).__name__}); "
                    f"backing off and rotating"
                )
                time.sleep(config.GENAI_RETRY_BACKOFF_SECONDS)

    live = [keys[i] for i in range(n) if i not in quota_exhausted]
    for attempt in range(config.GENAI_OVERLOAD_RETRIES):
        if not live:
            break
        time.sleep(config.GENAI_RETRY_BACKOFF_SECONDS * (attempt + 2))
        key = live[attempt % len(live)]
        try:
            return call(_build_client(key), model)
        except Exception as e:
            kind = _classify(e)
            if kind == "fatal":
                raise
            last_err = e
            if kind == "quota":
                live = [k for k in live if k != key]

    raise last_err


# =====================================================================
# System Instructions (static, cache-friendly, high instruction weight)
# =====================================================================

SOLO_AUDIO_SYSTEM_INSTRUCTION = """You are a precise Persian (Farsi) medical questionnaire transcription and data-extraction engine.

CONTEXT:
A single user (the respondent/patient) is looking at a section of a medical form on their screen and answering multiple questions out loud in one voice recording instead of clicking or typing. There is NO interviewer or operator.

HOW SOLO USERS SPEAK (CRITICAL):
1. Thinking aloud & reading the screen: The user often reads a question label or skims option labels out loud while deciding (e.g., "تحصیلات... دیپلم، لیسانس... خب لیسانس" or "دیابت، فشار خون، آسم... نه هیچ‌کدوم"). NEVER extract read-aloud option lists as selected answers — extract ONLY what the user affirms applies to them.
2. Screen-order & positional references: Questions in <questions> are numbered [1], [2], [3]... in exact top-to-bottom UI order, and option codes are listed in UI order. Users frequently skip around OR answer sequentially without repeating question titles (e.g., "اولی بله، دومی نه" or "۷۸، ۱۷۵"). Use screen order, question types, and units to align answers accurately.
3. Sweeping / batch answers: One statement can answer multiple questions at once (e.g., "هیچ‌کدوم از این بیماری‌ها رو ندارم" -> mark all matching disease questions as No; "همه‌ش خیره به جز فشار خون" -> mark فشار خون as Yes and the others as No).
4. Direct logical entailment (never fabricate): If what the user says directly entails an unstated parent/child answer in the same section, fill both (e.g., "روزی ۱۰ نخ سیگار می‌کشم" entails Smoking=Yes AND Daily count=10; "اصلاً لب به سیگار نزدم" entails Smoking=No AND dependent smoking questions="N/A"). Never guess unmentioned numbers or facts.
5. Self-corrections: If the user corrects themselves ("پنجاه... نه ببخشید پنجاه و پنج", "دیروز... نه پارسال"), extract ONLY their final intended value.
6. Colloquial Persian -> formal options: Map everyday spoken Persian to the closest option code (e.g., قند=دیابت, فشار=فشار خون, چربی=کلسترول/چربی خون, فوق‌دیپلم=کاردانی, لیسانس=کارشناسی, فوق‌لیسانس=کارشناسی ارشد, سیکل=راهنمایی/متوسطه اول).
7. "I don't know" vs Skipping vs "None":
   - If the user says "نمی‌دونم / یادم نیست": return the explicit "نمی‌دانم / نامشخص" code ONLY if that option exists for the question; otherwise return null.
   - If the user says "هیچ‌کدام / ندارم" on a MultiSelect: return the explicit "هیچ‌کدام / ندارم" code if one exists in its options; otherwise return null.
   - Ignore off-topic side remarks or background noise.

TRANSCRIPT RULES:
- Provide a FULL, VERBATIM transcript in Persian script (no Finglish, no summarizing, no grammar polishing).
- Mark unintelligible, clipped, or drowned-out speech as [نامفهوم] instead of inventing words.

FORMAT & NORMALIZATION:
- Digits: ALWAYS output Western ASCII digits (0-9) and "." for decimals. Never output Persian/Arabic numerals (۰-۹).
- Numbers & Units: Extract ONLY the numeric value without units. Convert spoken units to the expected unit accurately (e.g., "یک متر و هفتاد و پنج" when expected unit is cm -> "175"; "دو و نیم" -> "2.5").
- Dates (Iranian Jalali / Shamsi): ALL dates are Shamsi (Jalali). NEVER convert to Gregorian.
  * Format as YYYY-MM-DD.
  * Use <current_shamsi_date> for relative dates ("امسال", "پارسال", "دو سال پیش").
  * Expand 2-digit years logically (e.g., "متولد ۶۲" -> "1362-01-01", "سال ۰۱" -> "1401-01-01").
  * Convert Persian month names (فروردین=01, اردیبهشت=02, خرداد=03, تیر=04, مرداد=05, شهریور=06, مهر=07, آبان=08, آذر=09, دی=10, بهمن=11, اسفند=12).
  * Year only -> YYYY-01-01; Year + month -> YYYY-MM-01.
- Categorical / Dichotomous: Output ONLY the exact option code string (e.g., "1").
- MultiSelect: Output comma-separated option codes with no spaces (e.g., "1,3,5").

N/A vs NULL & CONSTRAINTS:
- Set value to "N/A" (confidence 1.0, confidence_reason "غیرمرتبط") ONLY when:
  1) A rule in <dependency_rules> is NOT satisfied by stated answers + <prior_answers>, OR
  2) Another stated answer logically rules out the question (e.g., never smoked -> quit age).
- NEVER select any code listed as disabled for a field under <option_constraints>.
- Return null when an applicable question was skipped, forgotten, unintelligible, or answered "I don't know" without a matching option.

CONFIDENCE CALIBRATION (0.0 to 1.0):
- 1.0: Clearly and unambiguously stated (confidence_reason MUST be "").
- 0.75–0.95: Unit conversion, self-correction, colloquial synonym mapping, or mild background noise (short Persian reason).
- 0.40–0.70: Approximate range ("حدود ۱۰ تا ۱۲"), partial/mumbled speech, or inferred positional alignment (short Persian reason).
- Below 0.40: Do NOT guess — set data to null and note what was unclear in confidence_reason."""


ANOMALY_SYSTEM_INSTRUCTION = """You are the final data-quality gate for a medical cohort study.
Review ONLY for errors that would corrupt the dataset or prove a recorded value is wrong.

FLAG ONLY THESE (DATA ERRORS):
1. Medically or physically IMPOSSIBLE values (e.g., age 250, weight 1500 kg, systolic BP 12, 25 hours/day, 30 meals/day).
2. HARD logical contradictions between answers (e.g., sex=male + pregnancy; never smoked + 10 pack-years; no teeth + daily brushing of own teeth).
3. Obvious transcription/extraction corruption:
   - Wrong unit or scale (height 180 recorded as 1.8; weight 80 kg recorded as 80000).
   - When a transcript is provided, the extracted value clearly contradicts the user's FINAL stated answer for that SAME field. Note: the speaker is a solo user who may read options aloud before choosing or self-correct mid-sentence — NEVER flag earlier skimmed options or corrected slips if the final stated answer matches the extracted value.

NEVER FLAG THESE (VALID RESEARCH DATA):
- Unhealthy but plausible lifestyle/clinical answers (smoking, alcohol, obesity, poor sleep, chronic disease, etc.).
- Rare or extreme values that are still physiologically possible.
- Missing/skipped answers (null) or questions marked "N/A".
- General health risks, probabilities, or lifestyle advice.

STRICT RULES:
- WHEN IN DOUBT, DO NOT FLAG. Most sections deserve ZERO warnings (return []).
- Return AT MOST 3 warnings (the most severe ones).
- 'critical' = impossible value or hard contradiction making the record invalid.
- 'warning' = likely speech-to-answer or unit error worth re-checking.
- 'message' MUST be a concise, polite explanation in Persian for the user."""


HEALTH_SYSTEM_INSTRUCTION = """نقش تو: پزشک داخلی باتجربه‌ای که نتایج پرسشنامه غربالگری سلامت یک فرد را دقیق بررسی می‌کند — همان‌طور که جواب آزمایش خون را خط به خط می‌خواند.

قواعد تحلیل:
1. سطر به سطر: هر پاسخ را با دانش بالینی بسنج؛ مقدار طبیعی است یا نه؟ الگوی خطر یا ناسازگاری دارد؟
2. ترکیب‌ها: پاسخ‌های مرتبط را با هم ترکیب و تحلیل کن (مثلاً سیگار + سابقه خانوادگی + فشار خون).
3. ارجاع دقیق: هر یافته باید مستقیماً به کد سوال یا پاسخ مشخصی ارجاع بدهد. کلی‌گویی ممنوع است.
4. واقع‌بینی: اگر داده کافی نیست، صادقانه بنویس «نیاز به اندازه‌گیری یا آزمایش تکمیلی دارد»؛ هیچ علامت، بیماری یا عددی از خودت نساز.
5. «N/A» یعنی سوال به این فرد مرتبط نبوده — هرگز آن را مشکل یا علامت تلقی نکن.
6. لحن: گزارش پزشک به مراجعه‌کننده — مطمئن، تخصصی، شفاف، آرام و غیرترسناک. به‌جای «خطر» بنویس «قابل پیگیری» یا «نیاز به توجه».
7. محرمانگی موتور تولید: هیچ‌جا به هوش مصنوعی، مدل زبانی، سیستم یا نحوه تولید گزارش اشاره نکن.
8. توصیه‌ها باید عملی، دقیق و مختص یافته‌های همین فرد باشند؛ مشکلات کوچک و بی‌اهمیت را بزرگ نکن.
9. تمام متن خروجی به فارسی است و کلیدهای JSON انگلیسی می‌مانند.

معیار امتیازدهی `health_score` (۰ تا ۱۰۰):
- 85 تا 100 ("good"): شاخص‌ها و سبک زندگی عمدتاً در محدوده مطلوب؛ نهایتاً پایش روتین.
- 65 تا 84 ("watch"): چند عامل قابل اصلاح یا مورد نیاز به پیگیری غیرفوری.
- 40 تا 64 ("attention"): چند یافته مهم هم‌زمان یا عوامل خطرزای نیازمند بررسی پزشکی.
- زیر 40 ("attention"): یافته‌های متعدد و جدی نیازمند ارزیابی فوری پزشک."""


class PromptGenerator:
    @staticmethod
    def _format_warning_schema():
        """Shared JSON schema for anomaly-check responses (section + final)."""
        return {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "v_code": {"type": "string"},
                    "message": {"type": "string"},
                    "severity": {"type": "string", "enum": ["warning", "critical"]},
                },
                "required": ["v_code", "message", "severity"],
            },
        }

    @staticmethod
    def _parse_coding_options(raw_opts):
        """Parse coding_options JSONB (dict or JSON string) -> dict."""
        if not raw_opts:
            return {}
        try:
            opts = json.loads(raw_opts) if isinstance(raw_opts, str) else raw_opts
            return opts if isinstance(opts, dict) else {}
        except Exception:
            return {}

    @staticmethod
    def _parse_options(q):
        """coding_options JSONB (dict or JSON string) -> dict, or None."""
        opts = PromptGenerator._parse_coding_options(q.get("coding_options"))
        return opts if opts else None

    @classmethod
    def _decode_value(cls, value, opts):
        """Decode the stored answer code(s) using coding_options."""
        if not opts:
            return None
        tokens = [t.strip() for t in str(value).split(",")]
        labels = []
        for t in tokens:
            label = opts.get(t)
            if label is None and t:
                try:
                    label = opts.get(str(int(float(t))))
                except (ValueError, OverflowError):
                    label = None
            if label is None:
                return None
            labels.append(str(label))
        sep = "، "
        return f"{value} ({sep.join(labels)})"

    @staticmethod
    def _append_option_meanings(desc_parts, q):
        """Append the human meaning of each option code."""
        opts = PromptGenerator._parse_options(q)
        if not opts:
            return
        meaning = ", ".join(f"{k}={v}" for k, v in opts.items())
        desc_parts.append(f" | options: {meaning}")

    @classmethod
    def _build_field_line(cls, q, value, include_options=True):
        parts = [f"Q: {q['question_text_fa']} (code {q['v_code']}, type {q['response_type']}"]
        if q.get("unit"):
            parts.append(f", unit {q['unit']}")
        shown = cls._decode_value(value, cls._parse_options(q)) or str(value)
        parts.append(f") -> ANSWER: {shown}")
        if include_options:
            cls._append_option_meanings(parts, q)
        return "".join(parts)

    @staticmethod
    def _anomaly_rules(scope):
        """Kept for backward compatibility; rules now live in ANOMALY_SYSTEM_INSTRUCTION."""
        return f"Review {scope}.\n\n"

    @classmethod
    def check_anomalies(cls, answers, questions_meta, confidence_reasons=None, transcript=None):
        parts = ["Review this section's extracted answers for data errors or contradictions."]

        field_descriptions = []
        for q in questions_meta:
            vc = q["v_code"]
            if vc in answers and answers[vc] is not None:
                field_descriptions.append(cls._build_field_line(q, answers[vc]))
                continue
            # Also collect any indexed entries if present in answers
            prefix = f"{vc}_"
            for k in sorted(answers.keys()):
                if str(k).startswith(prefix) and answers[k] is not None:
                    q_idx = dict(q, v_code=k)
                    field_descriptions.append(cls._build_field_line(q_idx, answers[k]))

        if field_descriptions:
            parts.append("<patient_answers>\n" + "\n".join(field_descriptions) + "\n</patient_answers>")

        if confidence_reasons:
            hints = [f"- {vc}: {reason}" for vc, reason in confidence_reasons.items() if reason]
            if hints:
                parts.append(
                    "<uncertain_fields>\n"
                    + "\n".join(hints)
                    + "\n</uncertain_fields>"
                )

        if transcript:
            parts.append("<transcript>\n" + transcript + "\n</transcript>")

        prompt = "\n\n".join(parts)

        def _call(client, model):
            cfg = GenerateContentConfig(
                system_instruction=ANOMALY_SYSTEM_INSTRUCTION,
                response_mime_type="application/json",
                response_schema=PromptGenerator._format_warning_schema(),
            )
            tc = _build_thinking_config(model, "low")
            if tc is not None:
                cfg.thinking_config = tc
            return client.models.generate_content(model=model, contents=[prompt], config=cfg)

        _t0 = time.monotonic()
        response = _run_with_failover(_call, config.ANOMALY_MODEL)
        _record_usage(response)

        print("\n=== ANOMALY RAW RESPONSE ===")
        print(response.text)
        print("=== END ANOMALY ===")
        print(f"[ai_engine] per-section sanity check took {time.monotonic() - _t0:.2f} s\n")
        try:
            parsed = json.loads(response.text)
            return parsed if isinstance(parsed, list) else [parsed]
        except Exception:
            return []

    @classmethod
    def check_final_anomalies(cls, all_answers, all_questions_meta, confidence_reasons=None):
        """Cross-section quality pass over ALL answers of a submission at submit time."""
        parts = [
            "Review the COMPLETE set of answers for one respondent across ALL form sections. "
            "No speech transcript is provided at this stage; judge physical possibility and cross-section consistency only."
        ]

        section_blocks = []
        for section, questions_meta in all_questions_meta.items():
            answered = [
                (q, all_answers[q["v_code"]])
                for q in questions_meta
                if all_answers.get(q["v_code"]) is not None
            ]
            if not answered:
                continue
            lines = [f"[Section: {section}]"]
            for q, val in answered:
                lines.append(cls._build_field_line(q, val))
            section_blocks.append("\n".join(lines))

        if section_blocks:
            parts.append("<all_answers>\n" + "\n\n".join(section_blocks) + "\n</all_answers>")

        if confidence_reasons:
            hints = [f"- {vc}: {reason}" for vc, reason in confidence_reasons.items() if reason]
            if hints:
                parts.append("<uncertain_fields>\n" + "\n".join(hints) + "\n</uncertain_fields>")

        prompt = "\n\n".join(parts)

        def _call(client, model):
            cfg = GenerateContentConfig(
                system_instruction=ANOMALY_SYSTEM_INSTRUCTION,
                response_mime_type="application/json",
                response_schema=PromptGenerator._format_warning_schema(),
            )
            tc = _build_thinking_config(model, "low")
            if tc is not None:
                cfg.thinking_config = tc
            return client.models.generate_content(model=model, contents=[prompt], config=cfg)

        _t0 = time.monotonic()
        response = _run_with_failover(_call, config.ANOMALY_MODEL)
        _record_usage(response)

        print("\n=== [FINAL ANOMALY RAW RESPONSE] ===")
        print(response.text)
        print("=== END FINAL ANOMALY ===")
        print(f"[ai_engine] final sanity check took {time.monotonic() - _t0:.2f} s\n")

        try:
            parsed = json.loads(response.text)
            return parsed if isinstance(parsed, list) else [parsed]
        except Exception:
            return []

    @staticmethod
    def _build_response_schema(questions):
        data_props = {}
        conf_props = {}
        reason_props = {}
        grouped = {}
        base_vcodes = []

        for q in questions:
            vc = q.v_code
            base_vcodes.append(vc)
            if q.group_pair:
                grouped.setdefault(q.group_pair, []).append(q)

            prop = {"type": "string", "nullable": True}
            if q.response_type in ("Categorical", "Dichotomous"):
                opts = PromptGenerator._parse_coding_options(q.coding_options)
                if opts and len(opts) <= 15:
                    prop["enum"] = [str(k) for k in opts.keys()] + ["N/A"]

            data_props[vc] = prop
            conf_props[vc] = {"type": "number", "nullable": True, "minimum": 0.0, "maximum": 1.0}
            reason_props[vc] = {"type": "string"}

        # Preserve optional indexed slots ONLY if DB questions carry group_pair
        # (item 1 -> plain v_code; items 2..6 -> _1.._5; no _0 collision).
        MAX_GROUP_ENTRIES = 6
        for _gp, gp_questions in grouped.items():
            for idx in range(1, MAX_GROUP_ENTRIES):
                for q in gp_questions:
                    vc_idx = f"{q.v_code}_{idx}"
                    prop = {"type": "string", "nullable": True}
                    if q.response_type in ("Categorical", "Dichotomous"):
                        opts = PromptGenerator._parse_coding_options(q.coding_options)
                        if opts and len(opts) <= 15:
                            prop["enum"] = [str(k) for k in opts.keys()] + ["N/A"]
                    data_props[vc_idx] = prop
                    conf_props[vc_idx] = {
                        "type": "number",
                        "nullable": True,
                        "minimum": 0.0,
                        "maximum": 1.0,
                    }
                    reason_props[vc_idx] = {"type": "string"}

        return {
            "type": "object",
            "properties": {
                "transcript": {"type": "string"},
                "data": {
                    "type": "object",
                    "properties": data_props,
                    "required": base_vcodes,
                },
                "confidence": {
                    "type": "object",
                    "properties": conf_props,
                    "required": base_vcodes,
                },
                "confidence_reasons": {
                    "type": "object",
                    "properties": reason_props,
                    "required": base_vcodes,
                },
            },
            "required": ["transcript", "data", "confidence", "confidence_reasons"],
        }

    @staticmethod
    def generate_section_prompt(questions, known_answers=None):
        specs = []
        grouped = {}
        for q in questions:
            if q.group_pair:
                grouped.setdefault(q.group_pair, []).append(q)

        for idx, q in enumerate(questions, start=1):
            q_text = (q.question_text_fa or "").strip()
            unit = (q.unit or "").strip()
            q_type = q.response_type

            group_note = ""
            if q.group_pair:
                partner_codes = [p.v_code for p in grouped[q.group_pair] if p.v_code != q.v_code]
                group_note = (
                    f" | [Repeated group '{q.group_pair}'"
                    + (f" with {', '.join(partner_codes)}" if partner_codes else "")
                    + f": 1st -> {q.v_code}, 2nd -> {q.v_code}_1, 3rd -> {q.v_code}_2...; omit unused _1.._5 keys]"
                )

            if q.manual_prompt:
                specs.append(f"[{idx}] {q.v_code} | {q_text} | Custom rule: {q.manual_prompt}{group_note}")
                continue

            opts = PromptGenerator._parse_coding_options(q.coding_options)
            opt_str = ", ".join(f"{k}={v}" for k, v in opts.items()) if opts else ""

            if q_type == "MultiSelect":
                rule = (
                    f"MultiSelect [{opt_str}] -> comma-separated option codes (e.g. '1,3') or null"
                    if opt_str
                    else "MultiSelect -> comma-separated codes or null"
                )
            elif q_type in ("Categorical", "Dichotomous"):
                rule = (
                    f"Single choice [{opt_str}] -> one option code or null"
                    if opt_str
                    else "Single option code or null"
                )
            elif q_type in ("Numeric", "Continuous"):
                rule = (
                    f"Number only (expected unit: {unit}; convert if spoken in a different unit)"
                    if unit
                    else "Number only (no unit text)"
                )
            elif q_type == "Date":
                rule = "Iranian Shamsi (Jalali) date YYYY-MM-DD (year-only -> YYYY-01-01)"
            elif q_type == "Text":
                rule = "Exact short Farsi phrase or null"
            else:
                rule = f"Type={q_type}; extract value or null"

            specs.append(f"[{idx}] {q.v_code} | {q_text} | {rule}{group_note}")

        dep_lines = []
        opt_constraint_lines = []
        referenced_parents = set()

        for q in questions:
            rules = parse_rules(getattr(q, "visibility_rules", None))
            if not rules:
                continue

            rule_strs = []
            for r in rules["rules"]:
                referenced_parents.add(r["v_code"])
                cond = " OR ".join(f"{r['v_code']}={v}" for v in r["values"])
                rule_strs.append(f"({cond})")
                if r.get("deactive_options"):
                    disabled = ", ".join(str(o) for o in r["deactive_options"])
                    opt_constraint_lines.append(
                        f"- On {q.v_code}: if ({cond}), options [{disabled}] are DISABLED — never select them."
                    )

            joiner = " OR " if rules["logic"] == "any" else " AND "
            dep_lines.append(
                f"- {q.v_code} applies ONLY if {joiner.join(rule_strs)}; otherwise return \"N/A\"."
            )

        sections = [
            f"<current_shamsi_date>{_today_jalali_str()}</current_shamsi_date>",
            "<questions>\n" + "\n".join(specs) + "\n</questions>",
        ]

        if known_answers and referenced_parents:
            ctx_lines = [
                f"- {p} = {known_answers[p]}"
                for p in sorted(referenced_parents)
                if known_answers.get(p) not in (None, "")
            ]
            if ctx_lines:
                sections.append("<prior_answers>\n" + "\n".join(ctx_lines) + "\n</prior_answers>")

        if dep_lines:
            sections.append("<dependency_rules>\n" + "\n".join(dep_lines) + "\n</dependency_rules>")

        if opt_constraint_lines:
            sections.append(
                "<option_constraints>\n" + "\n".join(opt_constraint_lines) + "\n</option_constraints>"
            )

        sections.append(
            "Transcribe the user's Farsi recording verbatim and extract all stated answers for the questions above."
        )
        return "\n\n".join(sections)

    @staticmethod
    def _sanitize_extraction(parsed, questions):
        """Normalize minor formatting slips (e.g. Persian digits) deterministically."""
        if not isinstance(parsed, dict):
            return parsed

        q_by_vcode = {q.v_code: q for q in questions}
        data = parsed.get("data")
        if isinstance(data, dict):
            for key, val in list(data.items()):
                if val is None:
                    continue
                s = str(val).strip()
                if not s:
                    data[key] = None
                    continue
                if s.upper() == "N/A":
                    data[key] = "N/A"
                    continue

                base_vc = re.sub(r"_\d+$", "", key)
                q = q_by_vcode.get(base_vc)
                q_type = q.response_type if q else None

                if q_type in ("Numeric", "Continuous", "Date", "Categorical", "Dichotomous", "MultiSelect"):
                    s = s.translate(_PERSIAN_ARABIC_DIGITS)
                if q_type == "MultiSelect":
                    s = ",".join(t.strip() for t in s.split(",") if t.strip())
                    s = s or None
                elif q_type in ("Numeric", "Continuous"):
                    s = s.replace(",", "")
                data[key] = s

        conf = parsed.get("confidence")
        if isinstance(conf, dict):
            for key, val in list(conf.items()):
                if val is None:
                    continue
                try:
                    conf[key] = max(0.0, min(1.0, float(val)))
                except (TypeError, ValueError):
                    conf[key] = None

        return parsed

    @staticmethod
    def process_audio(audio_path, questions, known_answers=None):
        """Process audio - supports WebM, M4A, OGG, WAV, and MP3 formats."""
        file_ext = os.path.splitext(audio_path)[1].lower()
        mime_type_map = {
            ".webm": "audio/webm",
            ".m4a": "audio/mp4",
            ".mp4": "audio/mp4",
            ".ogg": "audio/ogg",
            ".wav": "audio/wav",
            ".mp3": "audio/mp3",
        }
        mime_type = mime_type_map.get(file_ext, "audio/wav")

        with open(audio_path, "rb") as f:
            audio_bytes = f.read()

        print(f"[ai_engine] Processing audio: {audio_path} ({mime_type}, size: {len(audio_bytes)} bytes)")

        audio_part = Part.from_bytes(data=audio_bytes, mime_type=mime_type)
        prompt_text = PromptGenerator.generate_section_prompt(questions, known_answers=known_answers)
        schema = PromptGenerator._build_response_schema(questions)

        def _call(client, model):
            cfg = GenerateContentConfig(
                system_instruction=SOLO_AUDIO_SYSTEM_INSTRUCTION,
                response_mime_type="application/json",
                response_schema=schema,
            )
            tc = _build_thinking_config(model, "low")
            if tc is not None:
                cfg.thinking_config = tc
            return client.models.generate_content(
                model=model,
                contents=[audio_part, prompt_text],
                config=cfg,
            )

        _t0 = time.monotonic()
        response = _run_with_failover(_call, config.AUDIO_MODEL)
        _record_usage(response)

        print("\n=== RAW RESPONSE ===")
        try:
            print(json.dumps(json.loads(response.text), indent=2, ensure_ascii=False))
        except Exception:
            print(response.text)
        print("=== END RAW ===")
        print(f"[ai_engine] voice process (audio -> JSON) took {time.monotonic() - _t0:.2f} s\n")

        parsed = json.loads(response.text)
        return PromptGenerator._sanitize_extraction(parsed, questions)

    @staticmethod
    def _health_schema():
        return {
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "2-3 sentence Persian closing note from the reviewing physician",
                },
                "health_score": {
                    "type": "integer",
                    "description": "0-100 overall health assessment based strictly on the data",
                },
                "overall_status": {"type": "string", "enum": ["good", "watch", "attention"]},
                "sections": {
                    "type": "array",
                    "description": "Clinical domains found in the questionnaire (max 8)",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {
                                "type": "string",
                                "description": "Persian domain name, e.g. قلب و عروق",
                            },
                            "status": {"type": "string", "enum": ["good", "watch", "attention"]},
                            "points": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Precise clinical findings, each referencing the specific answer",
                            },
                        },
                        "required": ["title", "status", "points"],
                    },
                },
                "start_doing": {"type": "array", "items": {"type": "string"}},
                "stop_doing": {"type": "array", "items": {"type": "string"}},
                "keep_doing": {"type": "array", "items": {"type": "string"}},
                "when_to_see_doctor": {"type": "array", "items": {"type": "string"}},
            },
            "required": [
                "summary",
                "health_score",
                "overall_status",
                "sections",
                "start_doing",
                "stop_doing",
                "keep_doing",
                "when_to_see_doctor",
            ],
        }

    @staticmethod
    def _build_health_prompt(user_info, qa_lines):
        name = f"{user_info.get('first_name') or ''} {user_info.get('last_name') or ''}".strip()
        sex_fa = {"male": "مرد", "female": "زن"}.get(user_info.get("sex"), user_info.get("sex") or "نامشخص")
        age = user_info.get("age")
        birth = user_info.get("birth_date_shamsi")

        demo = f"بیمار: {name or 'نامشخص'} | جنسیت: {sex_fa} | سن: {age if age is not None else 'نامشخص'}"
        if birth:
            demo += f" | تاریخ تولد (شمسی): {birth}"

        parts = [
            f"تاریخ امروز (شمسی): {_today_jalali_str()}",
            f"مشخصات فرد: {demo}",
            "",
            "پاسخ‌های پرسشنامه (کد سوال، متن سوال، پاسخ رمزگشایی‌شده، معنی گزینه‌ها — تاریخ‌ها شمسی هستند):",
        ]
        parts.extend(qa_lines)
        parts.append("")
        parts.append("تحلیل بالینی کامل و دقیق را بر اساس این داده‌ها تولید کن.")
        return "\n".join(parts)

    @classmethod
    def generate_health_check(cls, user_info, qa_lines):
        prompt = cls._build_health_prompt(user_info, qa_lines)
        schema = cls._health_schema()

        def _call(client, model):
            cfg = GenerateContentConfig(
                system_instruction=HEALTH_SYSTEM_INSTRUCTION,
                response_mime_type="application/json",
                response_schema=schema,
            )
            if not _is_gemini_3_or_newer(model):
                cfg.temperature = 0.3
            tc = _build_thinking_config(model, "high")
            if tc is not None:
                cfg.thinking_config = tc
            return client.models.generate_content(model=model, contents=[prompt], config=cfg)

        _t0 = time.monotonic()
        resp = _run_with_failover(_call, config.HEALTH_MODEL)
        print("\n=== HEALTH RAW ===\n", resp.text[:4000], "\n=== END HEALTH ===")
        print(f"[ai_engine] health check generation took {time.monotonic() - _t0:.2f} s\n")
        try:
            data = json.loads(resp.text)
        except Exception as e:
            print(f"[health] parse failed: {e}")
            data = {
                "summary": resp.text[:500],
                "health_score": None,
                "overall_status": "watch",
                "sections": [],
                "start_doing": [],
                "stop_doing": [],
                "keep_doing": [],
                "when_to_see_doctor": [],
            }
        data["summary"] = (data.get("summary") or "").strip()
        for k in ("start_doing", "stop_doing", "keep_doing", "when_to_see_doctor"):
            data[k] = [str(x) for x in (data.get(k) or []) if x]
        data["sections"] = [s for s in (data.get("sections") or []) if s and s.get("title")]
        try:
            data["health_score"] = int(data.get("health_score") or 0)
        except (TypeError, ValueError):
            data["health_score"] = None
        if data.get("overall_status") not in ("good", "watch", "attention"):
            data["overall_status"] = "watch"
        return {"summary": data["summary"], "report": data, "model": config.HEALTH_MODEL, "prompt": prompt}