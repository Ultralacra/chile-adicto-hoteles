// Limpieza: reemplazo completo del archivo con implementación válida
import { NextResponse } from "next/server";
import { withPublicCache } from "@/lib/public-cache";
import { postSchema } from "@/lib/post-schema";
import { normalizePost } from "@/lib/post-normalize";
import { getCurrentSiteId } from "@/lib/site-utils";
import { isPostCurrentlyPublished } from "@/lib/post-publication";
import { ensureLegacyPostShape } from "@/lib/post-response-shape";
import {
  getCachedServerData,
  invalidateServerDataCache,
} from "@/lib/server-read-cache";
import { adminAuthResponse, requireSuperadmin } from "@/lib/server-auth";

const POSTS_CACHE_TTL_MS = 60 * 1000;

function getStableSearchParams(url: URL, omittedKeys: string[] = []): string {
  const params = new URLSearchParams(url.searchParams);
  for (const key of omittedKeys) params.delete(key);
  params.sort();
  return params.toString();
}

// Mismo umbral que buildCardExcerpt (lib/utils.ts): basta con los párrafos que lo alcanzan.
const CARD_EXCERPT_MIN_CHARS = 280;

function trimCardDescription(paragraphs: unknown): string[] {
  if (!Array.isArray(paragraphs)) return [];
  const kept: string[] = [];
  let length = 0;
  for (const paragraph of paragraphs) {
    const text = String(paragraph || "");
    kept.push(text);
    length += text
      .replace(/<[^>]*>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim().length;
    if (length >= CARD_EXCERPT_MIN_CHARS) break;
  }
  return kept;
}

function toCardLang(block: any) {
  if (!block || typeof block !== "object") return block;
  return {
    name: block.name,
    subtitle: block.subtitle,
    category: block.category,
    description: trimCardDescription(block.description),
  };
}

function toCardView(post: any) {
  const images = Array.isArray(post?.images) ? post.images.slice(0, 1) : [];
  return {
    slug: post?.slug,
    site: post?.site,
    categories: post?.categories,
    featuredImage: post?.featuredImage,
    images,
    website: post?.website,
    websitePublic: post?.websitePublic,
    websitepublic: post?.websitepublic,
    website_public: post?.website_public,
    publicationStatus: post?.publicationStatus,
    publishStartAt: post?.publishStartAt,
    publishEndAt: post?.publishEndAt,
    es: toCardLang(post?.es),
    en: toCardLang(post?.en),
  };
}

const HOME_FEED_EXCLUDED = new Set<string>([
  "restaurantes",
  "restaurante",
  "restaurants",
  "restaurant",
  "restos",
  "rest",
  "bares",
  "bar",
  "bars",
  "cafes",
  "cafe",
  "agenda cultural",
  "monumentos nacionales",
]);

function normalizeCategoryKey(value: unknown) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function normalizeAlphabeticalText(value: unknown) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase();
}

function getAlphabeticalSortKey(post: any, language: string) {
  const preferredName =
    language === "en"
      ? post?.en?.name || post?.es?.name
      : post?.es?.name || post?.en?.name;

  return normalizeAlphabeticalText(preferredName || post?.slug || "");
}

function sortPostsAlphabetically(posts: any[], language: string) {
  return posts
    .slice()
    .sort((left, right) =>
      getAlphabeticalSortKey(left, language).localeCompare(
        getAlphabeticalSortKey(right, language),
        language === "en" ? "en" : "es",
        { sensitivity: "base" },
      ),
    );
}

function envOrNull(name: string) {
  const v = process.env[name];
  return v && v.length > 0 ? v : null;
}

async function fetchFromSupabase(path: string, init?: RequestInit) {
  const base = envOrNull("NEXT_PUBLIC_SUPABASE_URL");
  const anon = envOrNull("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (!base || !anon) return null;
  const url = `${base}/rest/v1${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      apikey: anon,
      Authorization: `Bearer ${anon}`,
      Prefer: "return=representation",
      ...(init?.headers || {}),
    },
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase error ${res.status}: ${text}`);
  }
  return res.json();
}

