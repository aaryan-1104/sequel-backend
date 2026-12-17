import { adminDb } from "../config/firebase.js";
import { verifyJwtToken } from "../utils/jwt.js";
import { db, pool, isDatabaseConfigured } from "../db/index.js";
import { 
  users, 
  mediaItems, 
  diaryEntries, 
  customLists, 
  userSettings, 
  sessions,
  userPushSubscriptions,
  canonicalMedia,
  mediaExternalIds,
  userLibrary,
  customListItems
} from "../db/schema.js";
import { eq, or, sql, and, ne, isNull, asc, gt, inArray } from "drizzle-orm";

export interface DbUser {
  id: string;
  username: string;
  email?: string;
  salt: string;
  hash: string;
  avatar: string;
  bio: string;
  genres: string;
  createdAt: string;
  tmdbSessionId?: string;
  tmdbAccountId?: string;
  tmdbAccessToken?: string;
}

const inMemoryUsers = new Map<string, DbUser>();
const inMemorySessions = new Map<string, string>();
const inMemoryUserData = new Map<string, { 
  library: any[], 
  diary: any[], 
  customLists: any[], 
  customCollections?: any[], 
  dismissedRecommendations?: any[], 
  settings?: any 
}>();

const userDataCache = new Map<string, { data: any, timestamp: number }>();
const CACHE_TTL_MS = 5 * 60 * 1000;

const TMDB_GENRES: Record<number, string> = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
  99: "Documentary", 18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History",
  27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
  10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure",
  10762: "Kids", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy", 10766: "Soap",
  10767: "Talk", 10768: "War & Politics"
};

const MEDIA_ID_PREFIX_RE = /^(?:tvtime-show-|tvtime-movie-|tmdb-tv-|tmdb-movie-|tmdb-|tvdb-|imdb-|lib-|temp-|custom-|imported-|movie-|tv-)+/i;

export function resolveCanonicalMediaId(item: any): string {
  const rawId = String(item.id || "").trim();
  const inferredType =
    item.type ||
    (rawId.startsWith("tvtime-show-") || rawId.startsWith("tmdb-tv-") || rawId.startsWith("tv-")
      ? "tv"
      : "movie");
  if (item.tmdbId || item.tmdb_id) {
    const tmdbId = String(item.tmdbId || item.tmdb_id).replace(/^(?:tmdb-)+/i, '');
    return `${inferredType}-tmdb-${tmdbId}`;
  }
  if (item.imdbId || item.imdb_id) {
    return `${inferredType}-imdb-${item.imdbId || item.imdb_id}`;
  }
  if (item.tvdbId || item.tvdb_id) {
    return `tv-tvdb-${item.tvdbId || item.tvdb_id}`;
  }
  if (item.sourceId || item.source_id) {
    const sId = String(item.sourceId || item.source_id).trim();
    const cleanSource = sId.replace(MEDIA_ID_PREFIX_RE, "");
    return `${inferredType}-${cleanSource || sId}`;
  }
  const clean = rawId.replace(MEDIA_ID_PREFIX_RE, "");
  return `${inferredType}-${clean || rawId}`;
}

interface HydratedExternalIds {
  tmdbId?: string;
  tvdbId?: string;
  imdbId?: string;
  sourceId?: string;
  all: string[];
}

async function fetchExternalIdsByMediaIds(mediaIds: string[]): Promise<Map<string, HydratedExternalIds>> {
  const map = new Map<string, HydratedExternalIds>();
  if (!db || mediaIds.length === 0) return map;

  const uniqueIds = Array.from(new Set(mediaIds.filter(Boolean)));
  const CHUNK_SIZE = 400;
  try {
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const rows = await db
        .select({
          mediaId: mediaExternalIds.mediaId,
          provider: mediaExternalIds.provider,
          externalId: mediaExternalIds.externalId,
        })
        .from(mediaExternalIds)
        .where(inArray(mediaExternalIds.mediaId, chunk));

      for (const r of rows) {
        let entry = map.get(r.mediaId);
        if (!entry) {
          entry = { all: [] };
          map.set(r.mediaId, entry);
        }
        if (r.externalId && !entry.all.includes(r.externalId)) {
          entry.all.push(r.externalId);
        }
        if (r.provider === "tmdb" && !entry.tmdbId) entry.tmdbId = r.externalId;
        else if (r.provider === "tvdb" && !entry.tvdbId) entry.tvdbId = r.externalId;
        else if (r.provider === "imdb" && !entry.imdbId) entry.imdbId = r.externalId;
        else if (r.provider === "source" && !entry.sourceId) entry.sourceId = r.externalId;
      }
    }
  } catch (err: any) {
    console.warn("[db] fetchExternalIdsByMediaIds warning:", err?.message);
  }
  return map;
}

function formatHydratedLibraryRow(row: any, extMap: Map<string, HydratedExternalIds>) {
  const meta: any = row.rawMetadata || {};
  const userProg: any = row.userProgress || {};
  const ext = extMap.get(row.mediaId);
  const isTv = row.type === 'tv';

  const mediaIdStr = String(row.mediaId || "");
  const tmdbFromMediaId = mediaIdStr.match(/^(?:movie|tv)-tmdb-(?:tmdb-)?(\d+)$/i)?.[1];
  const resolvedTmdbId = ext?.tmdbId || meta.tmdbId || tmdbFromMediaId || undefined;
  const resolvedTvdbId = ext?.tvdbId || meta.tvdbId || undefined;
  const resolvedImdbId = ext?.imdbId || meta.imdbId || undefined;
  const resolvedSourceId = ext?.sourceId || meta.sourceId || row.mediaId;
  const resolvedLegacyId =
    meta.legacyId ||
    (ext?.sourceId ? (isTv ? `tvtime-show-${ext.sourceId}` : ext.sourceId) : undefined);

  const customPoster = userProg.customPoster || meta.customPoster || "";
  const customBackdrop = userProg.customBackdrop || meta.customBackdrop || "";
  const effectivePoster = customPoster || row.poster || (row as any).coverUrl || "";
  const effectiveBackdrop = customBackdrop || row.backdrop || (row as any).backdropUrl || "";

  return {
    id: row.mediaId,
    sourceId: resolvedSourceId,
    legacyId: resolvedLegacyId,
    tmdbId: resolvedTmdbId ? (String(resolvedTmdbId).startsWith("tmdb-") ? resolvedTmdbId : `tmdb-${resolvedTmdbId}`) : undefined,
    tvdbId: resolvedTvdbId,
    imdbId: resolvedImdbId,
    externalIds: ext?.all || [],
    title: row.title || "Untitled",
    type: row.type || "movie",
    status: row.status || "planned",
    rating: typeof row.rating === 'number' ? row.rating : null,
    favorite: Boolean(row.favorite),
    poster: effectivePoster,
    backdrop: effectiveBackdrop,
    coverUrl: effectivePoster,
    backdropUrl: effectiveBackdrop,
    ...(customPoster ? { customPoster } : {}),
    ...(customBackdrop ? { customBackdrop } : {}),
    releaseDate: row.releaseDate || "",
    synopsis: row.synopsis || meta.synopsis || meta.overview || "",
    genres: Array.isArray(row.genres) ? row.genres : [],
    tags: Array.isArray(row.tags) ? row.tags : [],
    creators: Array.isArray(row.creators) ? row.creators : (meta.creators || []),
    platforms: Array.isArray(row.platforms) ? row.platforms : (meta.platforms || []),
    runtime: row.runtime || meta.runtime || "",
    progress: row.progress ?? meta.progress ?? 0,
    userProgress: row.userProgress || null,
    watchedEpisodes: row.watchedEpisodes || (row.tvSpecifics as any)?.watchedEpisodes || {},
    tvSpecifics: (row.tvSpecifics as any) || (isTv ? { watchedEpisodes: row.watchedEpisodes || {} } : null),
    bookSpecifics: row.bookSpecifics || null,
    movieSpecifics: row.movieSpecifics || meta.movieSpecifics || null,
    notes: row.notes || "",
    addedAt: row.addedAt || new Date().toISOString(),
    lastUpdatedAt: row.lastUpdatedAt || new Date().toISOString(),
    rawMetadata: meta,
  };
}

export function selectBestTmdbMatch(results: any[], targetTitle: string, targetYear?: string | number): any {
  if (!results || results.length === 0) return null;
  if (results.length === 1) return results[0];

  const cleanTarget = (targetTitle || '').toLowerCase().trim();
  const canonicalTarget = cleanTarget.replace(/^(the|a|an)\s+/i, '').trim();
  const cleanYearStr = targetYear ? String(targetYear).trim() : '';

  let bestMatch = results[0];
  let bestScore = -1;

  for (const r of results) {
    let score = 0;
    const title = (r.title || r.name || '').toLowerCase().trim();
    const originalTitle = (r.original_title || r.original_name || '').toLowerCase().trim();
    const canonicalTitle = title.replace(/^(the|a|an)\s+/i, '').trim();
    const canonicalOriginalTitle = originalTitle.replace(/^(the|a|an)\s+/i, '').trim();

    // 1. Exact Title Match (highest priority: +100 points)
    if (title === cleanTarget || originalTitle === cleanTarget) {
      score += 100;
    } else if (canonicalTitle === canonicalTarget || canonicalOriginalTitle === canonicalTarget) {
      score += 80;
    } else if (title.startsWith(cleanTarget + ':') || title.startsWith(cleanTarget + ' -')) {
      score += 40;
    } else if (cleanTarget.length >= 4 && (title.includes(cleanTarget) || originalTitle.includes(cleanTarget))) {
      score += 20;
    }

    // 2. Year Matching
    const candidateDate = String(r.release_date || r.first_air_date || '').slice(0, 4);
    if (cleanYearStr && candidateDate) {
      if (candidateDate === cleanYearStr) {
        score += 60;
      } else if (Math.abs(parseInt(candidateDate, 10) - parseInt(cleanYearStr, 10)) === 1) {
        score += 25;
      } else {
        score -= 20;
      }
    }

    // 3. Popularity & Vote count tie-breaker (favors mainstream official productions)
    const voteCount = typeof r.vote_count === 'number' ? r.vote_count : 0;
    if (voteCount > 0) {
      score += Math.min(Math.log10(voteCount + 1) * 6, 25);
    }
    const popularity = typeof r.popularity === 'number' ? r.popularity : 0;
    if (popularity > 0) {
      score += Math.min(Math.log10(popularity + 1) * 3, 15);
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = r;
    }
  }

  return bestMatch;
}

