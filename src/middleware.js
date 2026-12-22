import { NextResponse } from "next/server";
// TO DO: import these from static repo
import workIds from "./public/work-ids.json";
import {
  isBrandProxiedPath,
  isProxiedPath,
  PROXY_USER_AGENT,
} from "./lib/proxy-request";
import {
  acceptsMarkdown,
  editionForWork,
  linkedPage,
  NOT_FOUND_MARKDOWN,
  markdownEditions,
  markdownFile,
  markdownNotFound,
  markdownRewriteUrl,
  pageLinkHeader,
} from "./lib/markdown-for-agents";
import { trackAgentRequest } from "./lib/agent-analytics";
import {
  agentDiscoveryResponse,
  isAgentDiscoveryPath,
} from "./lib/agent-discovery";

function withProxyUserAgent(request) {
  const headers = new Headers(request.headers);
  headers.set("user-agent", PROXY_USER_AGENT);
  return NextResponse.next({ request: { headers } });
}

function handleAssetRedirect(request) {
  const utId = /(UT[a-zA-Z0-9\-]+)/i.exec(request.nextUrl.pathname);
  const tohId = /(TOH[a-zA-Z0-9\-]+)/i.exec(request.nextUrl.pathname);

  // Get the workId from work-ids.json
  const workId = workIds.workId.find((workId) => {
    return (
      (utId && workId.source === utId[1].toUpperCase()) ||
      (tohId && workId.destination === tohId[1].toLowerCase())
    );
  });

  // workId not found
  if (!workId) {
    return NextResponse.redirect(new URL("/not-found", request.url));
  }

  // Source HTML page
  if (/^\/source\-redirect\//i.test(request.nextUrl.pathname)) {
    const paramFolio = /\/folio\/([0-9]+)/i.exec(request.nextUrl.pathname);
    const paramRefIndex = request.nextUrl.searchParams.get("ref-index");
    const paramPage = request.nextUrl.searchParams.get("page");
    var folio = 1;
    const isInteger = (string) => string == Number.parseInt(string);

    if (Array.isArray(paramFolio) && isInteger(paramFolio[1])) {
      folio = Number.parseInt(paramFolio[1]);
    } else if (isInteger(paramRefIndex)) {
      folio = Number.parseInt(paramRefIndex);
    } else if (isInteger(paramPage)) {
      folio = Number.parseInt(paramPage);
    }

    return NextResponse.redirect(
      new URL("/source/" + workId.destination + "/folio/" + folio, request.url),
    );
  }

  // Translation PDF
  if (/^\/pdf\-redirect\//i.test(request.nextUrl.pathname)) {
    return NextResponse.redirect(
      new URL("/translation/" + workId.destination + ".pdf", request.url),
    );
  }

  // Translation EPUB
  if (/^\/epub\-redirect\//i.test(request.nextUrl.pathname)) {
    return NextResponse.redirect(
      new URL("/translation/" + workId.destination + ".epub", request.url),
    );
  }

  // Translation HTML page
  return NextResponse.redirect(
    new URL("/translation/" + workId.destination, request.url),
  );
}

/** User agents of AI assistants, search and crawlers that are redirected to /translation/<slug>.md. */
const AI_AGENT_USER_AGENTS = [
  "GPTBot",
  "ChatGPT-User",
  "OAI-SearchBot",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
  "PerplexityBot",
  "Perplexity-User",
  "Google-Extended",
  "Bytespider",
  "CCBot",
  "meta-externalagent",
  "meta-externalfetcher",
  "MistralAI-User",
  "DuckAssistBot",
  "Applebot-Extended",
  "cohere-ai",
];
const AI_AGENT_UA = new RegExp(AI_AGENT_USER_AGENTS.join("|"), "i");
const VERIFIED_AI_CATEGORIES = ["AI Assistant", "AI Search", "AI Crawler"];
const AGENT_VARY = "User-Agent, Accept";

function isAiAgent(request) {
  // Optional: set upstream by a Cloudflare Transform Rule from Cloudflare's verified-bot data.
  // It's the only signal a client can't spoof; absent when the request doesn't come through Cloudflare.
  const category = request.headers.get("x-verified-bot-category");
  if (category && VERIFIED_AI_CATEGORIES.includes(category)) return true;
  if (acceptsMarkdown(request)) return true;
  return AI_AGENT_UA.test(request.headers.get("user-agent") || "");
}

const TOH_PAGE = /^\/translation\/(toh[0-9a-z-]+)$/i;
const WORK_ID_PAGE =
  /^\/translation\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOH_SLUG = /^toh[0-9a-z-]+$/i;

/**
 * AI agents get a 302 to a text's Markdown edition (returns null to carry on):
 *   /translation/<toh>                    -> /translation/<toh>.md (query kept)
 *   /translation/<work id>?toh=<toh>&...  -> /translation/<toh>.md (where passage links /entity/passage/<id>?toh= lead)
 * Every Toh page is redirected: a published translation's .md is its stored edition, and a text that is catalogued but not
 * yet published gets the same information as its page, as Markdown (src/pages/api/md/[...slug].js). A passage link is
 * redirected only when its text has a stored edition, so the passage is never lost. Nothing else under /translation/ is
 * redirected.
 */
