export interface Env {
  API_CACHE: KVNamespace;
  DEFAULT_TTL?: number;
  ATLAS_PROXY_SECRET?: string;
  TRAKT_CLIENT_ID?: string;
  TRAKT_ACCESS_TOKEN?: string;
  STEAM_API_KEY?: string;
  STEAM_VANITY?: string;
  FINNHUB_API_KEY?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.toLowerCase().replace(/\/$/, "");
    const ttl = Number(env.DEFAULT_TTL) || 900; // 15-minute default edge cache
    const tickerPattern = /^[A-Za-z0-9._-]{1,16}$/;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;

    const corsHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "X-Atlas-Proxy-Secret, Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };

    // Preflight CORS request
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. Shared-secret check. Fails closed: with no secret configured, every request
    // is refused rather than opened to anyone. Header only: a URL secret ends up in logs.
    const secret = (env.ATLAS_PROXY_SECRET || "").trim();
    if (!secret) {
      return new Response(
        JSON.stringify({ error: "Proxy secret not configured" }),
        { status: 500, headers: corsHeaders }
      );
    }
    const incomingSecret = (request.headers.get("X-Atlas-Proxy-Secret") || "").trim();
    if (incomingSecret !== secret) {
      return new Response(
        JSON.stringify({ error: "Unauthorized: invalid or missing X-Atlas-Proxy-Secret header" }),
        { status: 401, headers: corsHeaders }
      );
    }

    // Helper: KV Cache Wrapper
    async function cachedFetch(
      cacheKey: string,
      targetUrl: string,
      headers: Record<string, string>,
      customTtl?: number
    ): Promise<Response> {
      const effectiveTtl = customTtl || ttl;
      try {
        const cached = await env.API_CACHE.get(cacheKey, "text");
        if (cached) {
          return new Response(cached, {
            status: 200,
            headers: { ...corsHeaders, "X-Cache-Status": "HIT", "X-Provider": "Edge-Cache" },
          });
        }
      } catch (e) {
        // KV read error fallback
      }

      try {
        const originRes = await fetch(targetUrl, { headers });
        if (!originRes.ok) {
          const errText = await originRes.text().catch(() => "");
          return new Response(
            JSON.stringify({
              error: `Origin API error (${originRes.status})`,
              details: errText.slice(0, 300),
            }),
            { status: originRes.status, headers: corsHeaders }
          );
        }

        const dataText = await originRes.text();
        try {
          await env.API_CACHE.put(cacheKey, dataText, { expirationTtl: effectiveTtl });
        } catch (e) {
          // Non-blocking KV write error
        }

        return new Response(dataText, {
          status: 200,
          headers: { ...corsHeaders, "X-Cache-Status": "MISS", "X-Provider": "Edge-Fetch" },
        });
      } catch (err: any) {
        return new Response(
          JSON.stringify({ error: "Failed to connect to provider", details: err.message }),
          { status: 502, headers: corsHeaders }
        );
      }
    }