export async function enrichItemFromTmdb(item: any): Promise<any> {
  if (!item || (item.type !== 'tv' && item.type !== 'movie')) return item;
  if (item.tmdbId && item.poster && item.backdrop) return item;

  const rawKey = process.env.TMDB_API_KEY || '';
  const tmdbKey = rawKey.replace(/^Bearer\s+/i, '').trim();
  const isBearer = tmdbKey.length > 40;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Accept': 'application/json',
    ...(isBearer ? { 'Authorization': `Bearer ${tmdbKey}` } : {})
  };

  const tmdbType = item.type === 'movie' ? 'movie' : 'tv';
  let match: any = null;

  // 1. Try IMDb ID resolution (highest precision, e.g. from IMDb CSV exports)
  if (item.imdbId) {
    const cleanImdbId = String(item.imdbId).trim();
    if (/^tt\d+$/i.test(cleanImdbId)) {
      try {
        const findUrl = `https://api.tmdb.org/3/find/${cleanImdbId}?external_source=imdb_id&language=en-US${!isBearer ? `&api_key=${tmdbKey}` : ''}`;
        const res = await fetch(findUrl, { headers, signal: AbortSignal.timeout(6000) });
        if (res.ok) {
          const data = await res.json();
          match = (tmdbType === 'movie' ? data.movie_results?.[0] : data.tv_results?.[0]) || data.movie_results?.[0] || data.tv_results?.[0];
        }
      } catch (e) {}
    }
  }

  // 2. Try TVDB ID resolution (e.g. from TV Time GDPR show exports)
  if (!match && item.tvdbId) {
    const cleanTvdbId = String(item.tvdbId).replace(/\D/g, '');
    if (cleanTvdbId) {
      try {
        const findUrl = `https://api.tmdb.org/3/find/${cleanTvdbId}?external_source=tvdb_id&language=en-US${!isBearer ? `&api_key=${tmdbKey}` : ''}`;
        const res = await fetch(findUrl, { headers, signal: AbortSignal.timeout(6000) });
        if (res.ok) {
          const data = await res.json();
          match = data.tv_results?.[0] || data.movie_results?.[0];
        }
      } catch (e) {}
    }
  }

  // 3. Disambiguated Title + Release Year Search
  if (!match && item.title) {
    try {
      let year = String(item.releaseYear || '').trim();
      if (!year && item.releaseDate && /^\d{4}/.test(String(item.releaseDate))) {
        year = String(item.releaseDate).slice(0, 4);
      }
      let cleanTitle = (item.title || '').trim();
      const titleYearMatch = cleanTitle.match(/\s*\((\d{4})\)$/);
      if (titleYearMatch) {
        if (!year) year = titleYearMatch[1];
        cleanTitle = cleanTitle.replace(/\s*\((\d{4})\)$/, '').trim();
      }

      const yearParam = year ? (tmdbType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`) : '';
      const searchUrl = `https://api.tmdb.org/3/search/${tmdbType}?query=${encodeURIComponent(cleanTitle)}&language=en-US&page=1&include_adult=false${yearParam}${!isBearer ? `&api_key=${tmdbKey}` : ''}`;
      const res = await fetch(searchUrl, { headers, signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const data = await res.json();
        const results = data.results || [];
        if (results.length > 0) {
          match = selectBestTmdbMatch(results, cleanTitle, year);
        }
      }
    } catch (e) {}
  }

  if (match && match.id) {
    const genreNames = Array.isArray(match.genre_ids) 
      ? match.genre_ids.map((gid: number) => TMDB_GENRES[gid]).filter(Boolean)
      : [];

    const existingCover = String(item.poster || item.coverUrl || '').trim();
    const isPlaceholder = !existingCover || existingCover.includes('unsplash.com') || existingCover.startsWith('linear-gradient');
    const posterUrl = !isPlaceholder ? existingCover : (match.poster_path ? `https://image.tmdb.org/t/p/w500${match.poster_path}` : null);

    return {
      ...item,
      tmdbId: `tmdb-${match.id}`,
      poster: posterUrl,
      backdrop: item.backdrop || (match.backdrop_path ? `https://image.tmdb.org/t/p/w1280${match.backdrop_path}` : null),
      releaseDate: item.releaseDate || match.first_air_date || match.release_date || null,
      genres: (item.genres && item.genres.length > 0) ? item.genres : genreNames,
      notes: item.notes || match.overview || null,
    };
  }

  return item;
}

export async function findUserByUsernameOrEmail(identifier: string): Promise<DbUser | null> {
  identifier = identifier.toLowerCase().trim();

  if (isDatabaseConfigured() && db) {
    try {
      const rows = await db.select().from(users).where(
        or(
          sql`lower(${users.email}) = ${identifier}`,
          sql`lower(${users.username}) = ${identifier}`
        )
      ).limit(1);
      if (rows.length > 0) {
        const u = rows[0];
        return {
          id: u.id,
          username: u.username,
          email: u.email || "",
          salt: u.salt || "",
          hash: u.hash || "",
          avatar: u.avatar || "🍿",
          bio: u.bio || "",
          genres: u.genres || "",
          tmdbSessionId: u.tmdbSessionId || "",
          tmdbAccountId: u.tmdbAccountId || "",
          tmdbAccessToken: u.tmdbAccessToken || "",
          createdAt: u.createdAt
        };
      }
    } catch (err: any) {
      console.error("PostgreSQL error (findUserByUsernameOrEmail):", err.message);
    }
  }

  if (adminDb) {
    try {
      let snapshot: any = await adminDb.collection("users").where("usernameLowerCase", "==", identifier).limit(1).get();
      if (!snapshot.empty) return snapshot.docs[0].data() as DbUser;
      snapshot = await adminDb.collection("users").where("emailLowerCase", "==", identifier).limit(1).get();
      if (!snapshot.empty) return snapshot.docs[0].data() as DbUser;
    } catch (err: any) {
      console.error("Firestore error (findUserByUsernameOrEmail):", err.message);
    }
  }

  for (const user of inMemoryUsers.values()) {
    if (user.username.toLowerCase() === identifier || (user.email && user.email.toLowerCase() === identifier)) {
      return user;
    }
  }

  return null;
}

export async function findUserById(id: string): Promise<DbUser | null> {
  if (isDatabaseConfigured() && db) {
    try {
      const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (rows.length > 0) {
        const u = rows[0];
        return {
          id: u.id,
          username: u.username,
          email: u.email || "",
          salt: u.salt || "",
          hash: u.hash || "",
          avatar: u.avatar || "🍿",
          bio: u.bio || "",
          genres: u.genres || "",
          tmdbSessionId: u.tmdbSessionId || "",
          tmdbAccountId: u.tmdbAccountId || "",
          tmdbAccessToken: u.tmdbAccessToken || "",
          createdAt: u.createdAt
        };
      }
    } catch (err: any) {
      console.error("PostgreSQL error (findUserById):", err.message);
    }
  }

  if (adminDb) {
    try {
      const doc: any = await adminDb.collection("users").doc(id).get();
      if (doc.exists) return doc.data() as DbUser;
    } catch (err: any) {
      console.error("Firestore error (findUserById):", err.message);
    }
  }
  return inMemoryUsers.get(id) || null;
}

export async function saveUser(user: DbUser) {
  inMemoryUsers.set(user.id, user);

  if (isDatabaseConfigured() && db) {
    try {
      await db.insert(users).values({
        id: user.id,
        username: user.username,
        email: user.email || null,
        salt: user.salt || "",
        hash: user.hash || "",
        avatar: user.avatar || "🍿",
        bio: user.bio || "",
        genres: user.genres || "",
        tmdbSessionId: user.tmdbSessionId || "",
        tmdbAccountId: user.tmdbAccountId || "",
        tmdbAccessToken: user.tmdbAccessToken || "",
        createdAt: user.createdAt || new Date().toISOString()
      }).onConflictDoUpdate({
        target: users.id,
        set: {
          username: user.username,
          email: user.email || null,
          salt: user.salt || "",
          hash: user.hash || "",
          avatar: user.avatar || "🍿",
          bio: user.bio || "",
          genres: user.genres || "",
          tmdbSessionId: user.tmdbSessionId || "",
          tmdbAccountId: user.tmdbAccountId || "",
          tmdbAccessToken: user.tmdbAccessToken || "",
        }
      });
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUser):", err.message);
    }
  }

  if (adminDb) {
    try {
      const cleanUser: Record<string, any> = {};
      for (const [key, val] of Object.entries(user)) {
        if (val !== undefined) cleanUser[key] = val;
      }
      cleanUser.usernameLowerCase = (user.username || "").toLowerCase();
      cleanUser.emailLowerCase = user.email ? user.email.toLowerCase() : null;
      if (!cleanUser.email) cleanUser.email = "";

      await adminDb.collection("users").doc(user.id).set(cleanUser, { merge: true });
      return;
    } catch (err: any) {
      console.error("Firestore error (saveUser):", err.message);
    }
  }
}

export async function createSession(userId: string, token: string) {
  inMemorySessions.set(token, userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.insert(sessions).values({
        token,
        userId,
        createdAt: new Date().toISOString()
      }).onConflictDoNothing();
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (createSession):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("sessions").doc(token).set({ userId });
    } catch (err: any) {
      console.error("Firestore error (createSession):", err.message);
    }
  }
}

export async function deleteSession(token: string) {
  inMemorySessions.delete(token);

  if (isDatabaseConfigured() && db) {
    try {
      await db.delete(sessions).where(eq(sessions.token, token));
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (deleteSession):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("sessions").doc(token).delete();
    } catch (err: any) {
      console.error("Firestore error (deleteSession):", err.message);
    }
  }
}

export async function getUserIdByToken(token: string): Promise<string | null> {
  const memUserId = inMemorySessions.get(token);
  if (memUserId) return memUserId;

  const jwtVerifiedId = verifyJwtToken(token);
  if (jwtVerifiedId) return jwtVerifiedId;

  if (isDatabaseConfigured() && db) {
    try {
      const rows = await db.select({ userId: sessions.userId }).from(sessions).where(eq(sessions.token, token)).limit(1);
      if (rows.length > 0) {
        const userId = rows[0].userId;
        inMemorySessions.set(token, userId);
        return userId;
      }
    } catch (err: any) {
      console.error("PostgreSQL error (getUserIdByToken):", err.message);
    }
  }

  if (adminDb) {
    try {
      const doc: any = await adminDb.collection("sessions").doc(token).get();
      if (doc.exists) {
        const userId = doc.data()?.userId;
        if (userId) {
          inMemorySessions.set(token, userId);
          return userId;
        }
      }
    } catch (err: any) {
      console.error("Firestore error (getUserIdByToken):", err.message);
    }
  }
  return null;
}

