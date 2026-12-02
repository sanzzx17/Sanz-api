
const MODEL = "openai/gpt-oss-20b";

const MAX_CONTEXT_CHARS = 14000;
const MAX_COMPLETION_TOKENS = 1200;
const MAX_RETRIES = 1;

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function getRetryDelay(response, errorData) {
  const header = response.headers.get("retry-after");

  if (header) {
    const seconds = Number(header);

    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000);
    }
  }

  const message = errorData?.error?.message || "";
  const match = message.match(/try again in ([\d.]+)s/i);

  if (match) {
    return Math.max(0, Number(match[1]) * 1000);
  }

  return 2000;
}

function prepareMessages(body) {
  let messages = [];

  if (Array.isArray(body.messages)) {
    messages = body.messages.filter(
      (m) =>
        m &&
        ["system", "user", "assistant"].includes(m.role) &&
        typeof m.content === "string" &&
        m.content.trim()
    );
  } else if (
    typeof body.prompt === "string" &&
    body.prompt.trim()
  ) {
    messages = [
      {
        role: "user",
        content: body.prompt
      }
    ];
  }

  if (!messages.length) {
    throw new Error("Pesan kosong atau format tidak valid");
  }

  const systemMessages = messages
    .filter((m) => m.role === "system")
    .map((m) => ({
      role: "system",
      content: m.content.slice(0, 5000)
    }));

  let conversation = messages
    .filter((m) => m.role !== "system")
    .slice(-20)
    .map((m) => ({
      role: m.role,
      content: m.content
    }));

  let total = conversation.reduce(
    (sum, m) => sum + m.content.length,
    0
  );

  // Buang pesan paling lama jika konteks terlalu besar.
  while (
    total > MAX_CONTEXT_CHARS &&
    conversation.length > 1
  ) {
    const removed = conversation.shift();
    total -= removed.content.length;
  }

  if (
    conversation.length === 1 &&
    conversation[0].content.length > MAX_CONTEXT_CHARS
  ) {
    conversation[0].content =
      conversation[0].content.slice(-MAX_CONTEXT_CHARS);
  }

  return [...systemMessages, ...conversation];
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    console.error("[SANZ AI] GROQ_API_KEY tidak ditemukan");

    return res.status(500).json({
      error: "Konfigurasi API belum lengkap"
    });
  }

  try {
    const messages = prepareMessages(req.body || {});

    let response;
    let data;

    // Request ke Groq, maksimal dua percobaan.
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(),
        60000
      );

      try {
        response = await fetch(
          "https://api.groq.com/openai/v1/chat/completions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: MODEL,
              messages,
              max_completion_tokens: MAX_COMPLETION_TOKENS
            }),
            signal: controller.signal
          }
        );
      } finally {
        clearTimeout(timeout);
      }

      const responseText = await response.text();

      try {
        data = JSON.parse(responseText);
      } catch {
        data = null;
      }

      // Jika terkena rate limit, coba ulang sekali.
      if (
        response.status === 429 &&
        attempt < MAX_RETRIES
      ) {
        const delay = getRetryDelay(response, data);

        console.warn("[SANZ AI] Rate limit, mencoba ulang", {
          delayMs: delay
        });

        if (delay <= 4000) {
          await sleep(delay + 300);
          continue;
        }
      }

      break;
    }

    // Rate limit masih terjadi.
    if (response.status === 429) {
      const delay = getRetryDelay(response, data);

      console.warn("[SANZ AI] Groq rate limit", {
        retryAfterMs: delay,
        message: data?.error?.message
      });

      return res.status(429).json({
        error: "Batas penggunaan Groq tercapai. Coba lagi sebentar.",
        retryAfterMs: delay
      });
    }

    // Error dari Groq.
    if (!response.ok) {
      console.error("[SANZ AI GROQ ERROR]", {
        status: response.status,
        message: data?.error?.message || "Unknown Groq error"
      });

      return res.status(502).json({
        error: "Layanan AI sedang mengalami gangguan",
        upstreamStatus: response.status
      });
    }

    // Periksa jawaban AI.
    const reply = data?.choices?.[0]?.message?.content;

    if (typeof reply !== "string" || !reply.trim()) {
      console.error("[SANZ AI] Jawaban kosong dari Groq");

      return res.status(502).json({
        error: "AI mengembalikan jawaban kosong"
      });
    }

    return res.status(200).json({
      reply,
      model: data.model,
      usage: data.usage || null
    });

  } catch (error) {
    console.error("[SANZ AI BACKEND ERROR]", {
      name: error.name,
      message: error.message
    });

    return res.status(500).json({
      error: error.name === "AbortError"
        ? "Permintaan AI melewati batas waktu"
        : "Terjadi kesalahan pada server SANZ AI"
    });
  }
};
