import { mediaResponseCache } from "@/lib/media/response-cache";
import { NextResponse } from "next/server";

import { mediaCacheKey, withMediaBudget } from "@/lib/media/miss-budget";
import { DISPLAY_IMAGE_WIDTH } from "@/lib/media/display-image";
import { assertSafePreviewUrl, fetchPublicHttps } from "@/lib/notes/link-preview";
import { isCrossSiteRequest } from "@/lib/security/request";

const MAX_BYTES = 1_500_000;

type ImageFetchInit = RequestInit & {
  cf?: {
    image?: { width: number; quality: number; fit: string; format: string };
    cacheTtl?: number;
  };
};

function redirectTo(target: URL): NextResponse {
  const response = NextResponse.redirect(target, 302);
  response.headers.set("cache-control", "public, max-age=300");
  return response;
}

/**
 * 96px display images for avatars and compact thumbnails. A failed transform
 * redirects to the original so the picture still loads.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const width = Number(url.searchParams.get("w"));
  if (width !== DISPLAY_IMAGE_WIDTH) {
    return new NextResponse("Bad width", { status: 400 });
  }
  if (isCrossSiteRequest(request)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  let target: URL;
  try {
    target = assertSafePreviewUrl(url.searchParams.get("src") ?? "");
  } catch {
    return new NextResponse("Bad url", { status: 400 });
  }
  if (target.pathname === "/img") {
    return new NextResponse("Bad url", { status: 400 });
  }

  const cacheKey = mediaCacheKey(url, target, width);
  const cache = mediaResponseCache();
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) return cached;

  return withMediaBudget(request, cacheKey, async (signal) => {
    let upstream: Response;
    try {
      const init: ImageFetchInit = {
        signal,
        headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
        cf: {
          image: { width, quality: 75, fit: "scale-down", format: "auto" },
          cacheTtl: 60 * 60 * 24,
        },
      };
      upstream = await fetchPublicHttps(target, init);
    } catch (error) {
      if (error instanceof Error && error.message === "private_host") {
        return new NextResponse("Bad url", { status: 400 });
      }
      return redirectTo(target);
    }

    const type = upstream.headers.get("content-type") ?? "";
    const length = Number(upstream.headers.get("content-length") ?? "0");
    if (!upstream.ok || !type.startsWith("image/") || length > MAX_BYTES || !upstream.body) {
      await upstream.body?.cancel();
      return redirectTo(target);
    }

    const reader = upstream.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          return redirectTo(target);
        }
        chunks.push(value);
      }
    } catch {
      return redirectTo(target);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }

    let output: BodyInit = body;
    let outputType = type;
    if (process.env.NOSTRMASH_STANDALONE === "1") {
      try {
        // Feed raster decoders only. Never render remote SVG or PDF.
        const supported =
          (body[0] === 0xff && body[1] === 0xd8) ||
          (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) ||
          (String.fromCharCode(...body.slice(0, 4)) === "RIFF" &&
            String.fromCharCode(...body.slice(8, 12)) === "WEBP") ||
          String.fromCharCode(...body.slice(0, 3)) === "GIF";
        if (!supported) return redirectTo(target);
        const sharp = (await import("sharp")).default;
        const thumbnail = await sharp(body, { limitInputPixels: 16_000_000, pages: 1 })
          .timeout({ seconds: 2 })
          .rotate()
          .resize({ width, withoutEnlargement: true })
          .webp({ quality: 75 })
          .toBuffer();
        output = Uint8Array.from(thumbnail);
        outputType = "image/webp";
      } catch {
        return redirectTo(target);
      }
    }
    const response = new NextResponse(output, {
      status: 200,
      headers: {
        "content-type": outputType,
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "public, max-age=86400, s-maxage=604800",
        "x-content-type-options": "nosniff",
      },
    });
    await cache?.put(cacheKey, response.clone()).catch(() => undefined);
    return response;
  });
}