export async function getUserData(userId: string) {
  const cached = userDataCache.get(userId);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  if (isDatabaseConfigured() && db) {
    try {
      // 1. Fetch user_library joined with canonical_media, plus diary, custom lists, and settings in parallel
      const [userLibRes, diaryRes, listsRes, listItemsRes, settingsRes] = await Promise.allSettled([
        db
          .select({
            userId: userLibrary.userId,
            mediaId: userLibrary.mediaId,
            status: userLibrary.status,
            rating: userLibrary.rating,
            favorite: userLibrary.favorite,
            progress: userLibrary.progress,
            notes: userLibrary.notes,
            tags: userLibrary.tags,
            watchedEpisodes: userLibrary.watchedEpisodes,
            userProgress: userLibrary.userProgress,
            tvSpecifics: userLibrary.tvSpecifics,
            bookSpecifics: userLibrary.bookSpecifics,
            movieSpecifics: userLibrary.movieSpecifics,
            addedAt: userLibrary.addedAt,
            lastUpdatedAt: userLibrary.lastUpdatedAt,
            // Canonical fields
            type: canonicalMedia.type,
            title: canonicalMedia.title,
            originalTitle: canonicalMedia.originalTitle,
            releaseDate: canonicalMedia.releaseDate,
            poster: canonicalMedia.poster,
            backdrop: canonicalMedia.backdrop,
            synopsis: canonicalMedia.synopsis,
            genres: canonicalMedia.genres,
            creators: canonicalMedia.creators,
            platforms: canonicalMedia.platforms,
            runtime: canonicalMedia.runtime,
            totalEpisodes: canonicalMedia.totalEpisodes,
            rawMetadata: canonicalMedia.rawMetadata
          })
          .from(userLibrary)
          .innerJoin(canonicalMedia, eq(userLibrary.mediaId, canonicalMedia.id))
          .where(
            and(
              eq(userLibrary.userId, userId),
              ne(userLibrary.status, "deleted")
            )
          ),
        db.select().from(diaryEntries).where(eq(diaryEntries.userId, userId)),
        db.select().from(customLists).where(
          and(
            eq(customLists.userId, userId),
            or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
          )
        ),
        db.select().from(customListItems).where(eq(customListItems.userId, userId)).orderBy(asc(customListItems.position)),
        db.select().from(userSettings).where(eq(userSettings.userId, userId)).limit(1)
      ]);

      let userLibItems = userLibRes.status === 'fulfilled' ? userLibRes.value : [];
      const diary = diaryRes.status === 'fulfilled' ? diaryRes.value : [];
      const lists = listsRes.status === 'fulfilled' ? listsRes.value : [];
      const allListItems = listItemsRes.status === 'fulfilled' ? listItemsRes.value : [];
      const settingsRows = settingsRes.status === 'fulfilled' ? settingsRes.value : [];

      // Seamless fallback: if user_library has no rows yet for this user, query legacy media_items
      if (userLibItems.length === 0) {
        try {
          const fallbackRes = await db.select().from(mediaItems).where(
            and(
              eq(mediaItems.userId, userId),
              ne(mediaItems.status, "deleted")
            )
          );
          if (fallbackRes.length > 0) {
            userLibItems = fallbackRes.map(i => ({
              userId: i.userId,
              mediaId: i.id,
              status: i.status,
              rating: i.rating,
              favorite: Boolean(i.favorite),
              progress: typeof (i as any).progress === 'number' ? (i as any).progress : null,
              notes: i.notes,
              tags: i.tags || [],
              watchedEpisodes: i.watchedEpisodes || {},
              userProgress: i.userProgress,
              tvSpecifics: i.tvSpecifics,
              bookSpecifics: i.bookSpecifics,
              movieSpecifics: (i as any).movieSpecifics,
              addedAt: i.addedAt,
              lastUpdatedAt: i.lastUpdatedAt,
              type: i.type,
              title: i.title,
              originalTitle: null,
              releaseDate: i.releaseDate,
              poster: i.poster,
              backdrop: i.backdrop,
              synopsis: (i.rawMetadata as any)?.synopsis || (i.rawMetadata as any)?.overview || i.notes,
              genres: i.genres || [],
              creators: (i.rawMetadata as any)?.creators || [],
              platforms: (i.rawMetadata as any)?.platforms || [],
              runtime: (i.rawMetadata as any)?.runtime || null,
              totalEpisodes: i.totalEpisodes,
              rawMetadata: i.rawMetadata
            }));
          }
        } catch (e) {}
      }

      if (userLibRes.status === 'rejected') {
        console.error("PostgreSQL error (userLibrary query):", userLibRes.reason?.message);
      }
      if (diaryRes.status === 'rejected') {
        console.error("PostgreSQL error (diaryEntries query):", diaryRes.reason?.message);
      }
      if (listsRes.status === 'rejected') {
        console.error("PostgreSQL error (customLists query):", listsRes.reason?.message);
      }

      // Group normalized list items by listId
      const listItemsGroup = new Map<string, string[]>();
      for (const item of allListItems) {
        if (!listItemsGroup.has(item.listId)) {
          listItemsGroup.set(item.listId, []);
        }
        listItemsGroup.get(item.listId)!.push(item.mediaId);
      }

      const extMap = await fetchExternalIdsByMediaIds(userLibItems.map((r) => String(r.mediaId || "")));

      const settings = settingsRows.length > 0 ? settingsRows[0] : null;

      const result = {
        library: userLibItems.map((row) => formatHydratedLibraryRow(row, extMap)),
        diary: diary.map(d => ({
          id: d.id,
          mediaId: d.itemId || (d as any).mediaId || "",
          mediaTitle: d.title || (d as any).mediaTitle || "Untitled",
          mediaType: d.mediaType || "movie",
          coverUrl: d.poster || (d as any).coverUrl || "",
          rating: d.rating ?? undefined,
          date: d.date || d.createdAt || "",
          note: d.thoughts || (d as any).note || "",
          activityType: d.entryType || (d as any).activityType || "noted",
          isRewatch: Boolean(d.isRewatch),
          createdAt: d.createdAt || d.date || "",
          updatedAt: (d as any).updatedAt || d.createdAt || d.date || ""
        })),
        customLists: lists.map(l => {
          const normalized = listItemsGroup.get(l.id);
          const itemIds = normalized && normalized.length > 0 ? normalized : (l.itemIds || []);
          return {
            ...l,
            itemIds,
            isPublic: Boolean(l.isPublic)
          };
        }),
        customCollections: (settings?.customCollections as any[]) || [],
        dismissedRecommendations: (settings?.dismissedRecommendations as any[]) || [],
        settings: (settings?.settings as any) || {}
      };

      userDataCache.set(userId, { data: result, timestamp: Date.now() });
      return result;
    } catch (err: any) {
      console.error("PostgreSQL error (getUserData):", err.message);
    }
  }

  if (adminDb) {
    try {
      const doc: any = await adminDb.collection("user_data").doc(userId).get();
      if (doc.exists) {
        const data = doc.data() || {};
        const result = {
          library: data.library || [],
          diary: data.diary || [],
          customLists: data.customLists || [],
          customCollections: data.customCollections || [],
          dismissedRecommendations: data.dismissedRecommendations || [],
          settings: data.settings || {}
        };
        userDataCache.set(userId, { data: result, timestamp: Date.now() });
        return result;
      }
    } catch (err: any) {
      console.error("Firestore error (getUserData):", err.message);
    }
  }

  return inMemoryUserData.get(userId) || { library: [], diary: [], customLists: [], customCollections: [], dismissedRecommendations: [], settings: {} };
}

