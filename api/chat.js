
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  // 1. Hanya menerima POST
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  // 2. Periksa API Key
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    console.error("[SANZ AI] GROQ_API_KEY belum diatur");

    return res.status(500).json({
      error: "Konfigurasi API belum lengkap"
    });
  }

  try {
    const body = req.body || {};

    // 3. Terima prompt lama atau messages
    let messages = [];

    if (Array.isArray(body.messages)) {
      messages = body.messages
        .filter(m =>
          m &&
          ["system", "user", "assistant"].includes(m.role) &&
          typeof m.content === "string" &&
          m.content.trim()
        )
        .map(m => ({
          role: m.role,
          content: m.content
        }));

      // Pertahankan instruksi system dan
      // ambil maksimal 60 pesan percakapan terbaru.
      const systemMessages = messages.filter(
        m => m.role === "system"
      );

      const conversationMessages = messages.filter(
        m => m.role !== "system"
      );

      messages = [
        ...systemMessages,
        ...conversationMessages.slice(-60)
      ];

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

    if (messages.length === 0) {
      return res.status(400).json({
        error: "Pesan kosong atau format pesan tidak valid"
      });
    }

    // 4. Batasi ukuran request
    const totalLength = messages.reduce(
      (sum, m) => sum + m.content.length,
      0
    );

    if (totalLength > 100000) {
      return res.status(413).json({
        error: "Percakapan terlalu panjang. Kirim secara bertahap."
      });
    }

    // 5. Hubungi Groq
    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      60000
    );

    let response;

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
            model: "openai/gpt-oss-20b",
            messages,
            max_completion_tokens: 2048
          }),
          signal: controller.signal
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    // 6. Baca respons Groq dengan aman
    const responseText = await response.text();

    let data;

    try {
      data = JSON.parse(responseText);
    } catch {
      data = null;
    }

    // 7. Catat error Groq di Vercel
    if (!response.ok) {
      console.error("[SANZ AI GROQ ERROR]", {
        status: response.status,
        error: data?.error?.message || responseText.slice(0, 2000)
      });

      return res.status(502).json({
        error: "Layanan AI sedang mengalami gangguan",
        upstreamStatus: response.status,
        detail: data?.error?.message || "Groq request failed"
      });
    }

    // 8. Periksa jawaban
    const reply = data?.choices?.[0]?.message?.content;

    if (typeof reply !== "string" || !reply.trim()) {
      console.error("[SANZ AI] Respons Groq kosong", {
        responseId: data?.id
      });

      return res.status(502).json({
        error: "AI mengembalikan jawaban kosong"
      });
    }

    // 9. Kirim jawaban ke aplikasi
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
}