async function translationAgentRedirect(request, event) {
  const { pathname, search, searchParams } = request.nextUrl;
  const path = pathname.replace(/\/+$/, "");
  let toh = null;
  let query = search;
  let passage = false;
  const page = TOH_PAGE.exec(path);
  if (page) {
    toh = page[1].toLowerCase();
  } else if (WORK_ID_PAGE.test(path)) {
    const param = searchParams.get("toh") || "";
    if (TOH_SLUG.test(param)) toh = param.toLowerCase();
    query = "";
    passage = true;
  }
  if (!toh || !isAiAgent(request)) return null;
  if (passage) {
    const editions = await markdownEditions(event);
    if (!editions || !editions.has(toh)) return null;
  }
  const url = request.nextUrl.clone();
  url.pathname = `/translation/${toh}.md`;
  url.search = query;
  trackAgentRequest(request, event, { file: toh, via: "redirect", outcome: "redirect" });
  const response = NextResponse.redirect(url, 302);
  response.headers.set("Vary", AGENT_VARY);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

const WORK_ID_MD =
  /^\/translation\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/i;

/**
 * /translation/<work id>.md -> 301 to /translation/<toh>.md (query kept), the stored edition. A work id with no
 * edition gets a Markdown 404 here instead of reaching the Reading Room.
 */
async function workIdMarkdownRedirect(request, event) {
  const m = WORK_ID_MD.exec(request.nextUrl.pathname);
  if (!m) return null;
  const toh = await editionForWork(m[1], event);
  trackAgentRequest(request, event, {
    file: toh || "",
    via: "md_url",
    outcome: toh ? "redirect" : "not_found",
  });
  if (!toh) {
    return new NextResponse(NOT_FOUND_MARKDOWN, {
      status: 404,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "public, max-age=60, s-maxage=300",
      },
    });
  }
  const url = request.nextUrl.clone();
  url.pathname = `/translation/${toh}.md`;
  const response = NextResponse.redirect(url, 301);
  response.headers.set("Cache-Control", "public, max-age=86400");
  return response;
}

export async function middleware(request, event) {
  const workRedirect = await workIdMarkdownRedirect(request, event);
  if (workRedirect) return workRedirect;

  const redirect = await translationAgentRedirect(request, event);
  if (redirect) return redirect;

  if (!request.nextUrl.pathname.startsWith("/translation/")) {
    return routeRequest(request, event);
  }
  const response = (await routeRequest(request, event)) || NextResponse.next();
  response.headers.set("Vary", AGENT_VARY);
  return response;
}

async function routeRequest(request, event) {
  const { pathname } = request.nextUrl;

  // Markdown for AI agents: .md addresses, llms.txt, and Accept/user-agent negotiation on page addresses.
  // Runs first, because the proxy step below replaces the visitor's user agent.
  const markdown = markdownRewriteUrl(request);
  if (markdown) {
    const target = markdownFile(request);
    trackAgentRequest(request, event, {
      file: target.file,
      via: !target.negotiated
        ? "md_url"
        : acceptsMarkdown(request)
          ? "accept_header"
          : "user_agent",
    });
    return NextResponse.rewrite(markdown);
  }

  // Agent discovery files (Agent Skills index and skill, AI catalog). Other /.well-known/ paths still go to the Reading Room.
  if (isAgentDiscoveryPath(pathname)) {
    trackAgentRequest(request, event, { file: "discovery", via: "discovery" });
    return agentDiscoveryResponse(pathname);
  }

  if (/^\/(translation|source|pdf|epub)-redirect\//i.test(pathname)) {
    return handleAssetRedirect(request);
  }

  // Translation pages and the home page: same destination as next.config.mjs, plus a Link header for AI agents.
  const page = linkedPage(request);
  if (page) {
    const editions = page.toh ? await markdownEditions(event) : null;
    const headers = new Headers(request.headers);
    if (page.proxyUserAgent) headers.set("user-agent", PROXY_USER_AGENT);
    const response = NextResponse.rewrite(page.url, { request: { headers } });
    response.headers.set("Link", pageLinkHeader(page.toh, editions));
    return response;
  }

  // An agent asking for Markdown on a Webflow page that doesn't exist gets a Markdown 404 instead of the HTML one.
  if (acceptsMarkdown(request) && isBrandProxiedPath(pathname)) {
    return markdownNotFound(request, PROXY_USER_AGENT).then(
      (notFound) => notFound || withProxyUserAgent(request),
    );
  }

  if (isProxiedPath(pathname)) {
    return withProxyUserAgent(request);
  }
}

export const config = {
  matcher: [
    "/",
    "/llms.txt",
    "/llms-full.txt",
    "/translation-redirect/:path*",
    "/source-redirect/:path*",
    "/pdf-redirect/:path*",
    "/epub-redirect/:path*",
    "/_next/:path*",
    "/catalogue/:path*",
    "/frontend/:path*",
    "/images/:path*",
    "/audio/:path*",
    "/translation",
    "/translation/:path*",
    "/canon",
    "/canon/:path*",
    "/curated-collection",
    "/curated-collection/:path*",
    "/reading-room",
    "/reading-room/:path*",
    "/entity/:type/:slug",
    "/api/feedback",
    "/api/og",
    "/api/site-search/:path*",
    "/.well-known/:path*",
    "/:path((?!translation/|canon$|canon/|curated-collection|reading-room|glossary/|public|assets|images|api|sitemap-0.xml|sitemap.xml|sitemap/|_next/|\\.well-known/|translation-redirect/|source-redirect/|pdf-redirect/|epub-redirect/|source/).*)",
  ],
};

