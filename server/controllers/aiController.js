const logger = require("../utils/logger");

function compactText(s, max = 24000) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? t.slice(0, max) : t;
}

async function callOpenAIChatCompletions({ apiKey, baseUrl, model, messages }) {
  const url = `${String(baseUrl || "https://api.openai.com").replace(/\/+$/, "")}/v1/chat/completions`;

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // Optional OpenRouter attribution headers (safe to send to OpenAI too)
      ...(process.env.OPENROUTER_SITE_URL
        ? { "HTTP-Referer": String(process.env.OPENROUTER_SITE_URL) }
        : {}),
      ...(process.env.OPENROUTER_APP_NAME
        ? { "X-Title": String(process.env.OPENROUTER_APP_NAME) }
        : {}),
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.3,
      max_tokens: 220,
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg =
      data?.error?.message ||
      data?.message ||
      `OpenAI error ${resp.status}`;
    throw new Error(msg);
  }

  const text = data?.choices?.[0]?.message?.content;
  return typeof text === "string" ? text.trim() : "";
}

/**
 * POST /api/ai/generate-answer
 * Body: { question, resumeText, jobTitle, companyName, jobDescription }
 */
async function generateAnswer(req, res) {
  const question = compactText(req.body?.question, 2000);
  const resumeText = compactText(req.body?.resumeText, 24000);
  const jobTitle = compactText(req.body?.jobTitle, 200);
  const companyName = compactText(req.body?.companyName, 200);
  const jobDescription = compactText(req.body?.jobDescription, 8000);

  if (!question) {
    return res.status(400).json({
      success: false,
      message: "question is required",
    });
  }

  const provider = String(process.env.AI_PROVIDER || "openai").toLowerCase();
  const isOpenAICompatible = provider === "openai" || provider === "openrouter";

  try {
    // Only one provider for now; keep API stable for extension.
    if (!isOpenAICompatible) {
      return res.status(501).json({
        success: false,
        message: `AI provider not supported: ${provider}`,
        answer: null,
      });
    }

    // Support OpenRouter without forcing env renames.
    const hasOpenAIKey = Boolean(process.env.OPENAI_API_KEY);
    const hasOpenRouterKey = Boolean(process.env.OPENROUTER_API_KEY);
    const usingOpenRouterKey = !hasOpenAIKey && hasOpenRouterKey;
    const apiKey = process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "OPENAI_API_KEY (or OPENROUTER_API_KEY) not configured",
        answer: null,
      });
    }

    const baseUrl =
      process.env.OPENAI_BASE_URL ||
      (provider === "openrouter" || usingOpenRouterKey
        ? "https://openrouter.ai/api"
        : null) ||
      "https://api.openai.com";

    const model =
      process.env.OPENAI_MODEL ||
      process.env.OPENROUTER_MODEL ||
      "gpt-4o-mini";

    const system = [
      "You are helping a candidate answer a job application question.",
      "Write a concise, professional answer in first person.",
      "Be truthful: only use information from the resume text.",
      "If the resume text doesn't contain relevant info, respond with a short neutral answer that doesn't invent details.",
      "Keep it under 900 characters unless the question clearly asks for more detail.",
    ].join(" ");

    const user = [
      `Question: ${question}`,
      jobTitle || companyName
        ? `Job context: ${jobTitle || "Role"} at ${companyName || "Company"}`
        : "",
      jobDescription ? `Job description (excerpt): ${jobDescription}` : "",
      resumeText ? `Resume text:\n${resumeText}` : "Resume text: (not provided)",
    ]
      .filter(Boolean)
      .join("\n\n");

    const answerRaw = await callOpenAIChatCompletions({
      apiKey,
      baseUrl,
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });

    const answer = answerRaw || "";
    if (!answer) {
      return res.status(502).json({
        success: false,
        answer: null,
        message: "AI returned an empty answer",
      });
    }

    return res.status(200).json({
      success: true,
      answer,
    });
  } catch (e) {
    logger.error("AI generate-answer failed", e);
    return res.status(502).json({
      success: false,
      answer: null,
      message: e?.message || "AI failed",
    });
  }
}

module.exports = { generateAnswer };

