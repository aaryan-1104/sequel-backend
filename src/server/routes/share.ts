import { Router, Request, Response } from "express";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db, isDatabaseConfigured } from "../db/index.js";
import { canonicalMedia, customLists, mediaExternalIds } from "../db/schema.js";

const router = Router();

export interface ParsedShareTarget {
  kind: "movie" | "tv" | "book" | "list" | "collection" | "generic";
  id: string;
  canonicalSlug: string;
}

export interface SharePreviewMeta {
  title: string;
  description: string;
  imageUrl: string;
  imageWidth?: number;
  imageHeight?: number;
  ogType: string;
  canonicalUrl: string;
}

const DEFAULT_PUBLIC_ORIGIN = "https://chr0nicle.vercel.app";
const CACHE_TTL_MS = 10 * 60 * 1000;
const previewCache = new Map<string, { data: SharePreviewMeta; expiresAt: number }>();

/**
 * Escapes special HTML characters so metadata fields cannot inject markup.
 */
export function escapeHtml(value: string): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripMediaPrefixes(rawId: string): string {
  return String(rawId || "").replace(
    /^(tvtime-show-|tvtime-movie-|tmdb-tv-|tmdb-movie-|tmdb-|lib-|temp-|custom-|imported-|movie-|tv-|book-)/i,
    ""
  );
}

/**
 * Parses /m/*, /s/*, /share/* paths or bare slugs into a normalized media/list target.
 */