export async function saveUserItem(userId: string, item: any) {
  if (!item || !item.id) return;
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      const incomingId = String(item.id);
      const incomingSourceId = item.sourceId ? String(item.sourceId) : null;
      const incomingTvdbId = item.tvdbId ? String(item.tvdbId) : null;
      const incomingTmdbId = item.tmdbId ? String(item.tmdbId).replace(/^(tmdb-)+/, '') : null;
      const incomingImdbId = item.imdbId ? String(item.imdbId) : null;
      let canonicalId = resolveCanonicalMediaId(item);
      let existingUserProgress: any = null;

      try {
        const inferredType = item.type || "movie";
        const candidateMediaIds = Array.from(
          new Set(
            [
              canonicalId,
              incomingId,
              incomingSourceId,
              item.legacyId ? String(item.legacyId) : null,
              incomingId ? `${inferredType}-${incomingId.replace(MEDIA_ID_PREFIX_RE, "")}` : null,
              incomingSourceId ? `${inferredType}-${incomingSourceId.replace(MEDIA_ID_PREFIX_RE, "")}` : null,
            ].filter(Boolean) as string[]
          )
        );
        const existingUserLib = await db
          .select({ mediaId: userLibrary.mediaId, userProgress: userLibrary.userProgress })
          .from(userLibrary)
          .where(and(eq(userLibrary.userId, userId), inArray(userLibrary.mediaId, candidateMediaIds)))
          .limit(1);
        if (existingUserLib.length > 0) {
          canonicalId = existingUserLib[0].mediaId;
          existingUserProgress = existingUserLib[0].userProgress || null;
        }
      } catch {
        // Non-blocking fallback
      }

      const nextCustomPoster =
        typeof item.customPoster === "string" && item.customPoster.trim()
          ? item.customPoster.trim()
          : typeof item.userProgress?.customPoster === "string" && item.userProgress.customPoster.trim()
            ? item.userProgress.customPoster.trim()
            : existingUserProgress?.customPoster || undefined;

      const nextCustomBackdrop =
        typeof item.customBackdrop === "string" && item.customBackdrop.trim()
          ? item.customBackdrop.trim()
          : typeof item.userProgress?.customBackdrop === "string" && item.userProgress.customBackdrop.trim()
            ? item.userProgress.customBackdrop.trim()
            : existingUserProgress?.customBackdrop || undefined;

      const mergedUserProgressObj = {
        ...(existingUserProgress && typeof existingUserProgress === "object" ? existingUserProgress : {}),
        ...(typeof item.userProgress === "object" && item.userProgress ? item.userProgress : {}),
        ...(nextCustomPoster ? { customPoster: nextCustomPoster } : {}),
        ...(nextCustomBackdrop ? { customBackdrop: nextCustomBackdrop } : {}),
      };
      const finalUserProgress = Object.keys(mergedUserProgressObj).length > 0 ? mergedUserProgressObj : null;

      // Smart de-duplication: check if an existing row already exists for this user by ID, sourceId, tvdbId, or tmdbId
      let targetId = incomingId;
      if (pool) {
        try {
          const existingMatch = await pool.query(
            `SELECT id FROM media_items 
             WHERE user_id = $1 AND (
               id = $2 OR 
               (source_id IS NOT NULL AND source_id = $3) OR 
               (tvdb_id IS NOT NULL AND tvdb_id = $4) OR 
               (tmdb_id IS NOT NULL AND tmdb_id = $5)
             ) LIMIT 1;`,
            [userId, incomingId, incomingSourceId, incomingTvdbId, incomingTmdbId]
          );

          if (existingMatch.rows.length > 0) {
            targetId = existingMatch.rows[0].id;
          }
        } catch (matchErr) {
          // Non-blocking fallback
        }
      }

      const mergedMetadata = {
        ...(typeof item.rawMetadata === "object" && item.rawMetadata ? item.rawMetadata : {}),
        creators: Array.isArray(item.creators) ? item.creators : undefined,
        platforms: Array.isArray(item.platforms) ? item.platforms : undefined,
        runtime: item.runtime || undefined,
        progress: typeof item.progress === "number" ? item.progress : undefined,
        movieSpecifics: item.movieSpecifics || undefined,
      };

      // 1. Upsert Canonical Media Catalog
      await db.insert(canonicalMedia).values({
        id: canonicalId,
        type: item.type || "movie",
        title: item.title || "Untitled",
        originalTitle: item.originalTitle || null,
        releaseDate: item.releaseDate || item.firstAirDate || null,
        poster: item.coverUrl || item.poster || null,
        backdrop: item.backdropUrl || item.backdrop || null,
        synopsis: item.synopsis || item.overview || item.notes || null,
        genres: Array.isArray(item.genres) ? item.genres : [],
        creators: Array.isArray(item.creators) ? item.creators : [],
        platforms: Array.isArray(item.platforms) ? item.platforms : [],
        runtime: item.runtime || null,
        totalEpisodes: typeof item.totalEpisodes === "number" ? item.totalEpisodes : null,
        rawMetadata: mergedMetadata,
        createdAt: item.addedAt || new Date().toISOString(),
        updatedAt: item.lastUpdatedAt || new Date().toISOString()
      }).onConflictDoUpdate({
        target: canonicalMedia.id,
        set: {
          poster: nextCustomPoster
            ? sql`COALESCE(NULLIF(canonical_media.poster, ''), ${item.coverUrl || item.poster || null})`
            : (item.coverUrl || item.poster || sql`canonical_media.poster`),
          backdrop: nextCustomBackdrop
            ? sql`COALESCE(NULLIF(canonical_media.backdrop, ''), ${item.backdropUrl || item.backdrop || null})`
            : (item.backdropUrl || item.backdrop || sql`canonical_media.backdrop`),
          synopsis: item.synopsis || item.overview || sql`canonical_media.synopsis`,
          updatedAt: new Date().toISOString()
        }
      });

      // 2. Upsert Media External IDs
      if (incomingTmdbId) {
        await db.insert(mediaExternalIds).values({ mediaId: canonicalId, provider: "tmdb", externalId: incomingTmdbId }).onConflictDoNothing();
      }
      if (incomingTvdbId) {
        await db.insert(mediaExternalIds).values({ mediaId: canonicalId, provider: "tvdb", externalId: incomingTvdbId }).onConflictDoNothing();
      }
      if (incomingImdbId) {
        await db.insert(mediaExternalIds).values({ mediaId: canonicalId, provider: "imdb", externalId: incomingImdbId }).onConflictDoNothing();
      }
      if (incomingSourceId) {
        await db.insert(mediaExternalIds).values({ mediaId: canonicalId, provider: "source", externalId: incomingSourceId }).onConflictDoNothing();
      }

      // 3. Upsert User Library (with watchedEpisodes as JSONB)
      await db.insert(userLibrary).values({
        userId,
        mediaId: canonicalId,
        status: item.status || "planned",
        rating: typeof item.rating === "number" ? item.rating : null,
        favorite: Boolean(item.favorite),
        progress: typeof item.progress === "number" ? item.progress : null,
        notes: item.notes || null,
        tags: Array.isArray(item.tags) ? item.tags : [],
        watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
        userProgress: finalUserProgress,
        tvSpecifics: item.tvSpecifics || null,
        bookSpecifics: item.bookSpecifics || null,
        movieSpecifics: item.movieSpecifics || null,
        addedAt: item.addedAt || new Date().toISOString(),
        lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
      }).onConflictDoUpdate({
        target: [userLibrary.userId, userLibrary.mediaId],
        set: {
          status: item.status || "planned",
          rating: typeof item.rating === "number" ? item.rating : null,
          favorite: Boolean(item.favorite),
          progress: typeof item.progress === "number" ? item.progress : null,
          notes: item.notes || null,
          tags: Array.isArray(item.tags) ? item.tags : [],
          watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
          userProgress: finalUserProgress,
          tvSpecifics: item.tvSpecifics || null,
          bookSpecifics: item.bookSpecifics || null,
          movieSpecifics: item.movieSpecifics || null,
          lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
        }
      });

      // 4. Keep legacy media_items in sync for complete dual-table safety
      await db.insert(mediaItems).values({
        id: targetId,
        userId,
        sourceId: incomingSourceId,
        tmdbId: incomingTmdbId,
        tvdbId: incomingTvdbId,
        imdbId: item.imdbId ? String(item.imdbId) : null,
        title: item.title || "Untitled",
        type: item.type || "movie",
        status: item.status || "planned",
        rating: typeof item.rating === "number" ? item.rating : null,
        favorite: Boolean(item.favorite),
        poster: nextCustomPoster || item.coverUrl || item.poster || null,
        backdrop: nextCustomBackdrop || item.backdropUrl || item.backdrop || null,
        releaseDate: item.releaseDate || item.firstAirDate || null,
        genres: Array.isArray(item.genres) ? item.genres : [],
        notes: item.notes || null,
        tags: Array.isArray(item.tags) ? item.tags : [],
        userProgress: finalUserProgress,
        totalEpisodes: typeof item.totalEpisodes === "number" ? item.totalEpisodes : null,
        watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
        tvSpecifics: item.tvSpecifics || null,
        bookSpecifics: item.bookSpecifics || null,
        rawMetadata: mergedMetadata,
        addedAt: item.addedAt || new Date().toISOString(),
        lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
      }).onConflictDoUpdate({
        target: [mediaItems.userId, mediaItems.id],
        set: {
          tmdbId: incomingTmdbId,
          tvdbId: incomingTvdbId,
          imdbId: item.imdbId ? String(item.imdbId) : undefined,
          status: item.status || "planned",
          rating: typeof item.rating === "number" ? item.rating : null,
          favorite: Boolean(item.favorite),
          poster: nextCustomPoster || item.coverUrl || item.poster || null,
          backdrop: nextCustomBackdrop || item.backdropUrl || item.backdrop || null,
          notes: item.notes || null,
          genres: Array.isArray(item.genres) ? item.genres : [],
          tags: Array.isArray(item.tags) ? item.tags : [],
          userProgress: item.userProgress || null,
          watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
          tvSpecifics: item.tvSpecifics || null,
          bookSpecifics: item.bookSpecifics || null,
          rawMetadata: mergedMetadata,
          lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
        }
      });
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUserItem):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("users").doc(userId).collection("items").doc(String(item.id)).set(item, { merge: true });
    } catch (err: any) {
      console.error("Firestore error (saveUserItem):", err.message);
    }
  }
}

export async function deleteUserItem(userId: string, itemId: string | number) {
  if (!itemId) return;
  userDataCache.delete(userId);

  const rawId = String(itemId).trim();
  const cleanId = rawId.replace(/^(tvtime-show-|tvtime-movie-|tmdb-tv-|tmdb-movie-|tmdb-|lib-|temp-|custom-|imported-|movie-|tv-)/, '').trim();
  const canonicalId = resolveCanonicalMediaId({ id: rawId });

  if (isDatabaseConfigured() && db) {
    try {
      // 1. Soft-delete in user_library
      await db.update(userLibrary).set({
        status: "deleted",
        lastUpdatedAt: new Date().toISOString()
      }).where(
        and(
          eq(userLibrary.userId, userId),
          or(
            eq(userLibrary.mediaId, canonicalId),
            eq(userLibrary.mediaId, rawId)
          )
        )
      );

      // 2. Soft-delete in legacy media_items
      const matchConditions = [
        eq(mediaItems.id, rawId),
        eq(mediaItems.sourceId, rawId)
      ];

      if (cleanId) {
        matchConditions.push(
          eq(mediaItems.id, cleanId),
          eq(mediaItems.sourceId, cleanId),
          eq(mediaItems.tmdbId, cleanId),
          eq(mediaItems.tvdbId, cleanId)
        );
      }

      await db.update(mediaItems).set({
        status: "deleted",
        lastUpdatedAt: new Date().toISOString()
      }).where(
        and(
          eq(mediaItems.userId, userId),
          or(...matchConditions)
        )
      );
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (deleteUserItem soft-delete):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("users").doc(userId).collection("items").doc(rawId).set({
        status: "deleted",
        lastUpdatedAt: new Date().toISOString()
      }, { merge: true });
      if (cleanId && cleanId !== rawId) {
        await adminDb.collection("users").doc(userId).collection("items").doc(cleanId).set({
          status: "deleted",
          lastUpdatedAt: new Date().toISOString()
        }, { merge: true });
      }
    } catch (err: any) {
      console.error("Firestore error (deleteUserItem):", err.message);
    }
  }
}

export async function saveUserDiaryEntry(userId: string, entry: any) {
  if (!entry || !entry.id) return;
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.insert(diaryEntries).values({
        id: String(entry.id),
        userId,
        itemId: entry.mediaId || entry.itemId ? String(entry.mediaId || entry.itemId) : null,
        mediaType: entry.mediaType || "movie",
        title: entry.mediaTitle || entry.title || "Untitled",
        poster: entry.coverUrl || entry.poster || null,
        rating: typeof entry.rating === "number" ? entry.rating : null,
        date: entry.date || new Date().toISOString(),
        thoughts: entry.note || entry.thoughts || "",
        entryType: entry.activityType || entry.entryType || "progress",
        seasonNumber: typeof entry.seasonNumber === "number" ? entry.seasonNumber : null,
        episodeNumber: typeof entry.episodeNumber === "number" ? entry.episodeNumber : null,
        isRewatch: Boolean(entry.isRewatch),
        createdAt: entry.createdAt || entry.date || new Date().toISOString()
      }).onConflictDoUpdate({
        target: [diaryEntries.userId, diaryEntries.id],
        set: {
          title: entry.mediaTitle || entry.title || "Untitled",
          poster: entry.coverUrl || entry.poster || null,
          thoughts: entry.note || entry.thoughts || "",
          rating: typeof entry.rating === "number" ? entry.rating : null,
          date: entry.date || new Date().toISOString(),
          entryType: entry.activityType || entry.entryType || "progress",
          isRewatch: Boolean(entry.isRewatch),
        }
      });
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUserDiaryEntry):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("users").doc(userId).collection("diary").doc(String(entry.id)).set(entry, { merge: true });
    } catch (err: any) {
      console.error("Firestore error (saveUserDiaryEntry):", err.message);
    }
  }
}