async function serviceRest(path: string, init?: RequestInit) {
  const base = envOrNull("NEXT_PUBLIC_SUPABASE_URL");
  const service = envOrNull("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !service) throw new Error("Supabase Service Role no configurado");
  const url = `${base}/rest/v1${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      apikey: service,
      Authorization: `Bearer ${service}`,
      Prefer: "return=representation",
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase write error ${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function normalizeCommuneKey(value: string) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase();
}

async function resolveCommuneSlugs(siteId: string, communesInput: unknown) {
  const rawList = Array.isArray(communesInput) ? communesInput : [];
  const requested = Array.from(
    new Set(rawList.map((x: any) => String(x || "").trim()).filter(Boolean))
  );
  if (requested.length === 0) return [] as string[];

  const rows: any[] =
    (await serviceRest(
      `/communes?site=eq.${siteId}&select=slug,label`
    )) || [];

  const dict = new Map<string, string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const slug = String(row?.slug || "").trim();
    const label = String(row?.label || "").trim();
    if (!slug) continue;
    dict.set(normalizeCommuneKey(slug), slug);
    if (label) dict.set(normalizeCommuneKey(label), slug);
  }

  const slugs: string[] = [];
  for (const item of requested) {
    const found = dict.get(normalizeCommuneKey(item));
    if (found && !slugs.includes(found)) slugs.push(found);
  }
  return slugs;
}

async function replacePostCommunes(
  postId: string,
  siteId: string,
  communesInput: unknown
) {
  const slugs = await resolveCommuneSlugs(siteId, communesInput);
  await serviceRest(`/post_communes?post_id=eq.${encodeURIComponent(postId)}`, {
    method: "DELETE",
    headers: { Prefer: "return=minimal" },
  });

  if (slugs.length === 0) return;

  await serviceRest(`/post_communes?on_conflict=post_id,commune_slug`, {
    method: "POST",
    headers: { Prefer: "return=representation,resolution=merge-duplicates" },
    body: JSON.stringify(
      slugs.map((communeSlug) => ({
        post_id: postId,
        commune_slug: communeSlug,
      }))
    ),
  });
}

function mapRowToLegacy(row: any) {
  const images = Array.isArray(row.images)
    ? row.images
        .slice()
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .map((x: any) => x.url)
    : [];
  const locs = Array.isArray(row.locations)
    ? row.locations
        .slice()
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .map((l: any) => ({
          label: l.label || null,
          address: l.address || null,
          hours: l.hours || null,
          website: l.website || null,
          website_display: l.website_display ?? l.websiteDisplay ?? null,
          instagram: l.instagram || null,
          instagram_display: l.instagram_display ?? l.instagramDisplay ?? null,
          reservationLink: l.reservation_link || null,
          reservationPolicy: l.reservation_policy || null,
          interestingFact: l.interesting_fact || null,
          email: l.email || null,
          phone: l.phone || null,
        }))
    : [];
  const trEs = (row.translations || []).find((t: any) => t.lang === "es") || {};
  const trEn = (row.translations || []).find((t: any) => t.lang === "en") || {};
  const useful = Array.isArray(row.useful) ? row.useful : [];
  const uEs = useful.find((u: any) => (u.lang || "").toLowerCase() === "es") || {};
  const uEn = useful.find((u: any) => (u.lang || "").toLowerCase() === "en") || {};
  const categories = Array.isArray(row.category_links)
    ? row.category_links.map((r: any) => r.category?.label_es || r.category?.slug).filter(Boolean)
    : [];
  const categoryFeaturedImages: Record<string, string> = {};
  if (Array.isArray(row.category_links)) {
    for (const link of row.category_links) {
      const catSlug = String(link?.category?.slug || "").trim().toLowerCase();
      const img = String(link?.featured_image || "").trim();
      if (catSlug && img) categoryFeaturedImages[catSlug] = img;
    }
  }
  const communes = Array.isArray(row.communes_links)
    ? row.communes_links
        .map((r: any) => {
          const label = String(r?.commune?.label || "").trim();
          const slug = String(r?.commune_slug || r?.commune?.slug || "").trim();
          return label || slug;
        })
        .filter(Boolean)
    : [];
  const websitePublic = row.website_public ?? row.websitePublic ?? null;
  return {
    slug: row.slug,
    site: row.site || null, // ¡Importante! Campo para multi-sitio
    publicationStatus: row.publication_status || "published",
    publishStartAt: row.publish_start_at || null,
    publishEndAt: row.publish_end_at || null,
    publicationEndsAt: row.publish_end_at || null,
    featuredImage: row.featured_image || null,
    website: row.website || null,
    websitePublic,
    websitepublic: websitePublic,
    website_public: websitePublic,
    instagram: row.instagram || null,
    website_display: row.website_display ?? row.websiteDisplay ?? null,
    instagram_display: row.instagram_display ?? row.instagramDisplay ?? null,
    email: row.email || null,
    phone: row.phone || null,
    photosCredit: row.photos_credit || null,
    address: row.address || null,
    hours: row.hours || null,
    reservationLink: row.reservation_link || null,
    reservationPolicy: row.reservation_policy || null,
    interestingFact: row.interesting_fact || null,
    images,
    locations: locs,
    es: {
      name: trEs.name || "",
      subtitle: trEs.subtitle || "",
      description: Array.isArray(trEs.description) ? trEs.description : [],
      infoHtml: trEs.info_html || null,
      infoHtmlNew: uEs.html || null,
      category: trEs.category || null,
    },
    en: {
      name: trEn.name || "",
      subtitle: trEn.subtitle || "",
      description: Array.isArray(trEn.description) ? trEn.description : [],
      infoHtml: trEn.info_html || null,
      infoHtmlNew: uEn.html || null,
      category: trEn.category || null,
    },
    categories,
    categoryFeaturedImages,
    communes,
  };
}

function isExcludedFromHomeFeed(post: any): boolean {
  if (String(post?.slug || "").trim() === "w-santiago") return true;

  const cats = new Set<string>([
    ...((post?.categories || []) as any[]).map((c) =>
      normalizeCategoryKey(c),
    ),
  ]);

  const esCat = post?.es?.category
    ? normalizeCategoryKey(post.es.category)
    : null;
  const enCat = post?.en?.category
    ? normalizeCategoryKey(post.en.category)
    : null;

  const hasExcludedCat = [...cats].some((c) => HOME_FEED_EXCLUDED.has(c));
  const hasExcludedTranslation =
    (esCat && HOME_FEED_EXCLUDED.has(esCat)) ||
    (enCat && HOME_FEED_EXCLUDED.has(enCat));

  return Boolean(hasExcludedCat || hasExcludedTranslation);
}

async function fetchPostsWithPublicationFallback(pathWithSelectBase: string) {
  try {
    return await fetchFromSupabase(pathWithSelectBase);
  } catch (err: any) {
    const msg = String(err?.message || "");
    const missingPublicationColumn =
      /Could not find the '(publication_status|publish_start_at|publish_end_at)' column/i.test(msg) ||
      /column\s+[^.]*\.?(publication_status|publish_start_at|publish_end_at)\s+does not exist/i.test(msg);
    if (!missingPublicationColumn) throw err;
    const fallback = pathWithSelectBase
      .replace("publication_status,", "")
      .replace("publish_start_at,", "")
      .replace("publish_end_at,", "")
      .replace("publication_status%2C", "")
      .replace("publish_start_at%2C", "")
      .replace("publish_end_at%2C", "");
    return await fetchFromSupabase(fallback);
  }
}

async function handleGet(req: Request) {
  try {
    const normalizeCategorySlug = (value: unknown) =>
      String(value || "")
        .toLowerCase()
        .trim()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");

    const expandCategorySlugAliases = (value: string | null) => {
      const normalized = value ? normalizeCategorySlug(value) : null;
      if (!normalized) return [] as string[];
      if (normalized === "restaurantes" || normalized === "restaurants") {
        return ["restaurantes", "restaurants", "bares", "bars"];
      }
      if (normalized === "sorpresas-urbanas") {
        return ["sorpresas-urbanas", "tiendas", "tienda"];
      }
      return [normalized];
    };

    const siteId = await getCurrentSiteId(req);
    const url = new URL(req.url);
    const q = url.searchParams.get("q") || "";
    const category = url.searchParams.get("category");
    const categorySlug = url.searchParams.get("categorySlug");
    const sort = url.searchParams.get("sort") || "";
    const language = url.searchParams.get("lang") === "en" ? "en" : "es";
    const homeFeed =
      url.searchParams.get("homeFeed") === "1" ||
      url.searchParams.get("homeFeed") === "true";
    const limitParam = url.searchParams.get("limit");
    const offsetParam = url.searchParams.get("offset");
    const limitNumber =
      limitParam !== null && limitParam.trim() !== ""
        ? Number(limitParam)
        : NaN;
    const offsetNumber =
      offsetParam !== null && offsetParam.trim() !== ""
        ? Number(offsetParam)
        : NaN;
    const limit = Number.isFinite(limitNumber)
      ? Math.max(1, Math.min(100, Math.trunc(limitNumber)))
      : null;
    const offset = Number.isFinite(offsetNumber)
      ? Math.max(0, Math.trunc(offsetNumber))
      : 0;
    const isAdminRequest = !!url.searchParams.get("adminSite");
    if (isAdminRequest) await requireSuperadmin(req);
    const normalizedCategorySlugFromQuery = normalizeCategorySlug(categorySlug);
    const normalizedCategoryLabelFromQuery = normalizeCategorySlug(category);
    const includeExpired =
      url.searchParams.get("includeExpired") === "1" ||
      url.searchParams.get("includeExpired") === "true";
    const shouldBypassPublicationWindow =
      includeExpired ||
      normalizedCategorySlugFromQuery === "agenda-cultural" ||
      normalizedCategoryLabelFromQuery === "agenda-cultural";
    const cacheAllHomePages = homeFeed && limit !== null && !isAdminRequest;
    const cacheParams = cacheAllHomePages
      ? getStableSearchParams(url, ["limit", "offset"])
      : getStableSearchParams(url);

    const cachedPayload = await getCachedServerData(
      `posts:${siteId}:${cacheParams}`,
      POSTS_CACHE_TTL_MS,
      async () => {
        console.log("[API /posts] cache miss", {
          siteId,
          q,
          category,
          categorySlug,
          includeExpired,
        });

        const fullSelect =
          "slug,publication_status,publish_start_at,publish_end_at,featured_image,website,website_public,instagram,website_display,instagram_display,email,phone,photos_credit,address,hours,reservation_link,reservation_policy,interesting_fact,site,images:post_images(url,position),locations:post_locations(*),translations:post_translations(*),useful:post_useful_info(*),category_links:post_category_map(featured_image,category:categories(slug,label_es,label_en)),communes_links:post_communes(commune_slug,commune:communes(slug,label))";
        const homeSelect =
          "slug,publication_status,publish_start_at,publish_end_at,featured_image,translations:post_translations(lang,name,subtitle,description,category),category_links:post_category_map(category:categories(slug,label_es,label_en))";
        const select = homeFeed ? homeSelect : fullSelect;

        const hasFilters = !!(q || category || categorySlug);
        let dbQuery = `/posts?select=${encodeURIComponent(select)}&site=eq.${siteId}`;
        if (homeFeed) dbQuery += "&slug=neq.w-santiago";

        if (hasFilters) {
          dbQuery += `&limit=5000&order=slug.asc`;
        } else {
          dbQuery += `&order=slug.asc`;
        }

        let rows: any[] | null = await fetchPostsWithPublicationFallback(dbQuery);

        if (!rows) {
          return [];
        }

        if (category || categorySlug) {
          const catU = category ? category.toUpperCase() : null;
          const slugTarget = categorySlug ? categorySlug.toLowerCase().trim() : null;
          const normalizedSlugTarget = slugTarget ? normalizeCategorySlug(slugTarget) : null;
          const slugAliases = expandCategorySlugAliases(slugTarget);

          const matchesTranslationCategorySlug = (r: any) => {
            if (!normalizedSlugTarget) return false;
            const translations = Array.isArray(r.translations) ? r.translations : [];
            return translations.some((t: any) => {
              if (!t?.category) return false;
              const cat = String(t.category).toLowerCase().trim();
              const catSlug = normalizeCategorySlug(cat);
              return (
                cat === slugTarget ||
                catSlug === normalizedSlugTarget ||
                slugAliases.includes(catSlug)
              );
            });
          };

          rows = rows.filter((r: any) => {
            const matchByLabel = catU
              ? (r.translations || []).some(
                  (t: any) => (t.category || "").toUpperCase() === catU
                ) ||
                (r.category_links || []).some(
                  (c: any) => (c.category?.label_es || "").toUpperCase() === catU
                )
              : false;
            const matchBySlug = slugTarget
              ? (r.category_links || []).some(
                  (c: any) =>
                    slugAliases.includes(
                      normalizeCategorySlug(c.category?.slug || ""),
                    )
                ) || matchesTranslationCategorySlug(r)
              : false;

            return (catU ? matchByLabel : false) || (slugTarget ? matchBySlug : false);
          });
        }

        const qc = q.trim().toLowerCase();
        if (qc) {
          rows = rows.filter((r: any) => {
            const trEs = (r.translations || []).find((t: any) => t.lang === "es") || {};
            const trEn = (r.translations || []).find((t: any) => t.lang === "en") || {};
            const fields = [
              r.slug,
              trEs.name,
              trEn.name,
              trEs.subtitle,
              trEn.subtitle,
              r.address,
              r.website_display,
              r.instagram_display,
            ]
              .filter(Boolean)
              .map((x: string) => x.toLowerCase());
            return fields.some((f: string) => f.includes(qc));
          });
        }

        const mapped = rows.map((row) => ensureLegacyPostShape(mapRowToLegacy(row)));

        // Si la request está filtrando por categoría, aplicar override de featuredImage
        // por categoría cuando el post lo tenga configurado.
        if (categorySlug || category) {
          const targetSlugs = new Set<string>();
          if (normalizedCategorySlugFromQuery) {
            for (const a of expandCategorySlugAliases(categorySlug))
              targetSlugs.add(a);
          }
          if (category) {
            // Resolver slug por label no es trivial aquí; usamos aliases del texto.
            for (const a of expandCategorySlugAliases(category))
              targetSlugs.add(a);
          }
          for (const post of mapped as any[]) {
            const map = (post && post.categoryFeaturedImages) || {};
            for (const key of Object.keys(map)) {
              if (targetSlugs.has(key) && map[key]) {
                post.featuredImage = map[key];
                break;
              }
            }
          }
        }

        const visible = isAdminRequest
          ? mapped
          : shouldBypassPublicationWindow
            ? mapped.filter(
                (post: any) =>
                  String(post?.publicationStatus || "published").toLowerCase() !==
                  "unpublished",
              )
            : mapped.filter((post: any) => isPostCurrentlyPublished(post));
        const homeFiltered = homeFeed
          ? visible.filter((post) => !isExcludedFromHomeFeed(post))
          : visible;
        const ordered =
          sort === "alpha"
            ? sortPostsAlphabetically(homeFiltered, language)
            : homeFiltered;
        const paged =
          limit !== null ? ordered.slice(offset, offset + limit) : ordered;

        const result = cacheAllHomePages ? ordered : paged;
        console.log(`[API /posts] retornando ${result.length} posts para ${siteId}`);
        return result;
      },
    );
    const payload = cacheAllHomePages
      ? (cachedPayload as any[]).slice(offset, offset + limit!)
      : cachedPayload;

    if (url.searchParams.get("view") === "card" && Array.isArray(payload)) {
      return NextResponse.json(payload.map(toCardView), { status: 200 });
    }

    return NextResponse.json(payload, { status: 200 });
  } catch (err: any) {
    console.error("[GET /api/posts] error", err);
    const authResponse = adminAuthResponse(err);
    if (authResponse) return authResponse;
    return NextResponse.json({ error: "internal_error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    await requireSuperadmin(req);
    const siteId = await getCurrentSiteId(req);
    const body = await req.json();
    const normalized = normalizePost(body);
    const parsed = postSchema.safeParse(normalized);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, issues: parsed.error.issues },
        { status: 400 }
      );
    }

    const existing: any[] = await serviceRest(
      `/posts?slug=eq.${encodeURIComponent(normalized.slug)}&site=eq.${siteId}&select=id`
    );
    if (Array.isArray(existing) && existing.length > 0) {
      return NextResponse.json(
        { ok: false, error: "slug_exists" },
        { status: 409 }
      );
    }

    const featured = normalized.featuredImage || normalized.images?.[0] || null;
    const postInsertRow: Record<string, any> = {
      slug: normalized.slug,
      site: siteId,
      publication_status: normalized.publicationStatus || "published",
      publish_start_at: normalized.publishStartAt || null,
      publish_end_at: normalized.publishEndAt || null,
      featured_image: featured,
      website: normalized.website || null,
      website_public: normalized.websitePublic || null,
      website_display: normalized.website_display || null,
      instagram: normalized.instagram || null,
      instagram_display: normalized.instagram_display || null,
      email: normalized.email || null,
      phone: normalized.phone || null,
      address: normalized.address || null,
      photos_credit: normalized.photosCredit || null,
      hours: normalized.hours || null,
      reservation_link: normalized.reservationLink || null,
      reservation_policy: normalized.reservationPolicy || null,
      interesting_fact: normalized.interestingFact || null,
    };
    let insertedPosts: any[];
    try {
      insertedPosts = await serviceRest(`/posts`, {
        method: "POST",
        body: JSON.stringify([postInsertRow]),
      });
    } catch (e: any) {
      const msg = String(e?.message || "");
      const missingPublicationColumn =
        /publication_status|publish_start_at|publish_end_at/i.test(msg) &&
        (/Could not find the '([a-zA-Z0-9_]+)' column/i.test(msg) ||
          /column\s+[^.]*\.?([a-zA-Z0-9_]+)\s+does not exist/i.test(msg));
      if (!missingPublicationColumn) throw e;
      delete postInsertRow.publication_status;
      delete postInsertRow.publish_start_at;
      delete postInsertRow.publish_end_at;
      insertedPosts = await serviceRest(`/posts`, {
        method: "POST",
        body: JSON.stringify([postInsertRow]),
      });
    }
    const postId = insertedPosts?.[0]?.id;
    if (!postId) throw new Error("No se pudo obtener id del nuevo post");

    const esT = normalized.es || { name: "", subtitle: "", description: [], infoHtml: null, category: null } as any;
    const enT = normalized.en || { name: "", subtitle: "", description: [], infoHtml: null, category: null } as any;
    const translationsPayload = [
      {
        post_id: postId,
        lang: "es",
        name: esT.name || "",
        subtitle: esT.subtitle || "",
        description: Array.isArray(esT.description) ? esT.description : [],
        info_html: null,
        category: esT.category || null,
      },
      {
        post_id: postId,
        lang: "en",
        name: enT.name || "",
        subtitle: enT.subtitle || "",
        description: Array.isArray(enT.description) ? enT.description : [],
        info_html: null,
        category: enT.category || null,
      },
    ];
    const anyContent = translationsPayload.some(t => (t.name || t.subtitle || t.info_html || t.category || (Array.isArray(t.description) && t.description.length > 0)));
    if (anyContent) {
      try {
        await serviceRest(`/post_translations`, { method: "POST", body: JSON.stringify(translationsPayload) });
      } catch (e: any) {
        let errCurr: any = e;
        const prune = new Set<string>();
        const firstMsg = String(errCurr?.message || "");
        for (const m of firstMsg.matchAll(/Could not find the '([a-zA-Z0-9_]+)' column/gi)) prune.add(m[1]);
        if (prune.size > 0) {
          const fb = translationsPayload.map(t => { const c: any = { ...t }; for (const col of prune) delete c[col]; return c; });
          try { await serviceRest(`/post_translations`, { method: "POST", body: JSON.stringify(fb) }); console.warn("[POST posts] degradado traducciones columnas faltantes", Array.from(prune)); errCurr = null; } catch (e2:any){ errCurr = e2; }
        }
        if (errCurr) {
          for (let i = 0; i < 5 && errCurr; i++) {
            const msg = String(errCurr?.message || "");
            const mm = msg.match(/column\s+[^.]*\.?([a-zA-Z0-9_]+)\s+does not exist/i);
            if (!mm) break;
            prune.add(mm[1]);
            const fb = translationsPayload.map(t => { const c: any = { ...t }; for (const col of prune) delete c[col]; return c; });
            try { await serviceRest(`/post_translations`, { method: "POST", body: JSON.stringify(fb) }); errCurr = null; break; } catch (e3:any){ errCurr = e3; }
          }
        }
        if (errCurr) throw errCurr;
      }
    }

    // Guardar datos útiles en post_useful_info (solo si hay HTML por idioma)
    const usefulPayload: any[] = [];
    if (esT.infoHtml && String(esT.infoHtml).trim() !== "") {
      usefulPayload.push({ post_id: postId, lang: "es", html: String(esT.infoHtml).trim() });
    }
    if (enT.infoHtml && String(enT.infoHtml).trim() !== "") {
      usefulPayload.push({ post_id: postId, lang: "en", html: String(enT.infoHtml).trim() });
    }
    if (usefulPayload.length > 0) {
      await serviceRest(`/post_useful_info`, {
        method: "POST",
        body: JSON.stringify(usefulPayload),
        headers: { Prefer: "return=representation,resolution=merge-duplicates" },
      });
    }

    const imagesPayload = (normalized.images || []).map((url, idx) => ({
      post_id: postId,
      url,
      position: idx,
    }));
    if (imagesPayload.length > 0) {
      await serviceRest(`/post_images`, { method: "POST", body: JSON.stringify(imagesPayload) });
    }

    try {
      const cats: any[] = await serviceRest(`/categories?select=id,slug,label_es,label_en`);
      const wanted = new Set((normalized.categories || []).map(c => String(c).toUpperCase()));
      const picked = cats.filter(r => wanted.has(String(r.label_es || r.slug || "").toUpperCase()));
      const catIds = picked.map(r => r.id);
      if (catIds.length > 0) {
        const catFeatMap = ((normalized as any).categoryFeaturedImages || {}) as Record<string, string | null>;
        await serviceRest(`/post_category_map`, {
          method: "POST",
          body: JSON.stringify(picked.map((r: any) => {
            const slugKey = String(r.slug || "").trim().toLowerCase();
            const override = catFeatMap[slugKey];
            return {
              post_id: postId,
              category_id: r.id,
              featured_image: override ? String(override) : null,
            };
          })),
        });
      }
    } catch (e) {
      console.warn("[POST posts] Categorías: continuidad tras fallo en mapeo", e);
    }

    if (Array.isArray((body as any)?.communes)) {
      await replacePostCommunes(postId, siteId, (normalized as any).communes);
    }

    invalidateServerDataCache(new RegExp(`^posts:${siteId}:`));
    return NextResponse.json({ ok: true, slug: normalized.slug }, { status: 201 });
  } catch (err: any) {
    console.error("[POST /api/posts] error", err);
    const authResponse = adminAuthResponse(err);
    if (authResponse) return authResponse;
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
}

export const GET = withPublicCache(handleGet);
