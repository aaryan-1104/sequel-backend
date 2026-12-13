import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";
import shareRouter, { buildSharePreviewHtml, escapeHtml, parseShareSlug } from "../routes/share.js";

describe("Share Link Preview Utilities & Endpoint", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("parses movie, tv, book, list, collection, and legacy shortlinks", () => {
    expect(parseShareSlug("/m/movie-550")).toEqual({
      kind: "movie",
      id: "550",
      canonicalSlug: "movie-550",
    });
    expect(parseShareSlug("tv/1399")).toEqual({
      kind: "tv",
      id: "1399",
      canonicalSlug: "tv-1399",
    });
    expect(parseShareSlug("/share/book-9780141439600")).toEqual({
      kind: "book",
      id: "9780141439600",
      canonicalSlug: "book-9780141439600",
    });
    expect(parseShareSlug("/m/list-abc-123")).toEqual({
      kind: "list",
      id: "abc-123",
      canonicalSlug: "list-abc-123",
    });
    expect(parseShareSlug("550")).toEqual({
      kind: "movie",
      id: "550",
      canonicalSlug: "movie-550",
    });
  });

  it("escapes HTML safely in OG tags", () => {
    expect(escapeHtml(`<script>alert("xss")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );

    const html = buildSharePreviewHtml({
      title: `Se7en <"test">`,
      description: `A classic & dark thriller`,
      imageUrl: "https://image.tmdb.org/t/p/w1280/backdrop.jpg",
      imageWidth: 1280,
      imageHeight: 720,
      ogType: "website",
      canonicalUrl: "https://chr0nicle.vercel.app/m/movie-807",
    });

    expect(html).toContain(`<meta property="og:title" content="Se7en &lt;&quot;test&quot;&gt;" />`);
    expect(html).toContain(`<meta property="og:image" content="https://image.tmdb.org/t/p/w1280/backdrop.jpg" />`);
    expect(html).toContain(`<meta name="twitter:card" content="summary_large_image" />`);
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=https://chr0nicle.vercel.app/m/movie-807" />`);
  });

  it("serves dynamic TMDB image & metadata for GET /api/share-preview", async () => {
    process.env.TMDB_API_KEY = "test-tmdb-v3-key";
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          title: "Fight Club",
          release_date: "1999-10-15",
          overview: "An insomniac office worker and a devil-may-care soapmaker form an underground fight club.",
          vote_average: 8.4,
          backdrop_path: "/hZkgoQYus5vegHoetLkCJzb17zJ.jpg",
          poster_path: "/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const testApp = express();
    testApp.use("/api", shareRouter);

    const res = await request(testApp)
      .get("/api/share-preview?slug=movie-550")
      .set("x-forwarded-host", "chr0nicle.vercel.app");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["cache-control"]).toContain("s-maxage=3600");
    expect(res.text).toContain("Fight Club (1999) — Chronicle");
    expect(res.text).toContain("https://image.tmdb.org/t/p/w1280/hZkgoQYus5vegHoetLkCJzb17zJ.jpg");
    expect(res.text).toContain("https://chr0nicle.vercel.app/m/movie-550");
  });
});