export async function deleteUserDiaryEntry(userId: string, entryId: string | number) {
  if (!entryId) return;
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.delete(diaryEntries).where(
        and(eq(diaryEntries.userId, userId), eq(diaryEntries.id, String(entryId)))
      );
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (deleteUserDiaryEntry):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("users").doc(userId).collection("diary").doc(String(entryId)).delete();
    } catch (err: any) {
      console.error("Firestore error (deleteUserDiaryEntry):", err.message);
    }
  }
}

export async function saveUserCustomLists(userId: string, lists: any[]) {
  userDataCache.delete(userId);
  if (!Array.isArray(lists)) return;

  if (isDatabaseConfigured() && db) {
    try {
      const activeIds = new Set<string>();
      for (const list of lists) {
        if (!list || !list.id) continue;
        const sId = String(list.id);
        activeIds.add(sId);
        const isPublicVal = list.isPublic !== undefined ? Boolean(list.isPublic) : true;
        await db.insert(customLists).values({
          id: sId,
          userId,
          name: list.name || "Untitled List",
          description: list.description || "",
          isTmdbSync: Boolean(list.isTmdbSync),
          tmdbListId: list.tmdbListId ? String(list.tmdbListId) : null,
          coverImage: list.coverImage || null,
          itemIds: Array.isArray(list.itemIds) ? list.itemIds : [],
          isPublic: isPublicVal,
          isDeleted: false,
          deletedAt: null,
          createdAt: list.createdAt || new Date().toISOString(),
          updatedAt: list.updatedAt || new Date().toISOString()
        }).onConflictDoUpdate({
          target: [customLists.userId, customLists.id],
          set: {
            name: list.name || "Untitled List",
            description: list.description || "",
            isTmdbSync: Boolean(list.isTmdbSync),
            tmdbListId: list.tmdbListId ? String(list.tmdbListId) : null,
            coverImage: list.coverImage || null,
            itemIds: Array.isArray(list.itemIds) ? list.itemIds : [],
            isPublic: isPublicVal,
            isDeleted: false,
            deletedAt: null,
            updatedAt: new Date().toISOString()
          }
        });

        // Sync normalized custom_list_items
        if (Array.isArray(list.itemIds)) {
          let pos = 0;
          for (const rawItemId of list.itemIds) {
            const canonicalId = resolveCanonicalMediaId({ id: rawItemId });
            await db.insert(canonicalMedia).values({
              id: canonicalId,
              type: "movie",
              title: "Custom Item",
              createdAt: new Date().toISOString()
            }).onConflictDoNothing();

            await db.insert(customListItems).values({
              userId,
              listId: sId,
              mediaId: canonicalId,
              position: pos++,
              addedAt: new Date().toISOString()
            }).onConflictDoUpdate({
              target: [customListItems.userId, customListItems.listId, customListItems.mediaId],
              set: { position: pos - 1 }
            });
          }
        }
      }

      const existingLists = await db.select({ id: customLists.id }).from(customLists).where(
        and(
          eq(customLists.userId, userId),
          or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
        )
      );
      for (const el of existingLists) {
        if (!activeIds.has(el.id)) {
          await db.update(customLists).set({
            isDeleted: true,
            deletedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }).where(and(eq(customLists.userId, userId), eq(customLists.id, el.id)));
        }
      }
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUserCustomLists):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("user_data").doc(userId).set({ customLists: lists }, { merge: true });
    } catch (err: any) {
      console.error("Firestore error (saveUserCustomLists):", err.message);
    }
  }
}

export async function deleteUserCustomList(userId: string, listId: string) {
  if (!listId) return;
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.update(customLists).set({
        isDeleted: true,
        deletedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }).where(
        and(eq(customLists.userId, userId), eq(customLists.id, listId))
      );
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (deleteUserCustomList soft-delete):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("users").doc(userId).collection("lists").doc(listId).set({
        isDeleted: true,
        deletedAt: new Date().toISOString()
      }, { merge: true });
    } catch (err: any) {
      console.error("Firestore error (deleteUserCustomList):", err.message);
    }
  }
}

export async function softDeleteAllUserData(userId: string) {
  if (!userId) return;
  userDataCache.delete(userId);

  const now = new Date().toISOString();

  if (isDatabaseConfigured() && db) {
    try {
      // 1. Soft-delete all media items internally
      await db.update(mediaItems).set({
        status: "deleted",
        lastUpdatedAt: now
      }).where(
        and(
          eq(mediaItems.userId, userId),
          ne(mediaItems.status, "deleted")
        )
      );

      // 2. Soft-delete all custom lists internally
      await db.update(customLists).set({
        isDeleted: true,
        deletedAt: now,
        updatedAt: now
      }).where(
        and(
          eq(customLists.userId, userId),
          or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
        )
      );

      // 3. Reset user settings custom collections & recommendations
      await db.update(userSettings).set({
        customCollections: [],
        dismissedRecommendations: [],
        updatedAt: now
      }).where(eq(userSettings.userId, userId));
    } catch (err: any) {
      console.error("PostgreSQL error (softDeleteAllUserData):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("user_data").doc(userId).set({
        library: [],
        customLists: [],
        diary: [],
        customCollections: [],
        dismissedRecommendations: [],
        deletedAt: now
      }, { merge: true });

      const itemsSnap = await adminDb.collection("users").doc(userId).collection("items").get();
      if (!itemsSnap.empty) {
        const batch = adminDb.batch();
        itemsSnap.docs.forEach((doc: any) => {
          batch.set(doc.ref, { status: "deleted", lastUpdatedAt: now }, { merge: true });
        });
        await batch.commit();
      }

      const listsSnap = await adminDb.collection("users").doc(userId).collection("lists").get();
      if (!listsSnap.empty) {
        const batch = adminDb.batch();
        listsSnap.docs.forEach((doc: any) => {
          batch.set(doc.ref, { isDeleted: true, deletedAt: now, updatedAt: now }, { merge: true });
        });
        await batch.commit();
      }
    } catch (err: any) {
      console.error("Firestore error (softDeleteAllUserData):", err.message);
    }
  }

  if (inMemoryUserData.has(userId)) {
    inMemoryUserData.set(userId, {
      library: [],
      diary: [],
      customLists: [],
      customCollections: [],
      dismissedRecommendations: [],
      settings: {}
    });
  }
}

export async function purgeUserAccount(userId: string) {
  if (!userId) return;
  await softDeleteAllUserData(userId);
  inMemoryUsers.delete(userId);
  inMemoryUserData.delete(userId);
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.delete(sessions).where(eq(sessions.userId, userId));
      await db.delete(diaryEntries).where(eq(diaryEntries.userId, userId));
      await db.delete(userSettings).where(eq(userSettings.userId, userId));
      await db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.userId, userId));
      await db.delete(userLibrary).where(eq(userLibrary.userId, userId));
      await db.delete(mediaItems).where(eq(mediaItems.userId, userId));
      await db.delete(customLists).where(eq(customLists.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    } catch (err: any) {
      console.error("PostgreSQL error (purgeUserAccount):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("user_data").doc(userId).delete();
      await adminDb.collection("users").doc(userId).delete();
    } catch (err: any) {
      console.error("Firestore error (purgeUserAccount):", err.message);
    }
  }
}

export async function saveUserSettingsAndCollections(
  userId: string,
  data: { customCollections?: any[]; dismissedRecommendations?: any[]; settings?: any }
) {
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      await db.insert(userSettings).values({
        userId,
        customCollections: data.customCollections || [],
        dismissedRecommendations: data.dismissedRecommendations || [],
        settings: data.settings || {},
        updatedAt: new Date().toISOString()
      }).onConflictDoUpdate({
        target: userSettings.userId,
        set: {
          ...(data.customCollections !== undefined ? { customCollections: data.customCollections } : {}),
          ...(data.dismissedRecommendations !== undefined ? { dismissedRecommendations: data.dismissedRecommendations } : {}),
          ...(data.settings !== undefined ? { settings: data.settings } : {}),
          updatedAt: new Date().toISOString()
        }
      });
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUserSettingsAndCollections):", err.message);
    }
  }

  if (adminDb) {
    try {
      await adminDb.collection("user_data").doc(userId).set(data, { merge: true });
    } catch (err: any) {
      console.error("Firestore error (saveUserSettingsAndCollections):", err.message);
    }
  }
}

