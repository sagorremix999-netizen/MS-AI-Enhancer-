export const config = {
  api: {
    bodyParser: {
      sizeLimit: "10mb",
    },
  },
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Only POST method is allowed" });
  }

  try {
    const { imageBase64, mode } = req.body || {};

    if (!imageBase64) {
      return res.status(400).json({ error: "No image provided" });
    }

    const HF_TOKEN = process.env.HF_TOKEN;
    if (!HF_TOKEN) {
      return res.status(500).json({
        error: "HF_TOKEN is missing in Vercel Environment Variables",
      });
    }

    const HF_SPACE_URL =
      process.env.HF_SPACE_URL || "https://sczhou-codeformer.hf.space/api/predict";

    const hfResponse = await fetch(HF_SPACE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${HF_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: [
          imageBase64,
          mode === "face",
          true,
          true,
          mode === "4x" ? 4 : 2,
          0.7,
        ],
      }),
    });

    if (!hfResponse.ok) {
      const errText = await hfResponse.text();
      return res.status(hfResponse.status).json({
        error: "Cloud AI server is busy right now. Please try again in a few seconds.",
        details: errText.slice(0, 300),
      });
    }

    const result = await hfResponse.json();
    const firstItem = result?.data?.[0];
    let enhancedImage = null;

    if (typeof firstItem === "string") {
      enhancedImage = firstItem;
    } else if (firstItem && typeof firstItem === "object") {
      enhancedImage = firstItem.url || firstItem.path || null;
      if (enhancedImage && !enhancedImage.startsWith("http") && !enhancedImage.startsWith("data:")) {
        const origin = new URL(HF_SPACE_URL).origin;
        enhancedImage = `${origin}/file=${enhancedImage}`;
      }
    }

    if (!enhancedImage) {
      return res.status(502).json({
        error: "AI server responded without an enhanced image.",
      });
    }

    return res.status(200).json({ enhancedImage });
  } catch (err) {
    return res.status(500).json({
      error: err.message || "Internal Server Error",
    });
  }
}
