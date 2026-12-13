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
    const uploadedPath = Array.isArray(uploadedFiles) ? uploadedFiles[0] : uploadedFiles;
    if (!uploadedPath) {
      return res.status(500).json({
        error: "Hugging Face upload succeeded but returned no file path.",
      });
    }

    // 2. Join queue at /gradio_api/queue/join with fn_index: 0 and 6 inputs
    const sessionHash = Math.random().toString(36).substring(2, 12);
    const isFaceOnly = mode === "face";
    const upscaleFactor = mode === "4x" ? 4 : 2;
    const fidelity = isFaceOnly ? 0.5 : 0.7;

    const joinRes = await fetch(`${SPACE_BASE}/gradio_api/queue/join`, {
      method: "POST",
      headers: {
        ...hfHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: [
          {
            path: uploadedPath,
            meta: { _type: "gradio.FileData" },
            orig_name: fileName,
          },
          true, // face_align
          !isFaceOnly, // background_enhance
          true, // face_enhance
          upscaleFactor, // upscale_factor
          fidelity, // codeformer_fidelity
        ],
        fn_index: 0,
        session_hash: sessionHash,
      }),
    });

    if (!joinRes.ok) {
      const errText = await joinRes.text();
      return res.status(joinRes.status).json({
        error: `Hugging Face queue join failed (${joinRes.status}): ${errText}`,
      });
    }

    // 3. Stream /gradio_api/queue/data?session_hash=<session_hash>
    const dataRes = await fetch(
      `${SPACE_BASE}/gradio_api/queue/data?session_hash=${encodeURIComponent(sessionHash)}`,
      {
        method: "GET",
        headers: hfHeaders,
      }
    );

    if (!dataRes.ok) {
      const errText = await dataRes.text();
      return res.status(dataRes.status).json({
        error: `Hugging Face queue data failed (${dataRes.status}): ${errText}`,
      });
    }

    const reader = dataRes.body.getReader();
    const decoder = new TextDecoder();
    let bufferText = "";
    let outputData = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      bufferText += decoder.decode(value, { stream: true });
      const lines = bufferText.split("\n");
      bufferText = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr) continue;

        let event;
        try {
          event = JSON.parse(jsonStr);
        } catch {
          continue;
        }

        if (event.msg === "process_completed") {
          if (event.success === false || event.output?.error) {
            throw new Error(
              event.output?.error || "CodeFormer processing failed."
            );
          }
          outputData = event.output?.data?.[0];
          break;
        }
      }

      if (outputData !== null) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        break;
      }
    }

    if (!outputData) {
      return res.status(500).json({
        error: "No output image received from CodeFormer queue stream.",
      });
    }

    // 4. Return base64 data URL compatible with index.html
    let enhancedImage = null;
    if (typeof outputData === "string" && outputData.startsWith("data:")) {
      enhancedImage = outputData;
    } else {
      let outUrl =
        typeof outputData === "string"
          ? outputData
          : outputData.url ||
            (outputData.path
              ? `${SPACE_BASE}/gradio_api/file=${outputData.path}`
              : null);

      if (!outUrl) {
        return res.status(500).json({
          error: "Invalid output format from CodeFormer.",
          details: outputData,
        });
      }

      if (outUrl.startsWith("/")) {
        outUrl = `${SPACE_BASE}${outUrl}`;
      }

      const imgRes = await fetch(outUrl, {
        method: "GET",
        headers: hfHeaders,
      });

      if (!imgRes.ok) {
        const errText = await imgRes.text();
        return res.status(imgRes.status).json({
          error: `Failed to download enhanced image (${imgRes.status}): ${errText}`,
        });
      }

      const contentType = imgRes.headers.get("content-type") || "image/png";
      const arrayBuf = await imgRes.arrayBuffer();
      const outBase64 = Buffer.from(arrayBuf).toString("base64");
      enhancedImage = `data:${contentType};base64,${outBase64}`;
    }

    return res.status(200).json({ enhancedImage });
  } catch (error) {
    console.error("Enhance API error:", error);
    return res.status(500).json({
      error: error?.message || "Enhancement failed",
      details: String(error),
    });
  }
}