export async function saveUserData(
  userId: string,
  library?: any[],
  diary?: any[],
  customListsData?: any[],
  dismissedRecommendations?: any[],
  customCollections?: any[],
  settings?: any
) {
  userDataCache.delete(userId);

  if (isDatabaseConfigured() && db) {
    try {
      if (Array.isArray(library) && library.length > 0) {
        // Asynchronously enrich missing items in background if any exist (e.g. from TV Time CSV imports)
        const unpopulated = library.filter(i => (!i.tmdbId || i.tmdbId === '') && (i.type === 'tv' || i.type === 'movie'));
        if (unpopulated.length > 0) {
          (async () => {
            for (const unpop of unpopulated) {
              try {
                const enriched = await enrichItemFromTmdb(unpop);
                if (enriched.tmdbId) {
                  await saveUserItem(userId, enriched);
                }
              } catch (e) {}
            }
          })().catch(() => {});
        }

        for (const item of library) {
          if (!item || !item.id) continue;
          const incomingId = String(item.id);
          const incomingSourceId = item.sourceId ? String(item.sourceId) : null;
          const incomingTvdbId = item.tvdbId ? String(item.tvdbId) : null;
          const incomingTmdbId = item.tmdbId ? String(item.tmdbId) : null;

          let targetId = incomingId;
          if (pool && (incomingSourceId || incomingTvdbId || incomingTmdbId)) {
            try {
              const existingMatch = await pool.query(
                `SELECT id FROM media_items 
                 WHERE user_id = $1 AND (
                   id = $2 OR 
                   (source_id IS NOT NULL AND source_id = $3) OR 
                   (tvdb_id IS NOT NULL AND tvdb_id = $4) OR 
                   (tmdb_id IS NOT NULL AND tmdb_id = $5)
                 ) LIMIT 1;`,
                [userId, incomingId, incomingSourceId, incomingTvdbId, incomingTmdbId]
              );

              if (existingMatch.rows.length > 0) {
                targetId = existingMatch.rows[0].id;
              }
            } catch (matchErr) {
              // Non-blocking fallback
            }
          }

          const mergedMetadata = {
            ...(typeof item.rawMetadata === "object" && item.rawMetadata ? item.rawMetadata : {}),
            creators: Array.isArray(item.creators) ? item.creators : undefined,
            platforms: Array.isArray(item.platforms) ? item.platforms : undefined,
            runtime: item.runtime || undefined,
            progress: typeof item.progress === "number" ? item.progress : undefined,
            movieSpecifics: item.movieSpecifics || undefined,
          };

          await db.insert(mediaItems).values({
            id: targetId,
            userId,
            sourceId: incomingSourceId,
            tmdbId: incomingTmdbId,
            tvdbId: incomingTvdbId,
            imdbId: item.imdbId ? String(item.imdbId) : null,
            title: item.title || "Untitled",
            type: item.type || "movie",
            status: item.status || "planned",
            rating: typeof item.rating === "number" ? item.rating : null,
            favorite: Boolean(item.favorite),
            poster: item.poster || item.coverUrl || null,
            backdrop: item.backdrop || null,
            releaseDate: item.releaseDate || item.firstAirDate || null,
            genres: Array.isArray(item.genres) ? item.genres : [],
            notes: item.notes || null,
            tags: Array.isArray(item.tags) ? item.tags : [],
            userProgress: item.userProgress || null,
            totalEpisodes: typeof item.totalEpisodes === "number" ? item.totalEpisodes : null,
            watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
            tvSpecifics: item.tvSpecifics || null,
            bookSpecifics: item.bookSpecifics || null,
            rawMetadata: mergedMetadata,
            addedAt: item.addedAt || new Date().toISOString(),
            lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
          }).onConflictDoUpdate({
            target: [mediaItems.userId, mediaItems.id],
            set: {
              tmdbId: incomingTmdbId,
              tvdbId: incomingTvdbId,
              imdbId: item.imdbId ? String(item.imdbId) : undefined,
              status: item.status || "planned",
              rating: typeof item.rating === "number" ? item.rating : null,
              favorite: Boolean(item.favorite),
              poster: item.poster || item.coverUrl || null,
              backdrop: item.backdrop || null,
              notes: item.notes || null,
              genres: Array.isArray(item.genres) ? item.genres : [],
              tags: Array.isArray(item.tags) ? item.tags : [],
              userProgress: item.userProgress || null,
              watchedEpisodes: item.watchedEpisodes || item.tvSpecifics?.watchedEpisodes || {},
              tvSpecifics: item.tvSpecifics || null,
              bookSpecifics: item.bookSpecifics || null,
              rawMetadata: mergedMetadata,
              lastUpdatedAt: item.lastUpdatedAt || new Date().toISOString(),
            }
          });
        }
      }

      if (Array.isArray(diary) && diary.length > 0) {
        for (const entry of diary) {
          if (!entry || !entry.id) continue;
          await db.insert(diaryEntries).values({
            id: String(entry.id),
            userId,
            itemId: entry.mediaId || entry.itemId ? String(entry.mediaId || entry.itemId) : null,
            mediaType: entry.mediaType || "movie",
            title: entry.mediaTitle || entry.title || "Untitled",
            poster: entry.coverUrl || entry.poster || null,
            rating: typeof entry.rating === "number" ? entry.rating : null,
            date: entry.date || new Date().toISOString(),
            thoughts: entry.note || entry.thoughts || "",
            entryType: entry.activityType || entry.entryType || "progress",
            seasonNumber: typeof entry.seasonNumber === "number" ? entry.seasonNumber : null,
            episodeNumber: typeof entry.episodeNumber === "number" ? entry.episodeNumber : null,
            isRewatch: Boolean(entry.isRewatch),
            createdAt: entry.createdAt || entry.date || new Date().toISOString()
          }).onConflictDoUpdate({
            target: [diaryEntries.userId, diaryEntries.id],
            set: {
              title: entry.mediaTitle || entry.title || "Untitled",
              poster: entry.coverUrl || entry.poster || null,
              thoughts: entry.note || entry.thoughts || "",
              rating: typeof entry.rating === "number" ? entry.rating : null,
              date: entry.date || new Date().toISOString(),
              entryType: entry.activityType || entry.entryType || "progress",
              isRewatch: Boolean(entry.isRewatch),
            }
          });
        }
      }

      if (Array.isArray(customListsData) && customListsData.length > 0) {
        for (const list of customListsData) {
          if (!list || !list.id) continue;
          const isPublicVal = list.isPublic !== undefined ? Boolean(list.isPublic) : true;
          await db.insert(customLists).values({
            id: String(list.id),
            userId,
            name: list.name || "Untitled List",
            description: list.description || "",
            isTmdbSync: Boolean(list.isTmdbSync),
            tmdbListId: list.tmdbListId ? String(list.tmdbListId) : null,
            coverImage: list.coverImage || null,
            itemIds: Array.isArray(list.itemIds) ? list.itemIds : [],
            isPublic: isPublicVal,
            createdAt: list.createdAt || new Date().toISOString(),
            updatedAt: list.updatedAt || new Date().toISOString()
          }).onConflictDoUpdate({
            target: [customLists.userId, customLists.id],
            set: {
              name: list.name || "Untitled List",
              description: list.description || "",
              isTmdbSync: Boolean(list.isTmdbSync),
              tmdbListId: list.tmdbListId ? String(list.tmdbListId) : null,
              coverImage: list.coverImage || null,
              itemIds: Array.isArray(list.itemIds) ? list.itemIds : [],
              isPublic: isPublicVal,
              updatedAt: new Date().toISOString()
            }
          });
        }
      }

      await db.insert(userSettings).values({
        userId,
        customCollections: customCollections || [],
        dismissedRecommendations: dismissedRecommendations || [],
        settings: settings || {},
        updatedAt: new Date().toISOString()
      }).onConflictDoUpdate({
        target: userSettings.userId,
        set: {
          customCollections: customCollections || [],
          dismissedRecommendations: dismissedRecommendations || [],
          settings: settings || {},
          updatedAt: new Date().toISOString()
        }
      });
      return;
    } catch (err: any) {
      console.error("PostgreSQL error (saveUserData):", err.message);
    }
  }

  if (adminDb) {
    try {
      const update: any = {};
      if (library !== undefined && library.length <= 200) update.library = library;
      if (diary !== undefined && diary.length <= 200) update.diary = diary;
      if (customListsData !== undefined) update.customLists = customListsData;
      if (customCollections !== undefined) update.customCollections = customCollections;
      if (dismissedRecommendations !== undefined) update.dismissedRecommendations = dismissedRecommendations;
      if (settings !== undefined) update.settings = settings;

      if (Object.keys(update).length > 0) {
        await adminDb.collection("user_data").doc(userId).set(update, { merge: true });
      }
    } catch (err: any) {
      console.error("Firestore error (saveUserData):", err.message);
    }
  }
}

export async function getPaginatedLibrary(
  userId: string,
  options?: {
    page?: number;
    limit?: number;
    type?: string;
    status?: string;
    search?: string;
    sortBy?: string;
  }
) {
  const page = Math.max(1, Number(options?.page) || 1);
  const limit = Math.max(1, Math.min(200, Number(options?.limit) || 50));
  const offset = (page - 1) * limit;

  if (isDatabaseConfigured() && db) {
    try {
      const conditions = [
        eq(mediaItems.userId, userId),
        ne(mediaItems.status, 'deleted')
      ];
      if (options?.type && options.type !== 'all') {
        conditions.push(eq(mediaItems.type, options.type));
      }
      if (options?.status && options.status !== 'all') {
        conditions.push(eq(mediaItems.status, options.status));
      }
      if (options?.search) {
        conditions.push(sql`lower(${mediaItems.title}) LIKE ${'%' + options.search.toLowerCase().trim() + '%'}`);
      }

      const whereClause = and(...conditions);

      const [totalRows, items] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(mediaItems).where(whereClause),
        db.select().from(mediaItems)
          .where(whereClause)
          .orderBy(sql`${mediaItems.addedAt} DESC`)
          .limit(limit)
          .offset(offset)
      ]);

      const total = Number(totalRows[0]?.count) || 0;
      const totalPages = Math.ceil(total / limit);

      return {
        items: items.map(i => {
          const customPoster = (i.userProgress as any)?.customPoster || "";
          const customBackdrop = (i.userProgress as any)?.customBackdrop || "";
          return {
            ...i,
            coverUrl: customPoster || i.poster || (i as any).coverUrl || "",
            backdropUrl: customBackdrop || i.backdrop || (i as any).backdropUrl || "",
            ...(customPoster ? { customPoster } : {}),
            ...(customBackdrop ? { customBackdrop } : {}),
            genres: i.genres || [],
            tags: i.tags || [],
            watchedEpisodes: i.watchedEpisodes || (i.tvSpecifics as any)?.watchedEpisodes || {},
          };
        }),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasMore: page < totalPages
        }
      };
    } catch (err: any) {
      console.error("PostgreSQL error (getPaginatedLibrary):", err.message);
    }
  }

  const fullData = await getUserData(userId);
  let list = fullData.library;
  if (options?.type && options.type !== 'all') {
    list = list.filter((i: any) => i.type === options.type);
  }
  if (options?.status && options.status !== 'all') {
    list = list.filter((i: any) => i.status === options.status);
  }
  if (options?.search) {
    const q = options.search.toLowerCase().trim();
    list = list.filter((i: any) => (i.title || '').toLowerCase().includes(q));
  }
  const total = list.length;
  const paginated = list.slice(offset, offset + limit);
  return {
    items: paginated,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasMore: offset + limit < total
    }
  };
}