    // 2. Health Route
    if (path === "" || path === "/health") {
      return new Response(
        JSON.stringify({
          status: "ok",
          service: "Atlas Decoupled Domain Integration Engine",
          authenticated: true,
          domain_routes: {
            "/media-watch": "Unified Media/Watchlist Activity Feed (Trakt Edge-Managed)",
            "/gaming-activity": "Unified Gaming Activity Feed (Steam Edge-Managed)",
            "/financial-digest": "Unified Financial Market Data & News Feed (Finnhub/Yahoo Edge-Managed)",
          },
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    // 3. Domain Route: /media-watch (Provider-Agnostic, Trakt integration)
    if (path === "/media-watch") {
      const type = url.searchParams.get("type") || "history";
      const clientId = (env.TRAKT_CLIENT_ID || "").trim();
      const accessToken = (env.TRAKT_ACCESS_TOKEN || "").trim();

      let traktPath = "/users/me/history";
      if (type === "watchlist") {
        traktPath = "/users/me/watchlist";
      } else if (type === "watchlist_movies") {
        traktPath = "/users/me/watchlist/movies";
      } else if (type === "watchlist_shows") {
        traktPath = "/users/me/watchlist/shows";
      } else if (type === "watched_movies") {
        traktPath = "/sync/watched/movies";
      } else if (type === "watched_shows") {
        traktPath = "/sync/watched/shows";
      } else if (type === "trending_movies") {
        traktPath = "/movies/trending";
      } else if (type === "trending_shows") {
        traktPath = "/shows/trending";
      } else if (url.searchParams.has("path")) {
        traktPath = url.searchParams.get("path") || "/users/me/history";
      }

      // Preserve query params
      const queryObj = new URLSearchParams(url.searchParams);
      queryObj.delete("type");
      queryObj.delete("path");
      queryObj.delete("secret");
      const queryStr = queryObj.toString();
      const traktTarget = `https://api.trakt.tv${traktPath}${queryStr ? "?" + queryStr : ""}`;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "trakt-api-version": "2",
        "trakt-api-key": clientId,
        "User-Agent": "ara-vault-trakt-sync/1.0",
      };

      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const cacheKey = `cache:media_watch:${type}:${traktPath}:${queryStr}`;
      return cachedFetch(cacheKey, traktTarget, headers);
    }

    // 4. Domain Route: /gaming-activity (Provider-Agnostic, Steam integration)
    if (path === "/gaming-activity") {
      const type = url.searchParams.get("type") || "recently_played";
      const apiKey = (env.STEAM_API_KEY || "").trim();
      const steamid = url.searchParams.get("steamid") || "76561198436519545";
      const vanity = url.searchParams.get("vanity") || (env.STEAM_VANITY || "").trim();

      let steamTarget = "";
      if (type === "owned_games") {
        steamTarget = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${apiKey}&steamid=${steamid}&include_appinfo=1&include_played_free_games=1`;
      } else if (type === "resolve_vanity") {
        steamTarget = `https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/?key=${apiKey}&vanityurl=${vanity}`;
      } else {
        // Default: recently_played
        steamTarget = `https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v1/?key=${apiKey}&steamid=${steamid}`;
      }

      const cacheKey = `cache:gaming_activity:${type}:${steamid}:${vanity}`;
      return cachedFetch(cacheKey, steamTarget, {
        "User-Agent": "Atlas-Decoupled-Proxy/1.0",
      });
    }

    // 5. Domain Route: /financial-digest (Provider-Agnostic, Finnhub & Yahoo integration)
    if (path === "/financial-digest") {
      const type = url.searchParams.get("type") || "company-news";
      const finnhubKey = (env.FINNHUB_API_KEY || "").trim();

      // Keep the existing defaults for callers that omit optional parameters.
      const symbol = url.searchParams.get("symbol") || "AAPL";
      const ticker = url.searchParams.get("ticker") || "AAPL";
      const fromDate = url.searchParams.get("from") || "";
      const toDate = url.searchParams.get("to") || "";
      // Optional daily-close history for chart; omitted keeps Yahoo's default window.
      // "all" is every daily close Yahoo has (from 1970): Yahoo's own range=max sends monthly bars.
      const range = url.searchParams.get("range") || "";
      const chartRanges = ["5d", "1mo", "3mo", "all"];
      // Index tickers such as ^GSPC start with a caret.
      const chartTickerPattern = /^\^?[A-Za-z0-9._-]{1,16}$/;

      if (type === "company-news" && (!tickerPattern.test(symbol) || (fromDate && !datePattern.test(fromDate)) || (toDate && !datePattern.test(toDate)))) {
        return new Response(
          JSON.stringify({ error: "company-news requires a valid symbol and YYYY-MM-DD from/to dates" }),
          { status: 400, headers: corsHeaders }
        );
      }
      if (type === "ipo-calendar" && (!datePattern.test(fromDate) || !datePattern.test(toDate))) {
        return new Response(
          JSON.stringify({ error: "ipo-calendar requires YYYY-MM-DD from/to dates" }),
          { status: 400, headers: corsHeaders }
        );
      }
      if (type === "chart" && (!chartTickerPattern.test(ticker) || (range && !chartRanges.includes(range)))) {
        return new Response(
          JSON.stringify({ error: "chart requires a valid ticker and, if given, range 5d, 1mo, 3mo or all" }),
          { status: 400, headers: corsHeaders }
        );
      }

      let targetUrl = "";
      if (type === "company-news") {
        targetUrl = `https://finnhub.io/api/v1/company-news?symbol=${symbol}&from=${fromDate}&to=${toDate}&token=${finnhubKey}`;
      } else if (type === "ipo-calendar") {
        targetUrl = `https://finnhub.io/api/v1/calendar/ipo?from=${fromDate}&to=${toDate}&token=${finnhubKey}`;
      } else if (type === "market-news") {
        targetUrl = `https://finnhub.io/api/v1/news?category=general&token=${finnhubKey}`;
      } else if (type === "chart") {
        targetUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`;
        if (range === "all") targetUrl += `?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
        else if (range) targetUrl += `?range=${range}&interval=1d`;
      } else {
        return new Response(
          JSON.stringify({
            error: "Invalid financial-digest type",
            supported_types: ["company-news", "ipo-calendar", "market-news", "chart"],
          }),
          { status: 400, headers: corsHeaders }
        );
      }

      // Never let a stray URL secret become part of a cache key.
      const cacheParams = new URLSearchParams(url.searchParams);
      cacheParams.delete("secret");
      const cacheKey = `cache:financial:${type}:${cacheParams.toString()}`;
      return cachedFetch(cacheKey, targetUrl, {
        "User-Agent": "Atlas-Decoupled-Proxy/1.0",
      });
    }

    return new Response(
      JSON.stringify({
        error: "Domain route not found",
        valid_routes: ["/media-watch", "/gaming-activity", "/financial-digest", "/health"],
      }),
      { status: 404, headers: corsHeaders }
    );
  },
};
