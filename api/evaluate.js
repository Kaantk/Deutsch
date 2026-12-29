// Vercel Serverless Function: POST /api/evaluate
// Evaluates Telc A1/A2 Schreiben Teil 2 letters using Google Gemini API.
// Required Vercel Environment Variable: GEMINI_API_KEY
// Optional Environment Variables:
//   SCHREIBEN_PASS (default: 145328 — protects Schreiben 2 & /api/evaluate)
//   GEMINI_MODEL   (default: gemini-2.5-flash)

const crypto = require("crypto");
const DEFAULT_MODELS = [
  "gemini-3.8-flash",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-flash-latest"
];

async function discoverFlashModels(apiKey) {
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey }
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    const models = Array.isArray(data.models) ? data.models : [];
    return models
      .filter(m =>
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent") &&
        /gemini.*flash/i.test(m.name || "")
      )
      .map(m => String(m.name).replace(/^models\//, ""))
      .reverse();
  } catch (e) {
    return [];
  }
}

function isValidPassword(inputPass) {
  const rawExpected = String(process.env.SCHREIBEN_PASS || "145328").trim();
  const expected = rawExpected.replace(/^["']|["']$/g, "");
  const provided = String(inputPass || "").trim();
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) {
    return JSON.parse(req.body);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function buildPrompt({ level, taskTitle, situation, points, register, userText }) {
  const safeLevel = level === "A1" ? "A1" : "A2";
  const regLabel = register === "sie" ? "Resmi (Sie)" : "Arkadaşça / Samimi (du)";
  const pointsList = (Array.isArray(points) ? points : [])
    .map((p, idx) => `${idx + 1}. ${typeof p === "string" ? p : p.de || ""}`)
    .join("\n");

  return `Sen deneyimli bir Telc Deutsch ${safeLevel} sınav değerlendiricisisin (Prüfer).
Öğrencinin Telc ${safeLevel} Schreiben, Teil 2 (kısa e-posta / mektup) cevabını gerçek Telc ${safeLevel} kriterlerine göre değerlendir ve TÜRKÇE geri bildirim ver.

SINAV GÖREVİ:
- Başlık: ${taskTitle || "Schreiben Teil 2"}
- Durum: ${situation || ""}
- Beklenen Hitap / Ton: ${regLabel}
- İstenen Maddeler (Leitpunkte):
${pointsList}

ÖĞRENCİNİN YAZDIĞI METİN:
"""
${userText}
"""

DEĞERLENDİRME KURALLARI:
1. Sadece geçerli bir JSON objesi döndür (markdown kod bloğu veya ekstra açıklama yazma).
2. Telc ${safeLevel} seviyesine uygun ve yapıcı ol: küçük hatalarda puanı gereksiz yere sıfırlama ama önemli gramer, artikel, fiil çekimi, kelime sırası (özellikle 'weil'/'ob'/'dass' yan cümleleri), büyük/küçük harf, hitap virgülü sonrası küçük harf kuralı ve 'du/Sie' tutarlılığını mutlaka yakala.
3. "pointsCheck" dizisinde yukarıdaki istenen maddelerin HER BİRİ için ayrı kontrol yap:
   - status: "ok" (tam karşılandı), "partial" (kısmen/belirsiz) veya "missing" (eksik/yazılmamış).
4. "corrections" dizisinde öğrencinin metnindeki somut hataları (varsa) listele; hata yoksa boş dizi [] döndür.
5. "improvedVersion" alanında öğrencinin kendi fikirlerine sadık kalarak tam puan alacak doğal, temiz bir ${safeLevel} Almanca versiyon yaz.

DÖNDÜRÜLECEK JSON ŞEMASI:
{
  "score": 8,
  "maxScore": 10,
  "verdict": "Başarılı / Geliştirilmeli / Çok İyi",
  "summary": "2-3 cümlelik net, motive edici Türkçe genel değerlendirme.",
  "pointsCheck": [
    { "point": "Madde metni", "status": "ok", "comment": "Kısa Türkçe açıklama" }
  ],
  "criteria": {
    "register": { "ok": true, "comment": "du / Sie tutarlılığı hakkında kısa yorum" },
    "structure": { "ok": true, "comment": "Hitap, virgül sonrası küçük harf ve kapanış yorumu" },
    "connectors": { "ok": true, "comment": "Bağlaç kullanımı (weil, deshalb, aber, und vb.) yorumu" }
  },
  "corrections": [
    { "wrong": "Hatalı ifade", "right": "Doğru ifade", "reason": "Kısa Türkçe açıklama" }
  ],
  "improvedVersion": "Düzeltilmiş tam puanlık Almanca mektup"
}`;
}

async function callGemini(apiKey, model, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0.3,
        responseMimeType: "application/json"
      }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.error?.message || `Gemini API hatası (${response.status})`;
    const err = new Error(errMsg);
    err.status = response.status;
    throw err;
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!rawText) {
    throw new Error("Yapay zekadan boş yanıt döndü.");
  }

  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  return JSON.parse(cleaned);
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Sadece POST istekleri desteklenir." });
  }

  try {
    const body = await readJsonBody(req);

    if (!isValidPassword(body.password)) {
      return res.status(401).json({ error: "Şifre hatalı. Lütfen doğru erişim şifresini girin." });
    }

    if (body.action === "verify") {
      return res.status(200).json({ ok: true });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({
        error: "Vercel ortam değişkenlerinde GEMINI_API_KEY tanımlı değil. Project Settings → Environment Variables bölümünden ekleyip yeniden deploy edin."
      });
    }

    const userText = String(body.userText || "").trim();

    if (userText.length < 10) {
      return res.status(400).json({ error: "Lütfen değerlendirme için en az birkaç cümle yaz." });
    }
    if (userText.length > 3000) {
      return res.status(400).json({ error: "Metin çok uzun (en fazla 3000 karakter)." });
    }

    const promptText = buildPrompt({
      level: body.level,
      taskTitle: body.taskTitle,
      situation: body.situation,
      points: body.points,
      register: body.register,
      userText
    });

    const preferred = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : [];
    const modelsToTry = [...new Set([...preferred, ...DEFAULT_MODELS])];

    let result = null;
    let lastError = null;
    let usedModel = modelsToTry[0];

    for (const model of modelsToTry) {
      try {
        usedModel = model;
        result = await callGemini(apiKey, model, promptText);
        break;
      } catch (err) {
        lastError = err;
        // Try next fallback model on 404 (not found), 400 (retired), or 429/503 (quota/overload)
        if (![400, 404, 429, 503].includes(err.status)) {
          break;
        }
      }
    }

    if (!result && lastError && [400, 404].includes(lastError.status)) {
      const discovered = await discoverFlashModels(apiKey);
      for (const model of discovered) {
        if (modelsToTry.includes(model)) continue;
        try {
          usedModel = model;
          result = await callGemini(apiKey, model, promptText);
          break;
        } catch (err) {
          lastError = err;
          if (![400, 404, 429, 503].includes(err.status)) break;
        }
      }
    }

    if (!result) {
      throw lastError || new Error("Değerlendirme tamamlanamadı.");
    }

    return res.status(200).json({
      ok: true,
      model: usedModel,
      evaluation: result
    });
  } catch (err) {
    const status = err.status === 429 ? 429 : 500;
    const message =
      err.status === 429
        ? "Gemini API kota sınırına ulaşıldı. Biraz bekleyip tekrar deneyin."
        : err.message || "Değerlendirme sırasında bir hata oluştu.";
    return res.status(status).json({ error: message });
  }
};
