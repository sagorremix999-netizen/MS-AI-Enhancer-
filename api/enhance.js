// cleanexport const config = {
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
    return res.status(405).json({ error: "Only POST requests are allowed" });
  }

  try {
    const { imageBase64, image, mode } = req.body || {};
    const rawImage = imageBase64 || image;

    if (!rawImage) {
      return res.status(400).json({ error: "No image provided." });
    }

    const hfToken = process.env.HF_TOKEN;
    if (!hfToken) {
      return res.status(500).json({
        error: "Server configuration error: HF_TOKEN environment variable is missing.",
      });
    }

    const SPACE_BASE = "https://sczhou-codeformer.hf.space";
    const hfHeaders = {
      "X-HF-Authorization": `Bearer ${hfToken}`,
    };

    // 1. Convert base64 image to Blob and upload via /gradio_api/upload
    const match = rawImage.match(/^data:([^;]+);base64,(.+)$/);
    const mimeType = match ? match[1] : "image/png";
    const base64Data = match ? match[2] : rawImage;
    const ext = (mimeType.split("/")[1] || "png").replace("jpeg", "jpg");
    const fileName = `input.${ext}`;

    const buffer = Buffer.from(base64Data, "base64");
    const blob = new Blob([buffer], { type: mimeType });
    const formData = new FormData();
    formData.append("files", blob, fileName);

    const uploadRes = await fetch(`${SPACE_BASE}/gradio_api/upload`, {
      method: "POST",
      headers: hfHeaders,
      body: formData,
    });

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      return res.status(uploadRes.status).json({
        error: `Hugging Face upload failed (${uploadRes.status}): ${errText}`,
      });
    }

    const uploadedFiles = await uploadRes.json();
    const uploadedPath = Array.isArray(uploadedFiles) ? uploadedFiles[0] : null;

    if (!uploadedPath) {
      return res.status(500).json({ error: "Upload succeeded but no file path returned." });
    }

    // 2. Call /gradio_api/call/inference
    const isUltra = mode === "ultra" || mode === "hd";
    const payload = {
      data: [
        { path: uploadedPath, meta: { _type: "gradio.FileData" } },
        true,                   // face_align
        true,                   // background_enhance
        true,                   // face_enhance
        2,                      // upscale_factor
        isUltra ? 0.35 : 0.45,  // codeformer_fidelity
      ],
    };

    const callRes = await fetch(`${SPACE_BASE}/gradio_api/call/inference`, {
      method: "POST",
      headers: {
        ...hfHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!callRes.ok) {
      const errText = await callRes.text();
      return res.status(callRes.status).json({
        error: `Hugging Face inference call failed (${callRes.status}): ${errText}`,
      });
    }

    const callData = await callRes.json();
    const eventId = callData?.event_id;

    if (!eventId) {
      return res.status(500).json({ error: "No event_id returned from Gradio inference call." });
    }

    // 3. Poll SSE stream at /gradio_api/call/inference/{eventId}
    const streamRes = await fetch(
      `${SPACE_BASE}/gradio_api/call/inference/${eventId}`,
      {
        method: "GET",
        headers: hfHeaders,
      }
    );

    if (!streamRes.ok) {
      const errText = await streamRes.text();
      return res.status(streamRes.status).json({
        error: `Hugging Face stream failed (${streamRes.status}): ${errText}`,
      });
    }

    const streamText = await streamRes.text();
    const lines = streamText.split("\n");

    let outputFileUrl = null;
    let errorMessage = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (line.startsWith("event: error")) {
        const nextLine = (lines[i + 1] || "").trim();
        if (nextLine.startsWith("data:")) {
          errorMessage = nextLine.slice(5).trim();
        } else {
          errorMessage = "Gradio returned an error event.";
        }
      }

      if (line.startsWith("event: complete")) {
        const nextLine = (lines[i + 1] || "").trim();
        if (nextLine.startsWith("data:")) {
          try {
            const parsed = JSON.parse(nextLine.slice(5).trim());
            const firstItem = Array.isArray(parsed) ? parsed[0] : null;
            if (firstItem?.url) {
              outputFileUrl = firstItem.url;
            } else if (firstItem?.path) {
              outputFileUrl = `${SPACE_BASE}/gradio_api/file=${firstItem.path}`;
            }
          } catch (e) {
            errorMessage = `Failed to parse complete event data: ${e.message}`;
          }
        }
      }
    }

    if (errorMessage) {
      return res.status(500).json({ error: `AI processing error: ${errorMessage}` });
    }

    if (!outputFileUrl) {
      return res.status(500).json({
        error: "AI processing finished without returning an output image.",
        rawStream: streamText.slice(0, 500),
      });
    }

    // 4. Download the enhanced image (with HF auth header!) and return as base64 data URL
    const imgRes = await fetch(outputFileUrl, {
      method: "GET",
      headers: hfHeaders,
    });

    if (!imgRes.ok) {
      const errText = await imgRes.text();
      return res.status(imgRes.status).json({
        error: `Failed to download enhanced image (${imgRes.status}): ${errText}`,
      });
    }

    const arrayBuffer = await imgRes.arrayBuffer();
    const outBuffer = Buffer.from(arrayBuffer);
    const contentType = imgRes.headers.get("content-type") || "image/png";
    const outBase64 = `data:${contentType};base64,${outBuffer.toString("base64")}`;

    return res.status(200).json({
      enhancedImage: outBase64,
      enhancedBase64: outBase64,
      image: outBase64,
    });
  } catch (error) {
    console.error("Enhance API error:", error);
    return res.status(500).json({
      error: error?.message || "Internal server error",
    });
  }
}