export function parseShareSlug(rawInput: string): ParsedShareTarget {
  const cleaned = String(rawInput || "")
    .trim()
    .split("?")[0]
    .replace(/^\/+|\/+$/g, "")
    .replace(/^(?:m|s|share)\//i, "");

  if (!cleaned) {
    return { kind: "generic", id: "", canonicalSlug: "" };
  }

  const lower = cleaned.toLowerCase();

  if (lower.startsWith("list-") || lower.startsWith("list/")) {
    const id = cleaned.replace(/^list[-/]/i, "");
    return { kind: "list", id, canonicalSlug: `list-${id}` };
  }

  if (lower.startsWith("coll-") || lower.startsWith("coll/")) {
    const id = cleaned.replace(/^coll[-/]/i, "");
    return { kind: "collection", id, canonicalSlug: `coll-${id}` };
  }

  const slashParts = cleaned.split("/");
  if (slashParts.length >= 2 && ["movie", "tv", "book"].includes(slashParts[0].toLowerCase())) {
    const kind = slashParts[0].toLowerCase() as "movie" | "tv" | "book";
    const id = stripMediaPrefixes(slashParts.slice(1).join("/"));
    return { kind, id, canonicalSlug: `${kind}-${id}` };
  }

  if (lower.startsWith("movie-")) {
    const id = stripMediaPrefixes(cleaned.replace(/^movie-/i, ""));
    return { kind: "movie", id, canonicalSlug: `movie-${id}` };
  }

  if (lower.startsWith("tv-")) {
    const id = stripMediaPrefixes(cleaned.replace(/^tv-/i, ""));
    return { kind: "tv", id, canonicalSlug: `tv-${id}` };
  }

  if (lower.startsWith("book-")) {
    const id = stripMediaPrefixes(cleaned.replace(/^book-/i, ""));
    return { kind: "book", id, canonicalSlug: `book-${id}` };
  }

  if (/^\d+$/.test(cleaned)) {
    return { kind: "movie", id: cleaned, canonicalSlug: `movie-${cleaned}` };
  }

  return { kind: "generic", id: cleaned, canonicalSlug: cleaned };
}

function resolvePublicOrigin(req: Request): string {
  const candidate = String(req.query.host || req.get("x-forwarded-host") || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0];

  if (
    candidate &&
    candidate !== "sequel-backend.vercel.app" &&
    (candidate === "sequel.app" ||
      candidate === "www.sequel.app" ||
      candidate === "chr0nicle.vercel.app" ||
      candidate.endsWith(".vercel.app") ||
      candidate.startsWith("localhost:") ||
      candidate.startsWith("127.0.0.1:"))
  ) {
    const protocol = candidate.startsWith("localhost:") || candidate.startsWith("127.0.0.1:") ? "http" : "https";
    return `${protocol}://${candidate}`;
  }

  return DEFAULT_PUBLIC_ORIGIN;
}

function truncateText(text: string, maxLen = 180): string {
  const clean = String(text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function toAbsoluteHttpsUrl(url: string | null | undefined, publicOrigin: string): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("http://")) return trimmed.replace(/^http:\/\//i, "https://");
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("/")) return `${publicOrigin}${trimmed}`;
  return null;
}

async function fetchTmdbPreview(kind: "movie" | "tv", id: string, publicOrigin: string): Promise<Partial<SharePreviewMeta> | null> {
  const rawKey = process.env.TMDB_API_KEY || "";
  const tmdbKey = rawKey.replace(/^Bearer\s+/i, "").trim();
  if (!tmdbKey || !id) return null;

  const isBearer = tmdbKey.length > 40;
  const url = `https://api.tmdb.org/3/${kind}/${encodeURIComponent(id)}?language=en-US${!isBearer ? `&api_key=${encodeURIComponent(tmdbKey)}` : ""}`;

  try {
    const res = await fetch(url, {
      headers: {
        accept: "application/json",
        ...(isBearer ? { Authorization: `Bearer ${tmdbKey}` } : {}),
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;

    const data: any = await res.json();
    const rawTitle = data.title || data.name;
    if (!rawTitle) return null;

    const rawDate = data.release_date || data.first_air_date || "";
    const year = /^\d{4}/.test(rawDate) ? rawDate.slice(0, 4) : "";
    const yearStr = year ? ` (${year})` : "";
    const ratingStr =
      typeof data.vote_average === "number" && data.vote_average > 0
        ? `★ ${data.vote_average.toFixed(1)} · `
        : "";
    const synopsis = truncateText(data.overview || "");
    const description =
      `${ratingStr}${synopsis}`.trim() ||
      `Track ${rawTitle}${yearStr} watch progress and reviews on Chronicle.`;

    let imageUrl = `${publicOrigin}/og-image.png`;
    let imageWidth = 1200;
    let imageHeight = 630;

    if (data.backdrop_path) {
      imageUrl = `https://image.tmdb.org/t/p/w1280${data.backdrop_path}`;
      imageWidth = 1280;
      imageHeight = 720;
    } else if (data.poster_path) {
      imageUrl = `https://image.tmdb.org/t/p/w780${data.poster_path}`;
      imageWidth = 780;
      imageHeight = 1170;
    }

    return {
      title: `${rawTitle}${yearStr} — Chronicle`,
      description,
      imageUrl,
      imageWidth,
      imageHeight,
    };
  } catch {
    return null;
  }
}

async function fetchBookPreview(id: string, publicOrigin: string): Promise<Partial<SharePreviewMeta> | null> {
  if (!id) return null;
  const gbooksKey = process.env.GOOGLE_BOOKS_API_KEY ? `&key=${encodeURIComponent(process.env.GOOGLE_BOOKS_API_KEY)}` : "";
  const isIsbn = /^(?:97[89])?\d{9}[\dXx]$/.test(id.replace(/-/g, ""));

  try {
    const endpoint = isIsbn
      ? `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(id.replace(/-/g, ""))}&maxResults=1${gbooksKey}`
      : `https://www.googleapis.com/books/v1/volumes/${encodeURIComponent(id)}?${gbooksKey.replace(/^&/, "")}`;

    const res = await fetch(endpoint, { signal: AbortSignal.timeout(3500) });
    if (res.ok) {
      const json: any = await res.json();
      const vol = isIsbn ? json.items?.[0]?.volumeInfo : json.volumeInfo;
      if (vol?.title) {
        const authors = Array.isArray(vol.authors) && vol.authors.length > 0 ? ` by ${vol.authors[0]}` : "";
        const rawImg =
          vol.imageLinks?.extraLarge ||
          vol.imageLinks?.large ||
          vol.imageLinks?.medium ||
          vol.imageLinks?.thumbnail ||
          "";
        const secureImg = rawImg
          ? rawImg.replace(/^http:/i, "https:").replace("&edge=curl", "").replace("zoom=1", "zoom=3")
          : null;

        return {
          title: `${vol.title}${authors} — Chronicle`,
          description:
            truncateText(vol.description || "") ||
            `Track ${vol.title}${authors} reading progress and reviews on Chronicle.`,
          imageUrl: secureImg || `${publicOrigin}/og-image.png`,
        };
      }
    }
  } catch {
    // Fall through cleanly to canonical DB / fallback
  }

  return null;
}

async function fetchCanonicalDbMedia(kind: "movie" | "tv" | "book", id: string, publicOrigin: string): Promise<Partial<SharePreviewMeta> | null> {
  if (!isDatabaseConfigured() || !db || !id) return null;

  try {
    const candidateIds = [`${kind}-tmdb-${id}`, `${kind}-${id}`, id];
    const [direct] = await db
      .select()
      .from(canonicalMedia)
      .where(inArray(canonicalMedia.id, candidateIds))
      .limit(1);

    let row = direct;
    if (!row) {
      const [ext] = await db
        .select()
        .from(mediaExternalIds)
        .where(eq(mediaExternalIds.externalId, id))
        .limit(1);
      if (ext?.mediaId) {
        const [matched] = await db
          .select()
          .from(canonicalMedia)
          .where(eq(canonicalMedia.id, ext.mediaId))
          .limit(1);
        row = matched;
      }
    }

    if (!row?.title) return null;
    const year = row.releaseDate && /^\d{4}/.test(row.releaseDate) ? ` (${row.releaseDate.slice(0, 4)})` : "";
    const imageUrl =
      toAbsoluteHttpsUrl(row.backdrop, publicOrigin) ||
      toAbsoluteHttpsUrl(row.poster, publicOrigin) ||
      `${publicOrigin}/og-image.png`;

    return {
      title: `${row.title}${year} — Chronicle`,
      description: truncateText(row.synopsis || "") || `Track ${row.title} on Chronicle.`,
      imageUrl,
    };
  } catch {
    return null;
  }
}

async function fetchPublicListPreview(listId: string, publicOrigin: string): Promise<Partial<SharePreviewMeta> | null> {
  if (!isDatabaseConfigured() || !db || !listId) return null;

  try {
    const [list] = await db
      .select()
      .from(customLists)
      .where(
        and(
          eq(customLists.id, listId),
          eq(customLists.isPublic, true),
          or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
        )
      )
      .limit(1);

    if (!list) return null;

    let imageUrl = toAbsoluteHttpsUrl(list.coverImage, publicOrigin);
    if (!imageUrl && Array.isArray(list.itemIds) && list.itemIds.length > 0) {
      const firstId = String(list.itemIds[0]);
      const [media] = await db
        .select({ backdrop: canonicalMedia.backdrop, poster: canonicalMedia.poster })
        .from(canonicalMedia)
        .where(inArray(canonicalMedia.id, [firstId, `movie-tmdb-${stripMediaPrefixes(firstId)}`, `tv-tmdb-${stripMediaPrefixes(firstId)}`]))
        .limit(1);
      imageUrl = toAbsoluteHttpsUrl(media?.backdrop || media?.poster, publicOrigin);
    }

    const itemCount = Array.isArray(list.itemIds) ? list.itemIds.length : 0;
    const countLabel = itemCount > 0 ? `${itemCount} title${itemCount === 1 ? "" : "s"} · ` : "";

    return {
      title: `${list.name} — Chronicle List`,
      description:
        `${countLabel}${truncateText(list.description || "Curated movies, shows, and books on Chronicle.")}`.trim(),
      imageUrl: imageUrl || `${publicOrigin}/og-image.png`,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves full Open Graph & Twitter metadata for any Chronicle share target.
 */
export async function resolveShareMetadata(target: ParsedShareTarget, publicOrigin: string): Promise<SharePreviewMeta> {
  const defaultMeta: SharePreviewMeta = {
    title: "Chronicle — Track What You Love. All in One Place.",
    description: "Log movies, shows, and books effortlessly. Track watchlists, air dates, reading progress, and personal reviews across all devices.",
    imageUrl: `${publicOrigin}/og-image.png`,
    imageWidth: 1200,
    imageHeight: 630,
    ogType: "website",
    canonicalUrl: target.canonicalSlug ? `${publicOrigin}/m/${target.canonicalSlug}` : publicOrigin,
  };

  if (!target.canonicalSlug) {
    return defaultMeta;
  }

  const cacheKey = `${publicOrigin}:${target.canonicalSlug}`;
  const cached = previewCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  let resolved: Partial<SharePreviewMeta> | null = null;

  if (target.kind === "movie" || target.kind === "tv") {
    resolved = await fetchTmdbPreview(target.kind, target.id, publicOrigin);
    if (!resolved) {
      resolved = await fetchCanonicalDbMedia(target.kind, target.id, publicOrigin);
    }
  } else if (target.kind === "book") {
    resolved = await fetchCanonicalDbMedia("book", target.id, publicOrigin);
    if (!resolved) {
      resolved = await fetchBookPreview(target.id, publicOrigin);
    }
  } else if (target.kind === "list") {
    resolved = await fetchPublicListPreview(target.id, publicOrigin);
  }

  const finalMeta: SharePreviewMeta = {
    ...defaultMeta,
    ...(resolved || {}),
  };

  previewCache.set(cacheKey, { data: finalMeta, expiresAt: Date.now() + CACHE_TTL_MS });
  return finalMeta;
}

/**
 * Builds valid HTML containing Open Graph and Twitter Card tags plus crawler-safe redirect.
 */
export function buildSharePreviewHtml(meta: SharePreviewMeta): string {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const image = escapeHtml(meta.imageUrl);
  const url = escapeHtml(meta.canonicalUrl);
  const ogType = escapeHtml(meta.ogType);

  const dimensionTags =
    meta.imageWidth && meta.imageHeight
      ? `\n    <meta property="og:image:width" content="${meta.imageWidth}" />\n    <meta property="og:image:height" content="${meta.imageHeight}" />`
      : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>${title}</title>
    <meta name="description" content="${description}" />
    <link rel="canonical" href="${url}" />

    <meta property="og:type" content="${ogType}" />
    <meta property="og:site_name" content="Chronicle" />
    <meta property="og:url" content="${url}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:secure_url" content="${image}" />
    <meta property="og:image:alt" content="${title}" />${dimensionTags}

    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />
    <meta name="twitter:image:alt" content="${title}" />

    <meta http-equiv="refresh" content="0;url=${url}" />
  </head>
  <body>
    <p>Opening <a href="${url}">${title}</a>...</p>
  </body>
</html>`;
}

router.get("/share-preview", async (req: Request, res: Response) => {
  const rawSlug = String(req.query.slug || req.query.path || "");
  const publicOrigin = resolvePublicOrigin(req);
  const target = parseShareSlug(rawSlug);
  const meta = await resolveShareMetadata(target, publicOrigin);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  return res.status(200).send(buildSharePreviewHtml(meta));
});

export default router;
