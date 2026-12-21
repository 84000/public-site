/**
 * Counts what AI agents read: every Markdown edition, llms.txt and agent-discovery file served, and every redirect
 * that sends an agent to a Markdown edition, as a PostHog event `agent_content_served`.
 *
 * Agents don't run JavaScript, so the site's PostHog snippet never sees them. This runs in the middleware, on every
 * request, including those Vercel's cache answers (the API route behind the .md addresses is cached for an hour, so
 * counting there would miss most fetches). The event is sent after the response, with event.waitUntil, so agents are
 * never slowed down, and a PostHog failure is ignored.
 *
 * No person profiles are made and no IP address is sent: distinct_id is the agent's name, not a person.
 *
 * Only requests to 84000.co (and www., read.) are counted, so previews and local runs send nothing.
 * AGENT_ANALYTICS=off turns it off; AGENT_ANALYTICS_SAMPLE (0–1, default 1) samples if volume ever needs it.
 */

const POSTHOG_HOST = process.env.POSTHOG_HOST || "https://us.i.posthog.com";
// The project token is public (it is in every page's PostHog snippet).
const POSTHOG_TOKEN =
  process.env.POSTHOG_PROJECT_TOKEN || "phc_eyrjKik6EzA9Z6ezlfVfRUZCvT9Ug4VRddERszvpBV9";
const COUNTED_HOSTS = /^(www\.|read\.)?84000\.co$/i;

/**
 * Known agents, most specific first. purpose:
 *   user_fetch  fetched while a person is asking an assistant a question (the "better answers" signal)
 *   search      an AI search index (pages it may cite later)
 *   training    a crawler collecting training data
 */
const AGENTS = [
  ["ChatGPT-User", "OpenAI", "user_fetch"],
  ["OAI-SearchBot", "OpenAI", "search"],
  ["GPTBot", "OpenAI", "training"],
  ["Claude-User", "Anthropic", "user_fetch"],
  ["Claude-Web", "Anthropic", "user_fetch"],
  ["Claude-SearchBot", "Anthropic", "search"],
  ["ClaudeBot", "Anthropic", "training"],
  ["anthropic-ai", "Anthropic", "training"],
  ["Perplexity-User", "Perplexity", "user_fetch"],
  ["PerplexityBot", "Perplexity", "search"],
  ["Google-NotebookLM", "Google", "user_fetch"],
  ["NotebookLM", "Google", "user_fetch"],
  ["GoogleOther", "Google", "training"],
  ["meta-externalfetcher", "Meta", "user_fetch"],
  ["meta-externalagent", "Meta", "training"],
  ["MistralAI-User", "Mistral", "user_fetch"],
  ["DuckAssistBot", "DuckDuckGo", "user_fetch"],
  ["cohere-training-data-crawler", "Cohere", "training"],
  ["cohere-ai", "Cohere", "user_fetch"],
  ["Amazonbot", "Amazon", "search"],
  ["Applebot", "Apple", "search"],
  ["YouBot", "You.com", "search"],
  ["AIWebIndex", "AIWebIndex", "search"],
  ["Bytespider", "ByteDance", "training"],
  ["CCBot", "Common Crawl", "training"],
  ["AI2Bot", "Allen Institute", "training"],
  ["Diffbot", "Diffbot", "training"],
  ["Timpibot", "Timpi", "training"],
].map(([name, operator, purpose]) => ({
  name,
  operator,
  purpose,
  pattern: new RegExp(name.replace(/[-.]/g, "\\$&"), "i"),
}));

/** Programs people and agents use to fetch pages directly (agent frameworks, scripts, command-line tools). */
const TOOLS =
  /curl|wget|python-requests|python-httpx|aiohttp|node-fetch|axios|undici|got\b|Go-http-client|okhttp|Java\/|libwww-perl|Ruby|PostmanRuntime|HTTPie|Deno|Bun\//i;

