if (!globalThis.__JOBPILOT_WD_INIT__) {
  globalThis.__JOBPILOT_WD_INIT__ = true;

  const TAG = "[JobPilot][Workday]";
  const log = {
    info: (...a) => console.log(TAG, ...a),
    warn: (...a) => console.warn(TAG, ...a),
    error: (...a) => console.error(TAG, ...a),
  };

  const TIMEOUT_MS = 90000;
  const MAX_STEPS = 25;

  let _resumeData = null;
  let _resumeAttachment = null;
  let _jobContext = null;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action !== "applyToJob") return;

    _resumeData = message.resumeData || null;
    _resumeAttachment = message.resumeAttachment || null;
    _jobContext = message.jobContext || null;

    const mode = message.mode || "guided";

    const runner =
      mode === "oneShot"
        ? runOneShotWorkdayFill()
        : runGuidedWorkdayFlow();

    withTimeout(runner, TIMEOUT_MS)
      .then((result) => sendResponse(result))
      .catch((err) =>
        sendResponse({ success: false, error: err?.message || String(err) })
      );

    return true;
  });

  async function runOneShotWorkdayFill() {
    // Do not navigate between stages; just fill what’s on-screen right now.
    log.info("One-shot Workday fill", { url: location.href });
    await ensurePageLoaded();
    await delay(900);
    await waitForStability();
    const filled = await fillVisibleFields({ stage: getWorkdayStageLabel() });
    return { success: true, message: "one_shot_filled", filled };
  }

  async function runGuidedWorkdayFlow() {
    log.info("Starting guided Workday flow", {
      url: location.href,
      frame: window === window.top ? "top" : "iframe",
    });

    await ensurePageLoaded();
    await delay(1500);

    // If we are on a job posting page, attempt an initial "Apply" click.
    if (!isInApplicationFlow()) {
      const applyBtn = findButtonLike(["apply"]);
      if (applyBtn) {
        clickElement(applyBtn);
        await delay(2000);
      }
    }

    // Handle Workday's "Autofill with Resume" / "Apply Manually" choice modal.
    const modalHandled = await handleWorkdayEntryModal();
    if (modalHandled) {
      await delay(2000);
    }

    // Stop cleanly if Workday presents a Sign In / Create Account wall.
    if (isWorkdayAuthWall()) {
      log.info("Detected Workday Sign In / Create Account wall — stopping.");
      return { success: false, skip: true, error: "requires_manual_login" };
    }

    let lastStage = null;

    for (let step = 0; step < MAX_STEPS; step++) {
      await delay(1200);

      if (isWorkdayAuthWall()) {
        log.info("Hit Workday auth wall mid-flow — stopping.");
        return { success: false, skip: true, error: "requires_manual_login" };
      }

      const stage = getWorkdayStageLabel();
      if (stage) log.info(`Stage: "${stage}" (step ${step + 1}/${MAX_STEPS})`);
      if (stage) lastStage = stage;

      // Stop pre-submit (guided mode).
      const submitBtn = findSubmitLikeButton();
      if (submitBtn) {
        log.info("Reached submit step — stopping (guided mode).");
        return { success: false, skip: true, error: "requires_manual_submit" };
      }

      await waitForStability();

      const filled = await fillVisibleFields({ stage: stage || lastStage });
      if (filled > 0) log.info(`Filled ${filled} field(s)`);

      // Click a navigation button if present.
      const nextBtn =
        findButtonLike(["save and continue"]) ||
        findButtonLike(["next", "continue", "review", "proceed"]);

      if (nextBtn) {
        clickElement(nextBtn);
        await waitForTransition({ prevStage: stage || lastStage });
        continue;
      }

      // If we can’t find navigation and we’re not at submit, just wait a bit
      // for Workday to render the next section.
      await delay(1500);
    }

    return { success: false, error: "workday_flow_incomplete" };
  }

  function isInApplicationFlow() {
    // Workday applications almost always render the progress bar.
    return !!document.querySelector('[data-automation-id="progressBar"]');
  }

  function isWorkdayAuthWall() {
    try {
      const pw = document.querySelector('input[type="password"]');
      if (pw && isVisible(pw)) return true;
      const headings = Array.from(document.querySelectorAll("h1, h2, h3, [role='dialog'] h2"));
      for (const h of headings) {
        if (!isVisible(h)) continue;
        const t = normalizeText(h.textContent || "");
        if (t === "sign in" || t === "create account" || t.includes("sign in to your account")) {
          return true;
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  async function handleWorkdayEntryModal() {
    try {
      const preferResume = Boolean(_resumeAttachment?.base64);
      const targets = preferResume
        ? ["autofill with resume", "apply manually"]
        : ["apply manually", "autofill with resume"];
      for (const label of targets) {
        const btn =
          document.querySelector(`[data-automation-id="${label === "apply manually" ? "applyManually" : "autofillWithResume"}"]`) ||
          findButtonLike([label]);
        if (btn && isVisible(btn) && !isDisabled(btn)) {
          log.info(`Entry modal: clicking "${label}"`);
          clickElement(btn);
          return true;
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function getWorkdayStageLabel() {
    try {
      const progressBar = document.querySelector(
        '[data-automation-id="progressBar"]'
      );
      const curStep = progressBar?.querySelector(
        '[data-automation-id="progressBarActiveStep"]'
      );
      const label = curStep?.children?.[2]?.textContent || null;
      return label ? String(label).trim().slice(0, 120) : null;
    } catch {
      return null;
    }
  }

  async function fillVisibleFields(ctx) {
    let filled = 0;

    // 1) Resume upload (Workday often requires this early)
    try {
      if (_resumeAttachment?.base64 && globalThis.JobPilotResumeFile) {
        const input =
          findWorkdayResumeInput() ||
          globalThis.JobPilotResumeFile.findResumeFileInput(
            document.documentElement,
            typeof globalThis.getFieldLabel === "function"
              ? globalThis.getFieldLabel
              : null
          );
        if (input && (!input.files || input.files.length === 0)) {
          const ok = globalThis.JobPilotResumeFile.setFileInputFromBase64(
            input,
            _resumeAttachment.base64,
            _resumeAttachment.fileName || "resume.pdf"
          );
          if (ok) {
            filled++;
            await delay(600);
          }
        }
      }
    } catch (e) {
      log.warn("Resume upload failed:", e?.message || String(e));
    }

    // 1b) Workday stable IDs/names (often present even when data-automation-* is null)
    try {
      filled += fillByWorkdayIdName(_resumeData);
    } catch (e) {
      log.warn("fillByWorkdayIdName failed:", e?.message || String(e));
    }

    // 1c) Stage-aware helpers (conservative defaults)
    try {
      filled += fillWorkdayRadiosAndCheckboxes({
        stage: ctx?.stage || null,
      });
    } catch (e) {
      log.warn("fillWorkdayRadiosAndCheckboxes failed:", e?.message || String(e));
    }

    // 1d) Workday dropdown/listbox selection (strict matching, no blind guesses)
    try {
      filled += await fillWorkdayListboxDropdowns(_resumeData);
    } catch (e) {
      log.warn("fillWorkdayListboxDropdowns failed:", e?.message || String(e));
    }

    // 1d-2) Workday searchable prompt / multiselect widgets (country, state, school, phone code, etc.)
    try {
      filled += await fillWorkdaySearchablePrompts(_resumeData);
    } catch (e) {
      log.warn("fillWorkdaySearchablePrompts failed:", e?.message || String(e));
    }

    // 1e) Workday multi-entry sections (experience/education) — idempotent & row-scoped
    try {
      filled += await fillWorkdayExperienceEntries(_resumeData);
    } catch (e) {
      log.warn("fillWorkdayExperienceEntries failed:", e?.message || String(e));
    }
    try {
      filled += await fillWorkdayEducationEntries(_resumeData);
    } catch (e) {
      log.warn("fillWorkdayEducationEntries failed:", e?.message || String(e));
    }

    // 2) Workday-specific basics via stable automation attributes
    const basic = buildBasicAutofillMap(_resumeData);
    for (const [needle, value] of Object.entries(basic)) {
      if (!value) continue;
      const input = queryByAutomationNeedle(needle, "input, textarea");
      if (input && !String(input.value || "").trim()) {
        setNativeValueSafe(input, value);
        filled++;
        await delay(120);
      }
    }

    // 3) AI fallback for unknown long-answer questions BEFORE generic filler (never overwrites).
    try {
      if (typeof fillLongAnswerWithAI === "function") {
        const candidates = Array.from(
          document.querySelectorAll("textarea, input[aria-multiline='true']")
        );
        for (const el of candidates) {
          if (!el || !isVisible(el) || isDisabled(el)) continue;
          if (String(el.value || "").trim()) continue;
          const label = getFieldLikeLabel(el);
          const did = await fillLongAnswerWithAI(
            el,
            label,
            _resumeData,
            _jobContext,
            {
              onSkip: (d) =>
                log.info("AI skip", d?.reason || "", (d?.label || "").slice(0, 80)),
            }
          );
          if (did) {
            filled++;
            await delay(150);
          }
        }
      }
    } catch (e) {
      log.warn("AI long-answer fill failed:", e?.message || String(e));
    }

    // 3b) Generic fallback: run shared filler on plain inputs/selects only (skip long answers).
    try {
      if (typeof fillAllFields === "function") {
        filled += fillAllFields(document.documentElement, _resumeData, undefined, {
          skipLongAnswers: true,
        });
      }
    } catch (e) {
      log.warn("fillAllFields failed:", e?.message || String(e));
    }

    // 4) Nudge after fill (React-controlled inputs / validations)
    try {
      if (typeof nudgeFormAfterFill === "function") {
        nudgeFormAfterFill(document.documentElement, globalThis.PanelKernel);
      }
    } catch {
      /* ignore */
    }

    return filled;
  }

  function pad2(v) {
    if (v == null || v === "") return "";
    const n = parseInt(String(v), 10);
    if (!Number.isFinite(n)) return String(v);
    return String(n).padStart(2, "0");
  }

  function findRowContainer(el, prefix) {
    if (!el) return null;
    try {
      return (
        el.closest(`[data-automation-id^="${prefix}"]`) ||
        el.closest('[data-automation-id^="workExperience-"]') ||
        el.closest('[data-automation-id^="education-"]') ||
        el.closest("fieldset") ||
        el.closest("section") ||
        null
      );
    } catch {
      return null;
    }
  }

  async function fillWorkdayExperienceEntries(resumeData) {
    const entries = resumeData?.experience?.entries || [];
    if (!Array.isArray(entries) || entries.length === 0) return 0;

    // Never fall back to a generic global [data-automation-id*="add-button"].
    const addBtn =
      findWorkdayAddButton(["work experience", "experience"]) ||
      queryButtonByText(["add", "work experience"]) ||
      document.querySelector(
        'button[aria-label*="add work experience" i], button[aria-label*="add experience" i]'
      ) ||
      null;

    // Count existing experience rows so re-clicking Autofill does not duplicate rows.
    const countExistingRows = () =>
      Math.max(
        queryAllByWorkdayWrapperNeedle("jobTitle", "input").length,
        queryAllByAutomationNeedle("jobTitle", "input").length
      );

    // Fill at most 3 entries for safety (Acowale, Qureal AI, YouEkko).
    const max = Math.min(entries.length, 3);
    let existing = countExistingRows();
    if (!addBtn && existing === 0) return 0;

    let filled = 0;

    for (let i = 0; i < max; i++) {
      if (i >= existing) {
        if (!addBtn || !isVisible(addBtn) || isDisabled(addBtn)) break;
        clickElement(addBtn);
        await delay(1200);
        existing = countExistingRows();
      }

      const e = entries[i] || {};

      const titleEl =
        queryAllByWorkdayWrapperNeedle("jobTitle", "input")[i] ||
        queryAllByAutomationNeedle("jobTitle", "input")[i] ||
        null;
      const companyEl =
        queryAllByWorkdayWrapperNeedle("companyName", "input")[i] ||
        queryAllByAutomationNeedle("companyName", "input")[i] ||
        null;
      const locEl =
        queryAllByWorkdayWrapperNeedle("location", "input")[i] ||
        queryAllByAutomationNeedle("location", "input")[i] ||
        null;

      filled += fillIfEmpty(titleEl, e.title);
      filled += fillIfEmpty(companyEl, e.company);
      if (e.location) filled += fillIfEmpty(locEl, e.location);

      // Workday "I currently work here" checkbox unlocks/hides end date fields.
      if (e.isCurrent) {
        const curCb =
          queryAllByWorkdayWrapperNeedle("currentlyWorkHere", "input[type='checkbox']")[i] ||
          queryAllByAutomationNeedle("currentlyWorkHere", "input[type='checkbox']")[i] ||
          null;
        if (curCb && !curCb.checked) {
          try {
            clickElement(curCb);
            curCb.dispatchEvent(new Event("change", { bubbles: true }));
          } catch {
            /* ignore */
          }
        }
      }

      // Scope label-based fallback strictly to this row container.
      const rowRoot = findRowContainer(titleEl || companyEl, "workExperience-");
      if (rowRoot) {
        filled += fillWorkdayEntryByLabels(e, rowRoot);
      }

      // Dates: zero-pad months (e.g. "08" instead of "8") for Workday dateSection inputs.
      if (e.startMonth) {
        filled += fillIfEmpty(
          queryAllByWorkdayWrapperNeedle("startDate-dateSectionMonth", "input")[i] ||
            queryAllByAutomationNeedle("startDate-dateSectionMonth", "input")[i] ||
            null,
          pad2(e.startMonth)
        );
      }
      if (e.startYear) {
        filled += fillIfEmpty(
          queryAllByWorkdayWrapperNeedle("startDate-dateSectionYear", "input")[i] ||
            queryAllByAutomationNeedle("startDate-dateSectionYear", "input")[i] ||
            null,
          String(e.startYear)
        );
      }
      if (!e.isCurrent && e.endMonth) {
        filled += fillIfEmpty(
          queryAllByWorkdayWrapperNeedle("endDate-dateSectionMonth", "input")[i] ||
            queryAllByAutomationNeedle("endDate-dateSectionMonth", "input")[i] ||
            null,
          pad2(e.endMonth)
        );
      }
      if (!e.isCurrent && e.endYear) {
        filled += fillIfEmpty(
          queryAllByWorkdayWrapperNeedle("endDate-dateSectionYear", "input")[i] ||
            queryAllByAutomationNeedle("endDate-dateSectionYear", "input")[i] ||
            null,
          String(e.endYear)
        );
      }
      if (e.description) {
        filled += fillIfEmpty(
          queryAllByWorkdayWrapperNeedle("roleDescription", "textarea")[i] ||
            queryAllByAutomationNeedle("roleDescription", "textarea")[i] ||
            null,
          String(e.description)
        );
      }

      await delay(400);
      if (rowRoot && typeof nudgeFormAfterFill === "function") {
        try {
          nudgeFormAfterFill(rowRoot, globalThis.PanelKernel);
        } catch {}
      }
    }

    return filled;
  }

  async function fillWorkdayEducationEntries(resumeData) {
    const entries = resumeData?.education || resumeData?.educationEntries || [];
    const edus = Array.isArray(entries) ? entries : [];
    if (edus.length === 0) return 0;

    // Never fall back to a generic global [data-automation-id*="add-button"].
    const addBtn =
      findWorkdayAddButton(["education"]) ||
      queryButtonByText(["add", "education"]) ||
      document.querySelector('button[aria-label*="add education" i]') ||
      null;

    const countExistingRows = () =>
      Math.max(
        queryAllByWorkdayWrapperNeedle("schoolName", "input").length,
        queryAllByAutomationNeedle("schoolName", "input").length,
        queryAllByWorkdayWrapperNeedle("degree", "input").length
      );

    const max = Math.min(edus.length, 2);
    let existing = countExistingRows();
    if (!addBtn && existing === 0) return 0;

    let filled = 0;

    for (let i = 0; i < max; i++) {
      if (i >= existing) {
        if (!addBtn || !isVisible(addBtn) || isDisabled(addBtn)) break;
        clickElement(addBtn);
        await delay(1200);
        existing = countExistingRows();
      }

      const e = edus[i] || {};
      const schoolVal = typeof e === "string" ? e : e.school;

      const schoolEl =
        queryAllByWorkdayWrapperNeedle("schoolName", "input")[i] ||
        queryAllByAutomationNeedle("schoolName", "input")[i] ||
        null;
      const degreeEl =
        queryAllByWorkdayWrapperNeedle("degree", "input")[i] ||
        queryAllByAutomationNeedle("degree", "input")[i] ||
        null;
      const fieldEl =
        queryAllByWorkdayWrapperNeedle("fieldOfStudy", "input")[i] ||
        queryAllByAutomationNeedle("fieldOfStudy", "input")[i] ||
        null;
      const gpaEl =
        queryAllByWorkdayWrapperNeedle("gradeAverage", "input")[i] ||
        queryAllByAutomationNeedle("gradeAverage", "input")[i] ||
        null;

      if (schoolVal) filled += fillIfEmpty(schoolEl, String(schoolVal));
      if (e.degree) filled += fillIfEmpty(degreeEl, String(e.degree));
      if (e.fieldOfStudy) filled += fillIfEmpty(fieldEl, String(e.fieldOfStudy));
      if (e.gpa) filled += fillIfEmpty(gpaEl, String(e.gpa));

      // Scope label-based fallback strictly to this education row container.
      const rowRoot = findRowContainer(schoolEl || degreeEl, "education-");
      if (rowRoot && typeof e === "object") {
        filled += fillWorkdayEducationByLabels(e, rowRoot);
      }
    }

    return filled;
  }

  function queryAllByAutomationNeedle(needle, selector) {
    const n = String(needle || "").toLowerCase();
    const res = [];
    const els = document.querySelectorAll(selector);
    for (const el of els) {
      try {
        const attrs = [
          el.id,
          el.name,
          el.getAttribute("data-automation-id"),
          el.getAttribute("data-automation-label"),
          el.getAttribute("aria-label"),
        ]
          .filter(Boolean)
          .map((x) => String(x).toLowerCase());
        if (attrs.some((a) => a.includes(n) && !a.includes("phonecode"))) {
          res.push(el);
        }
      } catch {
        /* ignore */
      }
    }
    return res;
  }

  /**
   * Workday commonly puts the stable identifier on a wrapper like:
   *   <div data-automation-id="formField-roleDescription"> ... <textarea id="workExperience-31--roleDescription">
   * So we query wrappers and then pull the inner input/textarea.
   */
  function queryAllByWorkdayWrapperNeedle(needle, innerSelector) {
    try {
      const n = String(needle || "").toLowerCase();
      const selector =
        `[data-automation-id*="formfield-${n}" i],` +
        `[data-automation-id*="formField-${n}" i],` +
        `[data-automation-id*="${n}" i]`;
      const wrappers = Array.from(document.querySelectorAll(selector)).filter((w) =>
        isVisible(w)
      );
      const out = [];
      for (const w of wrappers) {
        const el = w.querySelector(innerSelector);
        if (el && isVisible(el) && !isDisabled(el)) out.push(el);
      }
      return out;
    } catch {
      return [];
    }
  }

  function findWorkdayAddButton(sectionKeywords) {
    try {
      const keys = (sectionKeywords || [])
        .map((s) => normalizeText(s))
        .filter(Boolean);
      if (keys.length === 0) return null;

      const buttons = Array.from(
        document.querySelectorAll("button, [role='button'], a")
      ).filter((b) => isVisible(b) && !isDisabled(b));

      const nearbySectionText = (b) => {
        try {
          // Walk up a few ancestors and also check previous siblings for headings.
          let el = b;
          for (let i = 0; el && i < 8; i++, el = el.parentElement) {
            if (!el) break;

            const heading =
              el.querySelector?.("h1,h2,h3,h4,legend,[role='heading'],[data-automation-label]") ||
              null;
            const ht = normalizeText(
              heading?.textContent ||
                heading?.getAttribute?.("data-automation-label") ||
                ""
            );
            if (ht) return ht;

            // Previous siblings often contain "Work Experience" heading in Workday.
            let sib = el.previousElementSibling;
            for (let j = 0; sib && j < 6; j++, sib = sib.previousElementSibling) {
              const st = normalizeText(sib.textContent || "");
              if (st && st.length <= 120) return st;
            }
          }
        } catch {
          /* ignore */
        }
        return "";
      };

      const scoreBtn = (b) => {
        const t = normalizeText(b.textContent || "");
        const aria = normalizeText(b.getAttribute("aria-label") || "");
        const aid = normalizeText(b.getAttribute("data-automation-id") || "");
        const combined = `${t} ${aria} ${aid}`.trim();
        if (!combined.includes("add")) return -1;

        // Strong signal: aria-label contains the section keyword.
        if (keys.some((k) => aria.includes(k))) return 100;
        if (keys.some((k) => t.includes(k))) return 80;

        // Medium signal: nearby container heading contains keyword.
        const container =
          b.closest("section, fieldset, [data-automation-id], [class*='section'], [class*='panel']") ||
          b.parentElement;
        const blob = normalizeText(
          container?.querySelector?.("h1,h2,h3,h4,legend,label")?.textContent ||
            container?.textContent ||
            ""
        );
        if (keys.some((k) => blob.includes(k))) return 60;

        // Workday often renders just "Add" — use nearby heading/sibling text.
        const near = nearbySectionText(b);
        if (near && keys.some((k) => near.includes(k))) return 70;

        return 10;
      };

      let best = null;
      let bestScore = 0;
      for (const b of buttons) {
        const s = scoreBtn(b);
        if (s > bestScore) {
          bestScore = s;
          best = b;
        }
      }
      return bestScore >= 50 ? best : null;
    } catch {
      return null;
    }
  }

  function fillWorkdayEntryByLabels(e, rowRoot) {
    try {
      if (!e || typeof e !== "object" || !rowRoot) return 0;
      const fields = Array.from(rowRoot.querySelectorAll("input, textarea")).filter(
        (el) =>
          isVisible(el) &&
          !isDisabled(el) &&
          !String(el.value || "").trim() &&
          el.type !== "hidden" &&
          el.type !== "file"
      );

      let filled = 0;

      const labelOf = (el) => {
        try {
          if (typeof globalThis.getFieldLabel === "function") return normalizeText(globalThis.getFieldLabel(el));
        } catch {}
        return normalizeText(el.getAttribute("aria-label") || el.getAttribute("name") || el.id || "");
      };

      for (const el of fields) {
        const label = labelOf(el);
        if (!label) continue;

        if (e.title && (label.includes("job title") || (label.includes("title") && !label.includes("subtitle")))) {
          setNativeValueSafe(el, String(e.title));
          filled++;
          continue;
        }
        if (e.company && (label.includes("company") || label.includes("employer") || label.includes("organization"))) {
          setNativeValueSafe(el, String(e.company));
          filled++;
          continue;
        }
        if (
          e.description &&
          (label.includes("role description") ||
            label.includes("job description") ||
            label.includes("description") ||
            label.includes("responsibil") ||
            label.includes("summary"))
        ) {
          setNativeValueSafe(el, String(e.description));
          filled++;
          continue;
        }

        if (e.startMonth && label.includes("start") && label.includes("month")) {
          setNativeValueSafe(el, pad2(e.startMonth));
          filled++;
          continue;
        }
        if (e.startYear && label.includes("start") && label.includes("year")) {
          setNativeValueSafe(el, String(e.startYear));
          filled++;
          continue;
        }
        if (!e.isCurrent && e.endMonth && label.includes("end") && label.includes("month")) {
          setNativeValueSafe(el, pad2(e.endMonth));
          filled++;
          continue;
        }
        if (!e.isCurrent && e.endYear && label.includes("end") && label.includes("year")) {
          setNativeValueSafe(el, String(e.endYear));
          filled++;
          continue;
        }
      }

      return filled;
    } catch {
      return 0;
    }
  }

  function fillWorkdayEducationByLabels(ed, rowRoot) {
    try {
      if (!ed || typeof ed !== "object" || !rowRoot) return 0;
      const fields = Array.from(rowRoot.querySelectorAll("input, textarea")).filter(
        (el) =>
          isVisible(el) &&
          !isDisabled(el) &&
          !String(el.value || "").trim() &&
          el.type !== "hidden" &&
          el.type !== "file"
      );

      let filled = 0;

      const labelOf = (el) => {
        try {
          if (typeof globalThis.getFieldLabel === "function") return normalizeText(globalThis.getFieldLabel(el));
        } catch {}
        return normalizeText(el.getAttribute("aria-label") || el.getAttribute("name") || el.id || "");
      };

      for (const el of fields) {
        const label = labelOf(el);
        if (!label) continue;

        if (ed.school && (label.includes("school") || label.includes("university") || label.includes("institution"))) {
          setNativeValueSafe(el, String(ed.school));
          filled++;
          continue;
        }
        if (ed.degree && label.includes("degree")) {
          setNativeValueSafe(el, String(ed.degree));
          filled++;
          continue;
        }
        if (ed.fieldOfStudy && (label.includes("field") || label.includes("major") || label.includes("study"))) {
          setNativeValueSafe(el, String(ed.fieldOfStudy));
          filled++;
          continue;
        }
        if (ed.gpa && (label.includes("gpa") || label.includes("grade") || label.includes("cgpa"))) {
          setNativeValueSafe(el, String(ed.gpa));
          filled++;
          continue;
        }

        if (ed.startMonth && label.includes("start") && label.includes("month")) {
          setNativeValueSafe(el, String(ed.startMonth));
          filled++;
          continue;
        }
        if (ed.startYear && label.includes("start") && label.includes("year")) {
          setNativeValueSafe(el, String(ed.startYear));
          filled++;
          continue;
        }
        if (ed.endMonth && label.includes("end") && label.includes("month")) {
          setNativeValueSafe(el, String(ed.endMonth));
          filled++;
          continue;
        }
        if (ed.endYear && label.includes("end") && label.includes("year")) {
          setNativeValueSafe(el, String(ed.endYear));
          filled++;
          continue;
        }
      }

      return filled;
    } catch {
      return 0;
    }
  }

  function fillIfEmpty(el, value) {
    if (!el || !value) return 0;
    if (!isVisible(el) || isDisabled(el)) return 0;
    if (String(el.value || "").trim()) return 0;
    setNativeValueSafe(el, value);
    return 1;
  }

  function queryButtonByText(parts) {
    const needles = (parts || []).map((p) => normalizeText(p));
    const btns = Array.from(document.querySelectorAll("button, [role='button'], a"));
    for (const b of btns) {
      if (!isVisible(b) || isDisabled(b)) continue;
      const t = normalizeText(b.textContent || b.getAttribute("aria-label") || "");
      if (!t) continue;
      let ok = true;
      for (const n of needles) {
        if (!n) continue;
        if (!t.includes(n)) {
          ok = false;
          break;
        }
      }
      if (ok) return b;
    }
    return null;
  }

  function findBestOption(options, desired) {
    const desiredLower = normalizeText(desired);
    if (!desiredLower) return null;

    // 1) Exact match
    for (const opt of options) {
      const tx = normalizeText(opt.textContent || opt.getAttribute("aria-label") || "");
      if (tx === desiredLower) return opt;
    }

    // 2) Whole-word / boundary match (prevents "no" matching "no longer authorized")
    const esc = desiredLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wordRe = new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, "i");
    for (const opt of options) {
      const tx = normalizeText(opt.textContent || opt.getAttribute("aria-label") || "");
      if (tx && wordRe.test(tx)) return opt;
    }

    // 3) "Prefer not to say" variants
    if (desiredLower.includes("prefer")) {
      return (
        options.find((o) => {
          const tx = normalizeText(o.textContent || "");
          return tx.includes("prefer not") || tx.includes("decline to");
        }) || null
      );
    }

    return null;
  }

  function splitPhoneNumber(raw) {
    const s = String(raw || "").trim();
    if (!s) return { countryCode: "", localNumber: "" };
    const m = s.match(/^(\+\d{1,3})[\s.-]*(.+)$/);
    if (m) {
      const localDigits = m[2].replace(/[^\d]/g, "");
      return { countryCode: m[1], localNumber: localDigits || m[2].trim() };
    }
    return { countryCode: "", localNumber: s.replace(/[^\d]/g, "") || s };
  }

  function deriveAddressParts(resumeData) {
    const locParts = String(resumeData?.location || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    return {
      line1: resumeData?.address?.line1 ? String(resumeData.address.line1) : "",
      line2: resumeData?.address?.line2 ? String(resumeData.address.line2) : "",
      city:
        resumeData?.address?.city || locParts[0] || "",
      region: resumeData?.address?.region ? String(resumeData.address.region) : "",
      country:
        resumeData?.address?.country ||
        (locParts.length > 1 ? locParts[locParts.length - 1] : ""),
      postalCode: resumeData?.address?.postalCode
        ? String(resumeData.address.postalCode)
        : "",
    };
  }

  async function fillWorkdaySearchablePrompts(resumeData) {
    const searchBoxes = Array.from(
      document.querySelectorAll(
        'input[data-automation-id="searchBox"], [data-automation-id="multiSelectContainer"] input'
      )
    ).filter((el) => isVisible(el) && !isDisabled(el));

    if (searchBoxes.length === 0) return 0;

    const addr = deriveAddressParts(resumeData);
    const phone = splitPhoneNumber(resumeData?.phone);

    const valueForLabel = (label, input) => {
      const t = normalizeText(label);
      const containerAid = normalizeText(
        input.closest("[data-automation-id]")?.getAttribute("data-automation-id") || ""
      );
      const merged = `${t} ${containerAid}`;

      if (merged.includes("countryphonecode") || merged.includes("phone code")) {
        return phone.countryCode === "+91" ? "India (+91)" : phone.countryCode || "";
      }
      if (merged.includes("country")) return addr.country;
      if (merged.includes("state") || merged.includes("region") || merged.includes("province")) {
        return addr.region;
      }
      if (merged.includes("school") || merged.includes("university")) {
        return resumeData?.education?.[0]?.school || "";
      }
      if (merged.includes("field of study") || merged.includes("major")) {
        return resumeData?.education?.[0]?.fieldOfStudy || "";
      }
      return "";
    };

    let filled = 0;

    for (const input of searchBoxes) {
      const wrapper = input.closest('[data-automation-id="multiSelectContainer"]') || input.parentElement;
      // Skip if a chip/selection is already present.
      if (wrapper?.querySelector('[data-automation-id="selectedItem"]')) continue;
      if (String(input.value || "").trim()) continue;

      const label = getFieldLikeLabel(input);
      const desired = valueForLabel(label, input);
      if (!desired) continue;

      try {
        input.focus();
        clickElement(input);
        setNativeValueSafe(input, desired);
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
        await delay(700);

        const options = Array.from(
          document.querySelectorAll('[data-automation-id="promptOption"], [role="option"]')
        ).filter((o) => isVisible(o));
        const picked = findBestOption(options, desired);
        if (picked) {
          clickElement(picked);
          filled++;
          await delay(350);
        } else {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        }
      } catch {
        /* ignore widget errors */
      }
    }

    return filled;
  }

  async function fillWorkdayListboxDropdowns(resumeData) {
    // Workday commonly renders dropdown triggers as <button> with aria-haspopup="listbox"
    // and a listbox as <ul role="listbox"> after clicking.
    const triggers = Array.from(
      document.querySelectorAll(
        'button[aria-haspopup="listbox"], [role="combobox"][aria-haspopup="listbox"]'
      )
    ).filter((el) => isVisible(el) && !isDisabled(el));

    if (triggers.length === 0) return 0;

    const addr = deriveAddressParts(resumeData);
    const phone = splitPhoneNumber(resumeData?.phone);
    const eeo = resumeData?.eeo || {};
    const we = resumeData?.workEligibility || {};

    // Strictly use configured profile values — never guess legal/eligibility answers.
    const desiredByLabel = (label, trig) => {
      const t = normalizeText(label);
      const aid = normalizeText(trig?.getAttribute?.("data-automation-id") || "");
      const merged = `${t} ${aid}`;
      if (!merged) return null;

      if (merged.includes("countryphonecode") || merged.includes("country phone code")) {
        return phone.countryCode === "+91" ? "India (+91)" : phone.countryCode || null;
      }
      if (merged.includes("relocat")) return we.willingToRelocate || null;
      if (merged.includes("authorized to work") || (merged.includes("authorized") && merged.includes("country")))
        return we.authorizedToWork || null;
      if (merged.includes("sponsor") || merged.includes("visa") || merged.includes("immigration"))
        return we.needsSponsorship || null;
      if (merged.includes("country") && !merged.includes("phone")) return addr.country || null;
      if (merged.includes("state") || merged.includes("province") || merged.includes("region"))
        return addr.region || null;

      // EEO: read canonical nested resumeData.eeo.* (with flat fallback).
      if (t.includes("gender")) return eeo.gender || resumeData?.gender || null;
      if (t.includes("race") || t.includes("ethnicity"))
        return eeo.raceEthnicity || resumeData?.race || null;
      if (t.includes("veteran")) return eeo.veteranStatus || resumeData?.veteranStatus || null;
      if (t.includes("disability")) return eeo.disabilityStatus || resumeData?.disabilityStatus || null;

      return null;
    };

    let filled = 0;

    for (const trig of triggers) {
      const container =
        trig.closest("[data-automation-id], [class*='formField'], [class*='field']") ||
        trig.parentElement;
      const label =
        container?.querySelector("label, legend, [data-automation-label], [class*='label']")?.textContent ||
        trig.getAttribute("aria-label") ||
        "";

      const desired = desiredByLabel(label, trig);
      if (!desired) continue;

      // Skip if trigger already has a chosen value
      const currentText = normalizeText(trig.textContent || "");
      if (currentText && !currentText.includes("select") && !currentText.includes("choose")) {
        continue;
      }

      clickElement(trig);
      await delay(650);

      const listbox =
        document.querySelector('ul[role="listbox"]') ||
        document.querySelector('[role="listbox"]');
      if (!listbox) continue;

      const options = Array.from(
        listbox.querySelectorAll('[role="option"], li, li div')
      ).filter((o) => isVisible(o));
      if (options.length === 0) continue;

      const picked = findBestOption(options, desired);

      if (picked) {
        clickElement(picked);
        filled++;
        await delay(450);
      } else {
        // Close listbox to avoid blocking the runner
        try {
          document.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
          );
        } catch {}
        await delay(200);
      }
    }

    return filled;
  }

  function fillByWorkdayIdName(resumeData) {
    const fullName = String(resumeData?.name || "").trim();
    const parts = fullName.split(/\s+/).filter(Boolean);
    const firstName = resumeData?.firstName || parts[0] || "";
    const lastName =
      resumeData?.lastName || (parts.length > 1 ? parts[parts.length - 1] : "");
    const phone = splitPhoneNumber(resumeData?.phone);
    const addr = deriveAddressParts(resumeData);

    const pairs = [
      ["name--legalName--firstName", firstName],
      ["name--legalName--lastName", lastName],
      ["legalName--firstName", firstName],
      ["legalName--lastName", lastName],

      // Phone (local number without country code prefix)
      ["phoneNumber--phoneNumber", phone.localNumber],
      ["phoneNumber", phone.localNumber],

      // Structured address fields
      ["address--addressLine1", addr.line1],
      ["address--addressLine2", addr.line2],
      ["address--city", addr.city],
      ["city", addr.city],
      ["address--postalCode", addr.postalCode],
      ["postalCode", addr.postalCode],

      // Email & socials
      ["emailAddress", resumeData?.email ? String(resumeData.email) : ""],
      ["linkedin", resumeData?.linkedinUrl ? String(resumeData.linkedinUrl) : ""],
      ["github", resumeData?.socials?.githubUrl ? String(resumeData.socials.githubUrl) : ""],
      ["website", resumeData?.socials?.portfolioUrl ? String(resumeData.socials.portfolioUrl) : ""],
    ];

    let filled = 0;
    for (const [needle, value] of pairs) {
      if (!value) continue;
      const el =
        document.getElementById(needle) ||
        document.querySelector(`input[name="${cssEscape(needle)}"], textarea[name="${cssEscape(needle)}"]`);
      if (!el) continue;
      if (!isVisible(el)) continue;
      if (String(el.value || "").trim()) continue;
      if (String(el.id || "").toLowerCase().includes("countryphonecode")) continue;
      if (String(el.name || "").toLowerCase().includes("countryphonecode")) continue;
      setNativeValueSafe(el, value);
      filled++;
    }
    return filled;
  }

  function fillWorkdayRadiosAndCheckboxes() {
    const root = document.documentElement;
    const we = _resumeData?.workEligibility || {};

    // Group radios by name
    const radios = Array.from(root.querySelectorAll("input[type='radio']"));
    const groups = new Map();
    for (const r of radios) {
      const name = r.getAttribute("name");
      if (!name) continue;
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(r);
    }

    let filled = 0;

    for (const [, group] of groups.entries()) {
      if (group.some((r) => r.checked)) continue;

      const question = normalizeText(getNearbyQuestionText(group[0]));
      if (!question) continue;

      // Only answer radio groups when backed by explicit profile data — never guess!
      let desired = null;
      if (question.includes("authorized to work") || (question.includes("legally") && question.includes("work"))) {
        desired = we.authorizedToWork || null;
      } else if (question.includes("sponsor") || question.includes("visa")) {
        desired = we.needsSponsorship || null;
      } else if (question.includes("relocat")) {
        desired = we.willingToRelocate || null;
      }

      if (!desired) continue;
      const pick = pickRadioByLabel(group, desired);
      if (pick) {
        const target = getRadioClickTarget(pick);
        clickElement(target);
        try {
          pick.dispatchEvent(new Event("change", { bubbles: true }));
          pick.dispatchEvent(new Event("input", { bubbles: true }));
        } catch {}
        filled++;
      }
    }

    // Never auto-check marketing, SMS opt-in, or unreviewed consent/legal boxes.
    return filled;
  }

  function pickRadioByLabel(group, needle) {
    const n = normalizeText(needle);
    for (const r of group) {
      const t = normalizeText(getRadioLabel(r));
      if (t === n || t.startsWith(n) || t.includes(n)) return r;
    }
    return null;
  }

  function getRadioLabel(radio) {
    try {
      const wrap = radio.closest("label");
      if (wrap) return wrap.textContent || "";
      const id = radio.id;
      if (id) {
        const lbl = radio.getRootNode()?.querySelector?.(`label[for="${cssEscape(id)}"]`);
        if (lbl) return lbl.textContent || "";
      }
    } catch {}
    return radio.value || "";
  }

  function getRadioClickTarget(radio) {
    try {
      const id = radio.id;
      if (id) {
        const lbl = radio.parentElement?.querySelector?.(`label[for="${cssEscape(id)}"]`);
        if (lbl) return lbl;
        const rootLbl = radio.getRootNode()?.querySelector?.(`label[for="${cssEscape(id)}"]`);
        if (rootLbl) return rootLbl;
      }
      const wrap = radio.closest("label");
      if (wrap) return wrap;
      return radio;
    } catch {
      return radio;
    }
  }

  function getNearbyQuestionText(el) {
    try {
      // Look for a nearby legend/label/heading
      const fieldset = el.closest("fieldset");
      if (fieldset) {
        const legend = fieldset.querySelector("legend");
        if (legend && isVisible(legend)) return legend.textContent || "";
        const h = fieldset.querySelector("h1, h2, h3, h4, [class*='label']");
        if (h && isVisible(h)) return h.textContent || "";
      }
      const container = el.closest("[data-automation-id], [class*='field'], [class*='formField']");
      if (container) {
        const lbl = container.querySelector("label, legend, [class*='label'], [data-automation-label]");
        if (lbl && isVisible(lbl)) return lbl.textContent || lbl.getAttribute("data-automation-label") || "";
      }
    } catch {}
    return "";
  }

  function getFieldLikeLabel(el) {
    try {
      if (typeof globalThis.getFieldLabel === "function") return globalThis.getFieldLabel(el) || "";
    } catch {}
    return el.getAttribute("aria-label") || el.getAttribute("name") || el.id || "";
  }

  async function waitForStability() {
    try {
      if (globalThis.PanelKernel?.waitForMutationStability) {
        await globalThis.PanelKernel.waitForMutationStability(
          document.documentElement,
          220,
          4500
        );
        return;
      }
    } catch {
      /* ignore */
    }
    await delay(700);
  }

  async function waitForTransition({ prevStage }) {
    const prev = prevStage || null;
    const deadline = Date.now() + 12000;
    await delay(900);
    while (Date.now() < deadline) {
      await waitForStability();
      const now = getWorkdayStageLabel();
      if (now && prev && now !== prev) return;
      // If stage unavailable, stop once UI mutated and a nav button is present again
      if (findButtonLike(["save and continue"]) || findButtonLike(["next", "continue"])) {
        await delay(600);
        return;
      }
      await delay(450);
    }
  }

  function cssEscape(s) {
    try {
      return CSS && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/"/g, '\\"');
    } catch {
      return String(s).replace(/"/g, '\\"');
    }
  }

  function buildBasicAutofillMap(resumeData) {
    const name = resumeData?.name ? String(resumeData.name).trim() : "";
    const nameParts = name.split(/\s+/).filter(Boolean);
    const firstName = resumeData?.firstName || nameParts[0] || "";
    const lastName =
      resumeData?.lastName ||
      (nameParts.length > 1 ? nameParts[nameParts.length - 1] : "");
    const phone = splitPhoneNumber(resumeData?.phone);
    const addr = deriveAddressParts(resumeData);

    return {
      firstName,
      lastName,
      email: resumeData?.email ? String(resumeData.email) : "",
      phoneNumber: phone.localNumber,
      addressLine1: addr.line1,
      addressLine2: addr.line2,
      city: addr.city,
      postalCode: addr.postalCode,
      linkedin: resumeData?.linkedinUrl ? String(resumeData.linkedinUrl) : "",
      github: resumeData?.socials?.githubUrl
        ? String(resumeData.socials.githubUrl)
        : "",
      website: resumeData?.socials?.portfolioUrl
        ? String(resumeData.socials.portfolioUrl)
        : "",
    };
  }

  function findWorkdayResumeInput() {
    // Common Workday automation-id for file upload
    return (
      document.querySelector(
        'input[type="file"][data-automation-id*="file-upload" i]'
      ) || document.querySelector('input[type="file"]')
    );
  }

  function queryByAutomationNeedle(needle, selector) {
    const n = String(needle || "").toLowerCase();
    const els = document.querySelectorAll(selector);
    for (const el of els) {
      try {
        const attrs = [
          el.id,
          el.name,
          el.getAttribute("data-automation-id"),
          el.getAttribute("data-automation-label"),
          el.getAttribute("aria-label"),
        ]
          .filter(Boolean)
          .map((x) => String(x).toLowerCase());
        if (attrs.some((a) => a.includes(n) && !a.includes("phonecode"))) {
          return el;
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  function findSubmitLikeButton() {
    const candidates = Array.from(
      document.querySelectorAll("button, [role='button'], a")
    );
    for (const el of candidates) {
      if (!isVisible(el) || isDisabled(el)) continue;
      const t = normalizeText(el.textContent || el.getAttribute("aria-label"));
      const aid = normalizeText(el.getAttribute("data-automation-id"));
      if (t.includes("submit") || aid.includes("submit")) return el;
      if (t.includes("submit application")) return el;
    }
    return null;
  }

  function findButtonLike(labels) {
    const needles = (labels || []).map((s) => normalizeText(s));
    const candidates = Array.from(
      document.querySelectorAll("button, [role='button'], a")
    );
    for (const el of candidates) {
      if (!isVisible(el) || isDisabled(el)) continue;
      const t = normalizeText(el.textContent || "");
      const aria = normalizeText(el.getAttribute("aria-label") || "");
      const aid = normalizeText(el.getAttribute("data-automation-id") || "");

      for (const n of needles) {
        if (!n) continue;
        if (t === n || t.includes(n)) return el;
        if (aria === n || aria.includes(n)) return el;
        if (aid === n || aid.includes(n)) return el;
      }
    }
    return null;
  }

  function setNativeValueSafe(el, value) {
    if (typeof setNativeValue === "function") {
      setNativeValue(el, value);
      return;
    }
    try {
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {
      /* ignore */
    }
  }

  function normalizeText(str) {
    return String(str || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function isVisible(el) {
    if (!el) return false;
    try {
      const style = (el.ownerDocument?.defaultView || window).getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      if (Number(style.opacity) === 0) return false;
    } catch {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return true;
    return false;
  }

  function clickElement(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ block: "center", behavior: "instant" });
    } catch {}
    try {
      el.click();
    } catch {
      try {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      } catch {
        /* ignore */
      }
    }
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function ensurePageLoaded() {
    if (document.readyState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      window.addEventListener("load", done, { once: true });
      document.addEventListener("readystatechange", () => {
        if (document.readyState === "complete") done();
      });
    });
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Workday flow timed out")), ms);
      promise
        .then((r) => {
          clearTimeout(timer);
          resolve(r);
        })
        .catch((e) => {
          clearTimeout(timer);
          reject(e);
        });
    });
  }

  // ── P3: Floating one-tap Autofill pill (mobile extension browsers + desktop) ──
  function mountWorkdayFloatingButton() {
    if (window !== window.top) return;
    if (document.getElementById("jobpilot-wd-fab")) return;
    if (!document.body) return;

    const btn = document.createElement("button");
    btn.id = "jobpilot-wd-fab";
    btn.type = "button";
    btn.textContent = "JobPilot · Autofill";
    btn.style.cssText = [
      "position:fixed",
      "right:16px",
      "bottom:16px",
      "z-index:2147483647",
      "padding:10px 16px",
      "border:none",
      "border-radius:999px",
      "background:linear-gradient(135deg,#6366f1 0%,#4f46e5 100%)",
      "color:#fff",
      "font:600 13px/1 system-ui,-apple-system,sans-serif",
      "box-shadow:0 6px 20px rgba(79,70,229,0.45)",
      "cursor:pointer",
      "touch-action:manipulation",
      "transition:transform .15s ease,opacity .15s ease",
    ].join(";");

    let busy = false;
    btn.addEventListener("click", () => {
      if (busy) return;
      busy = true;
      btn.textContent = "Filling...";
      btn.style.opacity = "0.85";

      try {
        chrome.runtime.sendMessage({ action: "autofillCurrentTab" }, (resp) => {
          const err = chrome.runtime.lastError?.message || resp?.error;
          if (err) {
            btn.textContent =
              err === "not_authenticated" ? "Sign in in JobPilot" : "Fill failed";
            btn.style.background = "#dc2626";
          } else {
            const count = typeof resp?.filled === "number" ? resp.filled : 0;
            btn.textContent = `Filled ${count}`;
            btn.style.background = "#059669";
          }
          setTimeout(() => {
            btn.textContent = "JobPilot · Autofill";
            btn.style.background =
              "linear-gradient(135deg,#6366f1 0%,#4f46e5 100%)";
            btn.style.opacity = "1";
            busy = false;
          }, 2200);
        });
      } catch {
        btn.textContent = "Reload tab";
        btn.style.background = "#dc2626";
        busy = false;
      }
    });

    document.body.appendChild(btn);
  }

  try {
    if (document.body) {
      mountWorkdayFloatingButton();
    } else {
      document.addEventListener("DOMContentLoaded", mountWorkdayFloatingButton, {
        once: true,
      });
    }
  } catch {
    /* ignore */
  }
}