export async function getDeltaSyncData(userId: string, since: number | string) {
  let sinceIso: string;
  try {
    const num = Number(since);
    if (!isNaN(num) && num > 0) {
      sinceIso = new Date(num).toISOString();
    } else {
      sinceIso = new Date(String(since)).toISOString();
    }
  } catch {
    sinceIso = new Date(0).toISOString();
  }

  if (isDatabaseConfigured() && db) {
    try {
      // 1. Fetch user_library items modified after sinceIso
      const userLibRes = await db
        .select({
          userId: userLibrary.userId,
          mediaId: userLibrary.mediaId,
          status: userLibrary.status,
          rating: userLibrary.rating,
          favorite: userLibrary.favorite,
          progress: userLibrary.progress,
          notes: userLibrary.notes,
          tags: userLibrary.tags,
          watchedEpisodes: userLibrary.watchedEpisodes,
          userProgress: userLibrary.userProgress,
          tvSpecifics: userLibrary.tvSpecifics,
          bookSpecifics: userLibrary.bookSpecifics,
          movieSpecifics: userLibrary.movieSpecifics,
          addedAt: userLibrary.addedAt,
          lastUpdatedAt: userLibrary.lastUpdatedAt,
          type: canonicalMedia.type,
          title: canonicalMedia.title,
          originalTitle: canonicalMedia.originalTitle,
          releaseDate: canonicalMedia.releaseDate,
          poster: canonicalMedia.poster,
          backdrop: canonicalMedia.backdrop,
          synopsis: canonicalMedia.synopsis,
          genres: canonicalMedia.genres,
          creators: canonicalMedia.creators,
          platforms: canonicalMedia.platforms,
          runtime: canonicalMedia.runtime,
          totalEpisodes: canonicalMedia.totalEpisodes,
          rawMetadata: canonicalMedia.rawMetadata
        })
        .from(userLibrary)
        .innerJoin(canonicalMedia, eq(userLibrary.mediaId, canonicalMedia.id))
        .where(
          and(
            eq(userLibrary.userId, userId),
            or(
              gt(userLibrary.lastUpdatedAt, sinceIso),
              gt(userLibrary.addedAt, sinceIso)
            )
          )
        );

      let updatedLibrary = userLibRes;

      // Fallback: check legacy media_items if user_library has no delta
      if (updatedLibrary.length === 0) {
        try {
          const fallbackRes = await db.select().from(mediaItems).where(
            and(
              eq(mediaItems.userId, userId),
              or(
                gt(mediaItems.lastUpdatedAt, sinceIso),
                gt(mediaItems.addedAt, sinceIso)
              )
            )
          );
          if (fallbackRes.length > 0) {
            updatedLibrary = fallbackRes.map(i => ({
              userId: i.userId,
              mediaId: i.id,
              status: i.status,
              rating: i.rating,
              favorite: Boolean(i.favorite),
              progress: typeof (i as any).progress === 'number' ? (i as any).progress : null,
              notes: i.notes,
              tags: i.tags || [],
              watchedEpisodes: i.watchedEpisodes || {},
              userProgress: i.userProgress,
              tvSpecifics: i.tvSpecifics,
              bookSpecifics: i.bookSpecifics,
              movieSpecifics: (i as any).movieSpecifics,
              addedAt: i.addedAt,
              lastUpdatedAt: i.lastUpdatedAt,
              type: i.type,
              title: i.title,
              originalTitle: null,
              releaseDate: i.releaseDate,
              poster: i.poster,
              backdrop: i.backdrop,
              synopsis: (i.rawMetadata as any)?.synopsis || (i.rawMetadata as any)?.overview || i.notes,
              genres: i.genres || [],
              creators: (i.rawMetadata as any)?.creators || [],
              platforms: (i.rawMetadata as any)?.platforms || [],
              runtime: (i.rawMetadata as any)?.runtime || null,
              totalEpisodes: i.totalEpisodes,
              rawMetadata: i.rawMetadata
            }));
          }
        } catch {}
      }

      // 2. Fetch diary entries modified after sinceIso
      const diaryRes = await db.select().from(diaryEntries).where(
        and(
          eq(diaryEntries.userId, userId),
          or(
            gt(diaryEntries.createdAt, sinceIso),
            gt(diaryEntries.date, sinceIso)
          )
        )
      );

      // 3. Fetch custom lists modified after sinceIso
      const listsRes = await db.select().from(customLists).where(
        and(
          eq(customLists.userId, userId),
          or(
            gt(customLists.updatedAt, sinceIso),
            gt(customLists.createdAt, sinceIso)
          )
        )
      );

      const deltaExtMap = await fetchExternalIdsByMediaIds(updatedLibrary.map((r) => String(r.mediaId || "")));
      const formattedLib = updatedLibrary.map((row) => formatHydratedLibraryRow(row, deltaExtMap));

      const formattedDiary = diaryRes.map(d => ({
        id: d.id,
        mediaId: d.itemId || (d as any).mediaId || "",
        mediaTitle: d.title || (d as any).mediaTitle || "Untitled",
        mediaType: d.mediaType || "movie",
        coverUrl: d.poster || (d as any).coverUrl || "",
        rating: d.rating ?? undefined,
        date: d.date || d.createdAt || "",
        note: d.thoughts || (d as any).note || "",
        activityType: d.entryType || (d as any).activityType || "noted",
        isRewatch: Boolean(d.isRewatch),
        createdAt: d.createdAt || d.date || "",
        updatedAt: (d as any).updatedAt || d.createdAt || d.date || ""
      }));

      return {
        isDelta: true,
        library: formattedLib,
        diary: formattedDiary,
        customLists: listsRes,
        timestamp: Date.now()
      };
    } catch (err: any) {
      console.error("PostgreSQL error (getDeltaSyncData):", err.message);
    }
  }

  // Fallback to in-memory/Firestore filter
  const fullData = await getUserData(userId);
  const sinceTime = new Date(sinceIso).getTime();

  const filteredLibrary = (fullData.library || []).filter((i: any) => {
    const t = new Date(i.lastUpdatedAt || i.updatedAt || i.addedAt || 0).getTime();
    return t > sinceTime;
  });

  const filteredDiary = (fullData.diary || []).filter((d: any) => {
    const t = new Date(d.updatedAt || d.createdAt || d.date || 0).getTime();
    return t > sinceTime;
  });

  const filteredLists = (fullData.customLists || []).filter((l: any) => {
    const t = new Date(l.updatedAt || l.createdAt || 0).getTime();
    return t > sinceTime;
  });

  return {
    isDelta: true,
    library: filteredLibrary,
    diary: filteredDiary,
    customLists: filteredLists,
    timestamp: Date.now()
  };
}

export async function mergeUserData(fromUserId: string, toUserId: string) {
  if (!fromUserId || !toUserId || fromUserId === toUserId) return;
  userDataCache.delete(fromUserId);
  userDataCache.delete(toUserId);

  // Keep in-memory fallback synchronized
  const fromMemData = inMemoryUserData.get(fromUserId);
  if (fromMemData) {
    const toMemData = inMemoryUserData.get(toUserId);
    if (!toMemData) {
      inMemoryUserData.set(toUserId, fromMemData);
    }
    inMemoryUserData.delete(fromUserId);
  }

  if (isDatabaseConfigured() && db) {
    try {
      await db.transaction(async (tx) => {
        // 1. Ensure target user exists so child foreign keys never fail
        const existingTargetUsers = await tx.select().from(users).where(eq(users.id, toUserId)).limit(1);
        const existingSourceUsers = await tx.select().from(users).where(eq(users.id, fromUserId)).limit(1);
        const sourceUser = existingSourceUsers[0];

        if (existingTargetUsers.length === 0) {
          if (sourceUser) {
            await tx.insert(users).values({
              id: toUserId,
              username: sourceUser.username,
              email: sourceUser.email,
              salt: sourceUser.salt,
              hash: sourceUser.hash,
              avatar: sourceUser.avatar,
              bio: sourceUser.bio,
              genres: sourceUser.genres,
              tmdbSessionId: sourceUser.tmdbSessionId,
              tmdbAccountId: sourceUser.tmdbAccountId,
              tmdbAccessToken: sourceUser.tmdbAccessToken,
              createdAt: sourceUser.createdAt,
            });
          } else {
            // Neither user exists in DB; nothing valid to merge into
            return;
          }
        }

        // 2. Migrate composite-PK child tables conflict-free
        const migrateComposite = async (
          table: any,
          userCol: any,
          keyCol: any
        ) => {
          const toRows = await tx.select({ k: keyCol }).from(table).where(eq(userCol, toUserId));
          const conflictingKeys = toRows.map((r: any) => r.k).filter(Boolean);
          if (conflictingKeys.length > 0) {
            await tx.delete(table).where(and(eq(userCol, fromUserId), inArray(keyCol, conflictingKeys)));
          }
          await tx.update(table).set({ userId: toUserId }).where(eq(userCol, fromUserId));
        };

        await migrateComposite(userLibrary, userLibrary.userId, userLibrary.mediaId);
        await migrateComposite(mediaItems, mediaItems.userId, mediaItems.id);
        await migrateComposite(diaryEntries, diaryEntries.userId, diaryEntries.id);
        // Remove conflicting composite customListItems before reassigning customLists userId
        const existingTargetListItems = await tx
          .select({ listId: customListItems.listId, mediaId: customListItems.mediaId })
          .from(customListItems)
          .where(eq(customListItems.userId, toUserId));
        for (const item of existingTargetListItems) {
          await tx
            .delete(customListItems)
            .where(
              and(
                eq(customListItems.userId, fromUserId),
                eq(customListItems.listId, item.listId),
                eq(customListItems.mediaId, item.mediaId)
              )
            );
        }
        await migrateComposite(customLists, customLists.userId, customLists.id);

        // 3. Merge userSettings safely (single PK on user_id)
        const [fromSettings] = await tx.select().from(userSettings).where(eq(userSettings.userId, fromUserId)).limit(1);
        const [toSettings] = await tx.select().from(userSettings).where(eq(userSettings.userId, toUserId)).limit(1);

        if (fromSettings && !toSettings) {
          await tx.update(userSettings).set({ userId: toUserId }).where(eq(userSettings.userId, fromUserId));
        } else if (fromSettings && toSettings) {
          const fromColls = Array.isArray(fromSettings.customCollections) ? fromSettings.customCollections : [];
          const toColls = Array.isArray(toSettings.customCollections) ? toSettings.customCollections : [];
          const mergedColls = [...toColls];
          for (const c of fromColls) {
            const cKey = typeof c === "string" ? c : c?.id || c?.name;
            const exists = mergedColls.some((tc: any) => (typeof tc === "string" ? tc : tc?.id || tc?.name) === cKey);
            if (!exists) mergedColls.push(c);
          }

          const fromDismissed = Array.isArray(fromSettings.dismissedRecommendations) ? fromSettings.dismissedRecommendations : [];
          const toDismissed = Array.isArray(toSettings.dismissedRecommendations) ? toSettings.dismissedRecommendations : [];
          const mergedDismissed = Array.from(new Set([...toDismissed, ...fromDismissed]));

          const fromPrefs = (fromSettings.settings && typeof fromSettings.settings === "object") ? fromSettings.settings : {};
          const toPrefs = (toSettings.settings && typeof toSettings.settings === "object") ? toSettings.settings : {};

          await tx
            .update(userSettings)
            .set({
              customCollections: mergedColls,
              dismissedRecommendations: mergedDismissed,
              settings: { ...fromPrefs, ...toPrefs },
              updatedAt: new Date().toISOString(),
            })
            .where(eq(userSettings.userId, toUserId));

          await tx.delete(userSettings).where(eq(userSettings.userId, fromUserId));
        }

        // 4. Reassign active sessions & push subscriptions
        await tx.update(sessions).set({ userId: toUserId }).where(eq(sessions.userId, fromUserId));
        await tx.update(userPushSubscriptions).set({ userId: toUserId }).where(eq(userPushSubscriptions.userId, fromUserId));

        // 5. Remove superseded source user row after all children have moved cleanly
        if (sourceUser) {
          await tx.delete(users).where(eq(users.id, fromUserId));
        }
      });
    } catch (err: any) {
      console.error("PostgreSQL error (mergeUserData):", err.message);
    }
  }
}