/** Cloudflare's verified-bot category (set by a Transform Rule, when present) → purpose. */
const CATEGORY_PURPOSE = {
  "AI Assistant": "user_fetch",
  "AI Search": "search",
  "AI Crawler": "training",
};

/** Name, operator and purpose of the client that sent this request. */
export function classifyAgent(userAgent, verifiedCategory) {
  const ua = userAgent || "";
  for (const a of AGENTS) {
    if (a.pattern.test(ua)) return { agent: a.name, operator: a.operator, purpose: a.purpose };
  }
  if (verifiedCategory && CATEGORY_PURPOSE[verifiedCategory]) {
    return { agent: "Other verified AI bot", operator: "unknown", purpose: CATEGORY_PURPOSE[verifiedCategory] };
  }
  const tool = TOOLS.exec(ua);
  if (tool) return { agent: `Tool: ${tool[0]}`, operator: "unknown", purpose: "tool" };
  if (!ua) return { agent: "No user agent", operator: "unknown", purpose: "unknown" };
  if (/Mozilla\//.test(ua)) return { agent: "Browser", operator: "unknown", purpose: "browser" };
  return { agent: "Other", operator: "unknown", purpose: "unknown" };
}

/** What kind of file a Markdown target (as in markdownFile) is, and its Toh. */
export function describeFile(file) {
  if (!file) return { file_type: "unknown", toh: null };
  if (file === "llms.txt") return { file_type: "llms", toh: null };
  if (file === "llms-full.txt") return { file_type: "llms-full", toh: null };
  if (file === "home") return { file_type: "home", toh: null };
  if (file === "discovery") return { file_type: "discovery", toh: null };
  if (file.startsWith("site/")) return { file_type: "site_page", toh: null };
  const [toh, part] = file.split("/");
  if (!part) return { file_type: "translation", toh };
  if (/^part-/.test(part)) return { file_type: "part", toh, part: Number(part.slice(5)) };
  return { file_type: part, toh }; // full, summary, faq
}

/**
 * Sends one agent_content_served event after the response.
 * details: { file, via: 'md_url' | 'accept_header' | 'user_agent' | 'redirect' | 'discovery', outcome: 'served' |
 * 'redirect' | 'not_found' }
 */
export function trackAgentRequest(request, event, details) {
  try {
    if (process.env.AGENT_ANALYTICS === "off") return;
    const host = request.nextUrl.hostname || "";
    if (!COUNTED_HOSTS.test(host)) return;
    const sample = Number(process.env.AGENT_ANALYTICS_SAMPLE || "1");
    if (sample < 1 && Math.random() >= sample) return;

    const userAgent = request.headers.get("user-agent") || "";
    const verifiedCategory = request.headers.get("x-verified-bot-category") || null;
    const who = classifyAgent(userAgent, verifiedCategory);
    const file = describeFile(details.file || "");
    const body = JSON.stringify({
      api_key: POSTHOG_TOKEN,
      event: "agent_content_served",
      distinct_id: `agent:${who.agent}`,
      timestamp: new Date().toISOString(),
      properties: {
        $process_person_profile: false,
        $geoip_disable: true,
        $current_url: request.nextUrl.href,
        $host: host,
        $pathname: request.nextUrl.pathname,
        app: "public-site",
        agent: who.agent,
        operator: who.operator,
        purpose: who.purpose,
        verified_category: verifiedCategory,
        user_agent: userAgent.slice(0, 300),
        via: details.via,
        outcome: details.outcome || "served",
        file_type: file.file_type,
        toh: file.toh,
        part: file.part ?? null,
        accepts_markdown: /(^|,)\s*text\/markdown/i.test(request.headers.get("accept") || ""),
      },
    });
    const send = fetch(`${POSTHOG_HOST}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }).catch(() => {});
    if (event && typeof event.waitUntil === "function") event.waitUntil(send);
  } catch {
    // Analytics must never break a request.
  }
}
