// Worker entry (`main` in wrangler.jsonc). `assets.run_worker_first` lists the
// paths below; without that, Cloudflare serves index.html for `/` and this
// file never runs. `.assetsignore` keeps it out of the public upload.
//
// Visitors from Bulgaria who open the root pages are sent to /bg/.
// /bg with no trailing slash is sent to /bg/ for every country, so relative
// asset URLs resolve inside that directory. /about and /contact are accepted
// without .html because Pages rewrites the .html URL before the worker sees it.
//
// POST /api/contact emails one fixed inbox. CONTACT_TO and CONTACT_FROM are
// Worker secrets. This file is copied into the public pages repository, so
// neither address is written here. The request cannot choose who receives the mail.

const CONTACT_SUBJECT = "LuxuryForLess.cruises contact";
const CONTACT_ORIGIN = "https://luxuryforless.cruises";
const CONTACT_HOST = "luxuryforless.cruises";
const MAX_BODY = 8192;

export function redirectTarget(pathname, country) {
  if (pathname === "/bg") return "/bg/";
  if (country !== "BG") return null;
  if (pathname === "/" || pathname === "/index.html") return "/bg/";
  if (pathname === "/about" || pathname === "/about.html") return "/bg/about.html";
  if (pathname === "/contact" || pathname === "/contact.html") return "/bg/contact.html";
  return null;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function hasControls(value) {
  return /[\u0000-\u001F\u007F]/.test(value);
}

function messageHasControls(value) {
  return /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/.test(value);
}

function validEmail(value) {
  if (!value || value.length > 254 || hasControls(value) || /[\s<>()"',;:\\]/.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!local || !domain.includes(".") || local.includes("..") || domain.includes("..")) return false;
  if (local.startsWith(".") || local.endsWith(".") || domain.startsWith(".") || domain.endsWith(".")) return false;
  if (!/^[A-Za-z0-9._%+-]+$/.test(local) || !/^[A-Za-z0-9.-]+$/.test(domain)) return false;
  return domain.split(".").every((label) => label.length > 0 && label.length <= 63);
}

export function contactMail(fields, to, from) {
  return {
    to,
    from,
    replyTo: fields.email,
    subject: CONTACT_SUBJECT,
    text: `Name: ${fields.name}\nEmail: ${fields.email}\n\n${fields.message}`,
    html: `<p><strong>Name:</strong> ${escapeHtml(fields.name)}</p>`
      + `<p><strong>Email:</strong> ${escapeHtml(fields.email)}</p>`
      + `<pre>${escapeHtml(fields.message)}</pre>`,
  };
}

export async function verifyTurnstile(token, ip, secret, fetchImpl = fetch) {
  if (!token || !secret) return false;
  const response = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ secret, response: token, remoteip: ip || "" }),
  });
  if (!response.ok) return false;
  let result;
  try {
    result = await response.json();
  } catch {
    return false;
  }
  return result.success === true && result.action === "contact" && result.hostname === CONTACT_HOST;
}

function contactRedirect(request, nextPath, flag) {
  const path = nextPath === "/contact.html" || nextPath === "/bg/contact.html" ? nextPath : "/contact.html";
  const url = new URL(path, request.url);
  url.search = flag === "sent" ? "sent=1" : "error=1";
  return new Response(null, {
    status: 303,
    headers: {
      Location: url.toString(),
      "Cache-Control": "private, no-store",
    },
  });
}

async function allowContact(ip, env, limit) {
  const key = ip || "unknown";
  if (limit) return (await limit(key)) && (await limit("contact"));
  if (!env.CONTACT_IP_LIMIT || !env.CONTACT_GLOBAL_LIMIT) return false;
  const perIp = await env.CONTACT_IP_LIMIT.limit({ key });
  if (!perIp.success) return false;
  const overall = await env.CONTACT_GLOBAL_LIMIT.limit({ key: "contact" });
  return overall.success === true;
}

function contactValues(params) {
  const name = (params.get("name") || "").trim();
  const email = (params.get("email") || "").trim();
  const message = (params.get("message") || "").trim();
  if (!name || name.length > 80 || hasControls(name)) return null;
  if (!validEmail(email)) return null;
  if (!message || message.length > 2000 || messageHasControls(message)) return null;
  return { name, email, message };
}

function turnstileAccepted(result) {
  return result === true
    || (result && result.success === true && result.action === "contact" && result.hostname === CONTACT_HOST);
}

export async function handleContact(request, env, deps = {}) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (request.headers.get("Origin") !== CONTACT_ORIGIN) return contactRedirect(request, "", "error");
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) return contactRedirect(request, "", "error");
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY) return contactRedirect(request, "", "error");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY) return contactRedirect(request, "", "error");

  const params = new URLSearchParams(raw);
  const nextPath = params.get("next");
  if (!(await allowContact(request.headers.get("CF-Connecting-IP"), env, deps.limit))) {
    return contactRedirect(request, nextPath, "error");
  }
  if ((params.get("website") || "").trim()) return contactRedirect(request, nextPath, "sent");

  const fields = contactValues(params);
  if (!fields) return contactRedirect(request, nextPath, "error");

  const token = (params.get("cf-turnstile-response") || "").trim();
  if (!token) return contactRedirect(request, nextPath, "error");
  const verified = deps.verify
    ? await deps.verify(token, request.headers.get("CF-Connecting-IP"), env.TURNSTILE_SECRET)
    : await verifyTurnstile(token, request.headers.get("CF-Connecting-IP"), env.TURNSTILE_SECRET);
  if (!turnstileAccepted(verified)) return contactRedirect(request, nextPath, "error");
  if (!validEmail(env.CONTACT_TO || "") || !validEmail(env.CONTACT_FROM || "")) {
    return contactRedirect(request, nextPath, "error");
  }

  const message = contactMail(fields, env.CONTACT_TO, env.CONTACT_FROM);
  try {
    const send = deps.send || ((mail) => env.EMAIL.send(mail));
    await send(message);
  } catch (error) {
    const code = error && error.code;
    console.error(code ? `contact send failed ${code}` : "contact send failed");
    return contactRedirect(request, nextPath, "error");
  }
  return contactRedirect(request, nextPath, "sent");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/contact") return handleContact(request, env);

    const country = request.cf && request.cf.country;
    const target = redirectTarget(url.pathname, country);
    if (!target) return env.ASSETS.fetch(request);

    const destination = new URL(target + url.search, url.origin);
    return new Response(null, {
      status: 302,
      headers: {
        Location: destination.toString(),
        "Cache-Control": "private, no-store",
      },
    });
  },
};