async function fetchUserLibraryItemsByRawIds(userId: string, rawItemIds: string[]): Promise<any[]> {
  if (!db || rawItemIds.length === 0) return [];

  const candidateSet = new Set<string>();
  for (const raw of rawItemIds) {
    if (!raw) continue;
    candidateSet.add(raw);
    const stripped = raw.replace(MEDIA_ID_PREFIX_RE, "").trim();
    if (stripped) {
      candidateSet.add(stripped);
      candidateSet.add(`tmdb-${stripped}`);
      candidateSet.add(`tvtime-show-${stripped}`);
      candidateSet.add(`tvtime-movie-${stripped}`);
      candidateSet.add(`movie-tmdb-${stripped}`);
      candidateSet.add(`tv-tmdb-${stripped}`);
      candidateSet.add(`movie-tmdb-tmdb-${stripped}`);
      candidateSet.add(`tv-tmdb-tmdb-${stripped}`);
    }
  }

  const candidates = Array.from(candidateSet);
  const extMatches: string[] = [];
  const CHUNK = 400;
  for (let i = 0; i < candidates.length; i += CHUNK) {
    const chunk = candidates.slice(i, i + CHUNK);
    const rows = await db
      .select({ mediaId: mediaExternalIds.mediaId })
      .from(mediaExternalIds)
      .where(inArray(mediaExternalIds.externalId, chunk));
    for (const r of rows) {
      if (r.mediaId) extMatches.push(r.mediaId);
    }
  }

  const targetMediaIds = Array.from(new Set([...candidates, ...extMatches]));
  const matchedRows: any[] = [];
  for (let i = 0; i < targetMediaIds.length; i += CHUNK) {
    const chunk = targetMediaIds.slice(i, i + CHUNK);
    const rows = await db
      .select({
        userId: userLibrary.userId,
        mediaId: userLibrary.mediaId,
        status: userLibrary.status,
        rating: userLibrary.rating,
        favorite: userLibrary.favorite,
        progress: userLibrary.progress,
        notes: userLibrary.notes,
        tags: userLibrary.tags,
        watchedEpisodes: userLibrary.watchedEpisodes,
        userProgress: userLibrary.userProgress,
        tvSpecifics: userLibrary.tvSpecifics,
        bookSpecifics: userLibrary.bookSpecifics,
        movieSpecifics: userLibrary.movieSpecifics,
        addedAt: userLibrary.addedAt,
        lastUpdatedAt: userLibrary.lastUpdatedAt,
        type: canonicalMedia.type,
        title: canonicalMedia.title,
        originalTitle: canonicalMedia.originalTitle,
        releaseDate: canonicalMedia.releaseDate,
        poster: canonicalMedia.poster,
        backdrop: canonicalMedia.backdrop,
        synopsis: canonicalMedia.synopsis,
        genres: canonicalMedia.genres,
        creators: canonicalMedia.creators,
        platforms: canonicalMedia.platforms,
        runtime: canonicalMedia.runtime,
        totalEpisodes: canonicalMedia.totalEpisodes,
        rawMetadata: canonicalMedia.rawMetadata,
      })
      .from(userLibrary)
      .innerJoin(canonicalMedia, eq(userLibrary.mediaId, canonicalMedia.id))
      .where(
        and(
          eq(userLibrary.userId, userId),
          ne(userLibrary.status, "deleted"),
          inArray(userLibrary.mediaId, chunk)
        )
      );
    matchedRows.push(...rows);
  }

  const dedupedRows = Array.from(new Map(matchedRows.map((r) => [r.mediaId, r])).values());
  const extMap = await fetchExternalIdsByMediaIds(dedupedRows.map((r) => String(r.mediaId || "")));
  return dedupedRows.map((row) => formatHydratedLibraryRow(row, extMap));
}

/**
 * Fetches a single custom list and ONLY the library items belonging to it (with external IDs hydrated),
 * avoiding full-library sync dumps when opening a list.
 */
export async function getCustomListWithItems(
  userId: string,
  listId: string
): Promise<{ list: any | null; items: any[] }> {
  const rawListId = String(listId || "").trim();
  if (!rawListId) return { list: null, items: [] };
  const cleanListId = rawListId.replace(/^list-/, "");
  const listIdCandidates = Array.from(new Set([rawListId, cleanListId, `list-${cleanListId}`]));

  if (isDatabaseConfigured() && db) {
    try {
      const [foundList] = await db
        .select()
        .from(customLists)
        .where(
          and(
            eq(customLists.userId, userId),
            inArray(customLists.id, listIdCandidates),
            or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
          )
        )
        .limit(1);

      if (!foundList) {
        return { list: null, items: [] };
      }

      let normalizedIds: string[] = [];
      try {
        const normalizedListRows = await db
          .select({ mediaId: customListItems.mediaId })
          .from(customListItems)
          .where(and(eq(customListItems.userId, userId), eq(customListItems.listId, foundList.id)))
          .orderBy(asc(customListItems.position));
        normalizedIds = normalizedListRows.map((r) => r.mediaId).filter(Boolean);
      } catch {
        // custom_list_items schema may differ in older DB migrations; fall back to custom_lists.item_ids
      }

      const rawItemIds = Array.isArray(foundList.itemIds) ? foundList.itemIds.map(String) : [];
      const itemIds = normalizedIds.length > 0 ? normalizedIds : rawItemIds;

      if (itemIds.length === 0) {
        return {
          list: { ...foundList, itemIds: [], isPublic: Boolean(foundList.isPublic) },
          items: [],
        };
      }

      const formattedItems = await fetchUserLibraryItemsByRawIds(userId, itemIds);

      return {
        list: {
          ...foundList,
          itemIds,
          isPublic: Boolean(foundList.isPublic),
        },
        items: formattedItems,
      };
    } catch (err: any) {
      console.error("PostgreSQL error (getCustomListWithItems):", err.message);
    }
  }

  const fullData = await getUserData(userId);
  const found = (fullData.customLists || []).find(
    (l: any) =>
      l.id === rawListId ||
      l.id === cleanListId ||
      l.id === `list-${cleanListId}` ||
      (l.id && String(l.id).replace(/^list-/, "") === cleanListId)
  );
  if (!found) return { list: null, items: [] };
  const itemIds = new Set((found.itemIds || []).map((x: any) => String(x).replace(MEDIA_ID_PREFIX_RE, "")));
  const items = (fullData.library || []).filter((i: any) => {
    const ids = [i.id, i.sourceId, i.legacyId, i.tmdbId, i.tvdbId, ...(i.externalIds || [])]
      .filter(Boolean)
      .map((x: any) => String(x).replace(MEDIA_ID_PREFIX_RE, ""));
    return ids.some((id) => itemIds.has(id));
  });
  return { list: found, items };
}

/**
 * Fetches ONLY the first `limitPerList` preview items for each requested list ID (or all user lists if omitted),
 * returning both list metadata (with total itemCount) and the preview items for lightweight My Lists hydration.
 */
export async function getCustomListsPreviewItems(
  userId: string,
  listIds?: string[],
  limitPerList = 5
): Promise<{ lists: any[]; items: any[] }> {
  const safeLimit = Math.max(1, Math.min(10, Number(limitPerList) || 5));
  const cleanCandidates = Array.from(
    new Set(
      (listIds || [])
        .filter(Boolean)
        .flatMap((id) => {
          const raw = String(id).trim();
          const clean = raw.replace(/^list-/, "");
          return [raw, clean, `list-${clean}`];
        })
    )
  );

  if (isDatabaseConfigured() && db) {
    try {
      const lists = await db
        .select()
        .from(customLists)
        .where(
          cleanCandidates.length > 0
            ? and(
                eq(customLists.userId, userId),
                inArray(customLists.id, cleanCandidates),
                or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
              )
            : and(
                eq(customLists.userId, userId),
                or(eq(customLists.isDeleted, false), isNull(customLists.isDeleted))
              )
        );

      const previewRawIds = Array.from(
        new Set(
          lists.flatMap((l) => (Array.isArray(l.itemIds) ? l.itemIds.slice(0, safeLimit).map(String) : []))
        )
      );
      const formattedLists = lists.map((l) => {
        const ids = Array.isArray(l.itemIds) ? l.itemIds.map(String) : [];
        return {
          ...l,
          itemIds: ids,
          itemCount: ids.length,
          isPublic: Boolean(l.isPublic),
        };
      });

      const items = previewRawIds.length > 0 ? await fetchUserLibraryItemsByRawIds(userId, previewRawIds) : [];
      return { lists: formattedLists, items };
    } catch (err: any) {
      console.error("PostgreSQL error (getCustomListsPreviewItems):", err.message);
    }
  }

  const fullData = await getUserData(userId);
  const candidateSet = new Set(cleanCandidates);
  const previewCleanIds = new Set<string>();
  const matchedLists = (fullData.customLists || []).filter(
    (l: any) => candidateSet.size === 0 || candidateSet.has(l.id)
  );
  for (const l of matchedLists) {
    const ids = Array.isArray(l.itemIds) ? l.itemIds.slice(0, safeLimit) : [];
    for (const id of ids) {
      previewCleanIds.add(String(id).replace(MEDIA_ID_PREFIX_RE, ""));
    }
  }
  const items = (fullData.library || []).filter((i: any) => {
    const ids = [i.id, i.sourceId, i.legacyId, i.tmdbId, i.tvdbId, ...(i.externalIds || [])]
      .filter(Boolean)
      .map((x: any) => String(x).replace(MEDIA_ID_PREFIX_RE, ""));
    return ids.some((id) => previewCleanIds.has(id));
  });
  return {
    lists: matchedLists.map((l: any) => ({
      ...l,
      itemCount: Array.isArray(l.itemIds) ? l.itemIds.length : 0,
    })),
    items,
  };
}
