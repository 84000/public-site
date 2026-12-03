/**
 * Markdown for texts that 84000 has catalogued but not yet published.
 *
 * Only published translations have a stored Markdown edition (md/en/<toh>/page.md). Every other text in the catalogue
 * has a Reading Room page that says so, with its titles, status and length. When an AI agent asks for such a text's
 * .md, src/pages/api/md/[...slug].js reads that page and answers with the same information as Markdown, built here.
 * Nothing is stored: the answer always matches the page, and once the translation is published its stored edition
 * is served instead.
 */

const SITE = "https://84000.co";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(value) {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const hex = entity[1] === "x" || entity[1] === "X";
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

// Soft hyphen, zero-width space and byte order mark: line-break hints on the page, not part of the text.
const INVISIBLE = new RegExp("[" + String.fromCharCode(0xad, 0x200b, 0xfeff) + "]", "g");

/** The visible text of an HTML fragment. */
function text(fragment) {
  return decode(
    (fragment || "").replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, ""),
  )
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Regular expression literals only: the production build mangles "\\b" in a RegExp built from a template string.
const TAGS = {
  p: /<p\b[^>]*>([\s\S]*?)<\/p>/g,
  h1: /<h1\b[^>]*>([\s\S]*?)<\/h1>/g,
  h2: /<h2\b[^>]*>([\s\S]*?)<\/h2>/g,
  title: /<title\b[^>]*>([\s\S]*?)<\/title>/g,
};

function allInner(tag, html) {
  return [...html.matchAll(TAGS[tag])].map((m) => m[1]);
}

function inner(tag, html) {
  const all = allInner(tag, html);
  return all.length ? all[0] : "";
}

const UNPUBLISHED = /<section\b[^>]*\baria-labelledby="unpublished-title"[^>]*>([\s\S]*?)<\/section>/;

/**
 * Reads the "not published yet" block of a Reading Room page. Returns null when the page has no such block (a published
 * translation, or a number with no text) or when the block doesn't have the expected parts.
 */
export function readCatalogueEntry(html, pageUrl) {
  const m = UNPUBLISHED.exec(html || "");
  if (!m) return null;
  const block = m[1].replace(/<svg\b[\s\S]*?<\/svg>/g, "");
  const h1 = block.search(/<h1\b/);
  const h2 = block.search(/<h2\b/);
  if (h1 < 0 || h2 < h1) return null;
  const label = text(inner("p", block.slice(0, h1)));
  const title = text(inner("h1", block));
  const heading = text(inner("h2", block));
  if (!/^Toh\s/i.test(label) || !title || !heading) return null;
  const otherTitles = allInner("p", block.slice(h1, h2)).map(text).filter(Boolean);
  const message = text(inner("p", block.slice(h2)));
  const facts = [...block.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/g)]
    .map((f) => [text(f[1]).replace(/:\s*$/, ""), text(f[2])])
    .filter(([name, value]) => name && value);
  const links = [...block.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((a) => {
      try {
        return { label: text(a[2]), url: new URL(decode(a[1]), pageUrl).href };
      } catch {
        return null;
      }
    })
    .filter((link) => link && link.label && /^https?:/.test(link.url));
  const [toh, ...section] = label.split(/\s+·\s+/);
  return {
    toh: toh.trim(),
    section: section.join(" · ").trim(),
    title,
    otherTitles,
    heading,
    message,
    facts,
    links,
  };
}

/** True for a Reading Room page with a published translation on it (it has structured data and a real title). */
export function isPublishedPage(html) {
  const title = text(inner("title", html || ""));
  return /<script\b[^>]*type="application\/ld\+json"/.test(html || "") && !!title && !/^Toh\s+[0-9a-z-]+$/i.test(title);
}

function escape(value) {
  return value.replace(/([\\`*_<>])/g, "\\$1");
}

function linkUrl(url) {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
}

function yamlKey(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** The Markdown answer for a catalogued text, from readCatalogueEntry. */
export function catalogueMarkdown(entry, pageUrl) {
  const front = [
    "---",
    `title: ${JSON.stringify(entry.title)}`,
    `toh: ${JSON.stringify(entry.toh)}`,
  ];
  if (entry.section) front.push(`canon_section: ${JSON.stringify(entry.section)}`);
  if (entry.otherTitles.length) front.push(`other_titles: ${JSON.stringify(entry.otherTitles)}`);
  const seen = new Set(["title", "toh", "canon_section", "other_titles", "url"]);
  for (const [name, value] of entry.facts) {
    const key = yamlKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    front.push(`${key}: ${JSON.stringify(value)}`);
  }
  front.push(`url: ${pageUrl}`, "---", "");

  const line = [entry.toh, entry.section, `Online page: ${pageUrl}`].filter(Boolean);
  const body = [`# ${escape(entry.title)}`, "", escape(line.join(" · ")), ""];
  for (const other of entry.otherTitles) body.push(`*${escape(other)}*`, "");
  body.push(`## ${escape(entry.heading)}`, "");
  if (entry.message) body.push(escape(entry.message), "");
  if (entry.facts.length) {
    for (const [name, value] of entry.facts) body.push(`- **${escape(name)}:** ${escape(value)}`);
    body.push("");
  }
  const links = [
    ...entry.links,
    { label: "Every published translation", url: `${SITE}/llms-full.txt` },
    { label: "Guide to 84000 for AI tools", url: `${SITE}/llms.txt` },
  ];
  for (const link of links) body.push(`- [${escape(link.label)}](${linkUrl(link.url)})`);
  body.push("");
  return front.concat(body).join("\n");
}
