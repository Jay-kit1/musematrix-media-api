const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const crypto = require("crypto");
const { Transform, pipeline } = require("stream");
const { pipeline: pipelineAsync } = require("stream/promises");
const { mergedFile, prepareMergedFile, getMergedPreparation } = require("./lib/merge-media.js");
const { getYtDlpCommand, checkMediaTools } = require("./lib/media-tools.js");
const { waitWithin, chooseFallback, hasCompleteVideo } = require("./lib/extraction-budget.js");
const { execFile } = require("child_process");
const { extractPublicPlatform } = require("./lib/public-platforms.js");
const {getDouyinShareItemFromHtml,buildDouyinShareResult}=require("./lib/douyin-share.cjs");
const {extractDouyinFeed}=require("./lib/douyin-feed.cjs");
const {extractXiaohongshu}=require("./lib/xiaohongshu.cjs");
const { validateYouTubeMedia } = require("./lib/youtube-media.js");


const publicDir = path.join(__dirname, "public");
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const maxJsonBodySize = 1024 * 32;
const maxMetadataBytes = 1024 * 256;
const maxRemoteJsonBytes = 1024 * 1024 * 2;
const defaultMaxDownloadBytes = 1024 * 1024 * 1024 * 2;
const maxDownloadBytes = resolveDownloadLimit(process.env.MAX_DOWNLOAD_BYTES);
const maxProxyDownloadBytes = resolveProxyDownloadLimit(process.env.MAX_PROXY_DOWNLOAD_BYTES);
const extractorTimeoutMs = Number(process.env.EXTRACTOR_TIMEOUT_MS || 45000);
const parseBudgetMs = 36000;
const downloadTimeoutMs = Number(process.env.DOWNLOAD_TIMEOUT_MS || 30000);
const parseCacheTtlMs = Number(process.env.PARSE_CACHE_TTL_MS || 90000);
const corsOrigin = process.env.CORS_ORIGIN || "*";
const exposeErrorDetails = process.env.EXPOSE_ERROR_DETAILS === "true";
const snapAnyClientSigningKey = process.env.SNAPANY_CLIENT_SIGNING_KEY || "a5wU-SVyy5gXIyMbPQIfIz7UP7rCBp76U8Z8i-FtDMU";
const browserUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
let runtimeCookiePath = "";
const parseCache = new Map();
const parseInFlight = new Map();
let mediaToolsReady = false;
let draining = false;

function resolveDownloadLimit(rawValue) {
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : defaultMaxDownloadBytes;
}

function exceedsDownloadLimit(byteCount, limit = maxDownloadBytes) {
  return Number(byteCount) > limit;
}

function resolveProxyDownloadLimit(rawValue) {
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(Math.floor(parsed), maxDownloadBytes)
    : 1024 * 1024 * 100;
}

function shouldRedirectLargeDownload(byteCount, limit = maxProxyDownloadBytes) {
  return Number(byteCount) > limit;
}

function isValidRangeHeader(value) {
  if (!value) return true;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : null;
  if ([start, end].some(n => n !== null && !Number.isSafeInteger(n))) return false;
  return start === null ? end > 0 : end === null || end >= start;
}

function getRemoteTotalBytes(headers = {}) {
  const contentRange = String(headers["content-range"] || "");
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  if (rangeMatch) return Number(rangeMatch[1]);
  return Number(headers["content-length"] || 0);
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon"
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(message);
}

function applySecurityHeaders(res) {
  res.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

function applyCors(req, res) {
  const origin = req.headers.origin || "";
  const allowedOrigins = corsOrigin.split(",").map((value) => value.trim()).filter(Boolean);
  const allowOrigin = corsOrigin === "*"
    ? "*"
    : (allowedOrigins.includes(origin) ? origin : allowedOrigins[0] || "");

  if (allowOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Range,If-Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition,Content-Type,Content-Range,Accept-Ranges,ETag,Last-Modified");
  res.setHeader("Vary", "Origin");
}

function parseHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new Error("URL 必须是字符串");
  }

  const urlMatch = rawUrl.match(/https?:\/\/[^\s，。"'<>]+/i);
  const trimmed = (urlMatch ? urlMatch[0] : rawUrl)
    .trim()
    .replace(/[),，。；;！!？?]+$/u, "");
  if (!trimmed || trimmed.length > 2048) {
    throw new Error("URL 为空或过长");
  }

  const parsed = new URL(trimmed);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("仅支持 http 或 https 链接");
  }

  if (parsed.username || parsed.password) throw new TypeError("URL 不允许包含凭据");
  parsed.hash = "";
  return parsed;
}

function isPrivateIp(address) {
  if (!address) return true;
  if (net.isIP(address) === 4) {
    const parts = address.split(".").map(Number);
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
      (parts[0] === 192 && parts[1] === 0) ||
      (parts[0] === 192 && parts[1] === 88 && parts[2] === 99) ||
      (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) ||
      (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
      (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
      (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) ||
      parts[0] === 0 ||
      parts[0] >= 224
    );
  }

  if (net.isIP(address) === 6) {
    const normalized = new URL(`http://[${address.split("%")[0]}]/`).hostname.slice(1, -1).toLowerCase();
    const firstHextet = Number.parseInt(normalized.split(":")[0] || "0", 16);
    return (
      (firstHextet & 0xe000) !== 0x2000 ||
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("::ffff:") ||
      normalized.startsWith("64:ff9b:") ||
      normalized.startsWith("2002:") ||
      normalized.startsWith("2001:0:") ||
      normalized.startsWith("2001::") ||
      normalized.startsWith("2001:db8:") ||
      (firstHextet & 0xfe00) === 0xfc00 ||
      (firstHextet & 0xffc0) === 0xfe80 ||
      (firstHextet & 0xffc0) === 0xfec0 ||
      (firstHextet & 0xff00) === 0xff00
    );
  }

  return true;
}

async function assertPublicUrl(parsed) {
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("不允许代理本机、内网或保留地址");
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error("不允许代理本机、内网或保留地址");
    return { address: hostname, family: net.isIP(hostname) };
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records.length || records.some((record) => isPrivateIp(record.address))) {
    throw new Error("不允许代理本机、内网或保留地址");
  }
  return records[0];
}

function createPinnedLookup(resolved) {
  const pinned = {
    address: resolved.address,
    family: resolved.family
  };

  return (_hostname, options, callback) => {
    const wantsAll = Boolean(options && typeof options === "object" && options.all);
    callback(null, wantsAll ? [pinned] : pinned.address, wantsAll ? undefined : pinned.family);
  };
}

function isSameOrSubdomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function getExtension(pathname) {
  const ext = path.extname(pathname || "").replace(".", "").toLowerCase();
  return ext;
}

function getMediaKind(ext) {
  const image = new Set(["jpg", "jpeg", "png", "webp", "gif", "avif"]);
  const audio = new Set(["mp3", "m4a", "wav", "aac", "ogg", "flac"]);
  const video = new Set(["mp4", "webm", "mov", "m4v", "mkv"]);

  if (image.has(ext)) return "图片";
  if (audio.has(ext)) return "音频";
  if (video.has(ext)) return "视频";
  return "网页";
}

function getCookieFilePath() {
  if (!runtimeCookiePath) {
    const inlineCookies = process.env.YTDLP_COOKIES_TEXT || "";
    const encodedCookies = process.env.YTDLP_COOKIES_B64 || "";
    if (inlineCookies || encodedCookies) {
      try {
        const contents = inlineCookies || Buffer.from(encodedCookies, "base64").toString("utf8");
        if (contents.trim()) {
          runtimeCookiePath = path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "musematrix-ytdlp-cookies.txt");
          fs.writeFileSync(runtimeCookiePath, contents.endsWith("\n") ? contents : `${contents}\n`, { mode: 0o600 });
        }
      } catch {
        runtimeCookiePath = "";
      }
    }
  }

  const candidates = [
    process.env.YTDLP_COOKIES,
    runtimeCookiePath,
    path.join(__dirname, ".cookies.txt"),
    path.join(__dirname, "cookies.txt")
  ].filter(Boolean);

  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }) || "";
}

function getProxyHeadersForHost(hostname) {
  const host = hostname.toLowerCase();
  const headers = {
    "User-Agent": browserUserAgent,
    "Accept": "*/*"
  };

  if (host.includes("bilivideo.com") || host.includes("bilivideo.cn") || host.includes("mountaintoys.cn") || host.includes("hdslb.com") || /^upos-hz-mirrorakam\.akamaized\.net(?:\/|$)/.test(host)) {
    headers["Referer"] = "https://www.bilibili.com/";
    headers["Origin"] = "https://www.bilibili.com";
  } else if (host.includes("tiktok") || host.includes("muscdn.com")) {
    headers["Referer"] = "https://www.tiktok.com/";
    headers["Origin"] = "https://www.tiktok.com";
  } else if (
    host.includes("douyin") ||
    host.includes("amemv.com") ||
    host.includes("365yg.com") ||
    host.includes("douyinvod.com") ||
    host.includes("pstatp.com") ||
    host.includes("byteoversea.com") ||
    host.includes("bytedance") ||
    host.includes("bytecdn") ||
    host.includes("snssdk.com") ||
    host.includes("ixigua.com") ||
    host.includes("zjcdn.com") ||
    host.includes("idouyinvod.com") ||
    host.includes("volcsirius") ||
    host.includes("dyvideotape.com")
  ) {
    headers["Referer"] = "https://www.douyin.com/";
    headers["Origin"] = "https://www.douyin.com";
  } else if (host.includes("googlevideo.com") || host.includes("ytimg.com")) {
    headers["Referer"] = "https://www.youtube.com/";
    headers["Origin"] = "https://www.youtube.com";
  } else if (host.includes("kwimgs.com") || host.includes("kwaicdn.com")) {
    headers["Referer"] = "https://www.kuaishou.com/";
    headers["Origin"] = "https://www.kuaishou.com";
  } else if (host.includes("weibocdn.com") || host.includes("sinaimg.cn")) {
    headers["Referer"] = "https://weibo.com/";
    headers["Origin"] = "https://weibo.com";
  }

  return headers;
}

function explainExtractorError(errorText) {
  const text = String(errorText || "");
  if (!text) return "";
  if (/Fresh cookies|cookies are needed|login|sign in|not logged in/i.test(text)) {
    return "该链接需要 Cookie 或登录态。可在项目根目录放置 .cookies.txt 后重试。";
  }
  if (/Video unavailable|deleted|geo-restricted|region|not available/i.test(text)) {
    return "该视频不可用、已删除或存在地区限制。";
  }
  if (/HTTP Error 412|Precondition Failed|forbidden|403/i.test(text)) {
    return "目标平台触发风控或请求条件限制。可以尝试 Cookie、换网络或稍后再试。";
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(text)) {
    return "目标站请求超时或网络连接不稳定。";
  }
  return "提取器没有拿到可用媒体，可能是平台风控、私密内容或链接已失效。";
}

async function requestUrl(targetUrl, options = {}) {
  const parsed = parseHttpUrl(targetUrl);
  const limit = options.limit || maxMetadataBytes;
  const timeout = options.timeout || 10000;
  const deadlineAt = options.deadlineAt || Date.now() + timeout;
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error("请求目标网站超过总时限");
  const timeoutSignal = AbortSignal.timeout(remaining);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const resolved = await waitWithin(() => assertPublicUrl(parsed), signal);
  signal.throwIfAborted();
  const method = options.method || "GET";
  const requestBody = typeof options.body === "string" || Buffer.isBuffer(options.body)
    ? options.body
    : "";
  const redirectCount = options.redirectCount || 0;
  const headers = {
    "User-Agent": browserUserAgent,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    ...(options.headers || {})
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const hardTimeout = Math.max(1, deadlineAt - Date.now());
    const timer = setTimeout(() => {
      if (req) req.destroy();
      finishReject(new Error("请求目标网站超过总时限"));
    }, hardTimeout);
    timer.unref?.();

    function finishResolve(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }

    function finishReject(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    }

    const client = parsed.protocol === "https:" ? https : http;
    req = client.request(parsed, {
      method,
      timeout: Math.min(timeout, hardTimeout),
      signal,
      headers,
      lookup: createPinnedLookup(resolved)
    }, (remoteRes) => {
      const location = remoteRes.headers.location;
      if ([301, 302, 303, 307, 308].includes(remoteRes.statusCode) && location && redirectCount < 4 && options.followRedirects !== false) {
        remoteRes.resume();
        const nextUrl = new URL(location, parsed).toString();
        requestUrl(nextUrl, {
          ...options,
          deadlineAt,
          redirectCount: redirectCount + 1
        }).then(finishResolve, finishReject);
        return;
      }

      if (method === "HEAD") {
        remoteRes.resume();
        finishResolve({
          finalUrl: parsed.toString(),
          statusCode: remoteRes.statusCode,
          headers: remoteRes.headers,
          body: ""
        });
        return;
      }

      const chunks = [];
      let received = 0;
      const response = (truncated = false) => {
        const bytes = Buffer.concat(chunks);
        return {
          finalUrl: parsed.href,
          statusCode: remoteRes.statusCode,
          headers: remoteRes.headers,
          body: options.binary ? "" : bytes.toString("utf8"),
          ...(options.binary ? { bodyBytes: bytes } : {}),
          ...(truncated ? { truncated: true } : {})
        };
      };
      remoteRes.on("data", (chunk) => {
        if (settled) return;
        const remaining = limit - received;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        received += chunk.length;
        if (received > limit) {
          finishResolve(response(true));
          remoteRes.destroy();
        }
      });
      remoteRes.on("end", () => finishResolve(response()));
      remoteRes.on("error", finishReject);
    });

    req.on("timeout", () => req.destroy(new Error("请求目标网站超时")));
    req.on("error", finishReject);
    req.end(requestBody);
  });
}

function pickMeta(html, patterns) {
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match && match[1]) {
      return decodeHtml(match[1].trim());
    }
  }
  return "";
}

function decodeHtml(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'");
}

function absoluteUrl(value, baseUrl) {
  if (!value) return "";
  try {
    const resolved = new URL(value, baseUrl);
    return ["http:", "https:"].includes(resolved.protocol) ? resolved.toString() : "";
  } catch {
    return "";
  }
}

async function fetchPageDetails(cleanUrl, request = requestUrl) {
  try {
    const response = await request(cleanUrl);
    const contentType = String(response.headers["content-type"] || "");
    const html = response.body || "";

    if (!contentType.includes("html") || !html) {
      return { contentType };
    }

    const title = pickMeta(html, [
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["'][^>]*>/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["'][^>]*>/i,
      /<title[^>]*>([\s\S]*?)<\/title>/i
    ]);
    const description = pickMeta(html, [
      /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["'][^>]*>/i,
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["'][^>]*>/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["'][^>]*>/i
    ]);
    const image = pickMeta(html, [
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["'][^>]*>/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["'][^>]*>/i
    ]);
    const favicon = pickMeta(html, [
      /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>/i,
      /<link[^>]+href=["']([^"']+)["'][^>]+rel=["'][^"']*icon[^"']*["'][^>]*>/i
    ]);

    return {
      contentType,
      title,
      description,
      thumbnail: absoluteUrl(image, response.finalUrl || cleanUrl),
      favicon: absoluteUrl(favicon, response.finalUrl || cleanUrl)
    };
  } catch (err) {
    return { error: err.message };
  }
}

function buildYtDlpArgs(cleanUrl) {
  const cookieFile = getCookieFilePath();
  const args = [
    "--ignore-config",
    "--dump-single-json",
    "--no-playlist",
    "--use-extractors", "default,-generic",
    "--no-warnings",
    "--skip-download",
    "--retries", "1",
    "--extractor-retries", "1",
    "--socket-timeout", "10",
    "--js-runtimes", `node:${process.execPath}`,
    "--user-agent", browserUserAgent,
    cleanUrl
  ];
  if (cookieFile) {
    args.splice(args.length - 1, 0, "--cookies", cookieFile);
  }
  if (process.env.YTDLP_COOKIES_FROM_BROWSER) {
    args.splice(args.length - 1, 0, "--cookies-from-browser", process.env.YTDLP_COOKIES_FROM_BROWSER);
  }
  return args;
}

function runJsonCommand(executable, args, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = execFile(executable, args, {
        maxBuffer: 1024 * 1024 * 12,
        signal,
        killSignal: "SIGKILL"
      }, (err, stdout, stderr) => {
        if (err || !stdout) {
          const detail = String(stderr || (err && err.message) || "提取器没有返回内容").trim().slice(-4000);
          finish({
            error: detail || "提取器没有返回内容",
            errorCode: "extractor_failed",
            extractor: "yt-dlp"
          });
          return;
        }

        try {
          finish(JSON.parse(stdout));
        } catch (parseErr) {
          finish({
            error: parseErr.message,
            errorCode: "invalid_extractor_json",
            extractor: "yt-dlp"
          });
        }
      });
    } catch (err) {
      finish({
        error: err.message,
        errorCode: "extractor_start_failed",
        extractor: "yt-dlp"
      });
      return;
    }

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        error: `yt-dlp 超过 ${timeoutMs}ms 未完成，已强制终止`,
        errorCode: "extractor_timeout",
        extractor: "yt-dlp"
      });
    }, timeoutMs);
    timer.unref?.();
  });
}

function runYtDlp(cleanUrl, signal) {
  const ytdlp = getYtDlpCommand();
  if (!ytdlp) {
    return Promise.resolve(null);
  }

  return runJsonCommand(ytdlp.executable, [...ytdlp.args, ...buildYtDlpArgs(cleanUrl)], extractorTimeoutMs, signal);
}

function extractBilibiliId(cleanUrl) {
  const parsed = parseHttpUrl(cleanUrl);
  const bvidMatch = parsed.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/);
  if (bvidMatch) return { bvid: bvidMatch[1] };
  const aidMatch = parsed.pathname.match(/\/video\/av(\d+)/i);
  if (aidMatch) return { aid: aidMatch[1] };
  return null;
}

function extractDouyinAwemeId(cleanUrl, extractorInfo = {}) {
  if (extractorInfo && /^\d{10,}$/.test(String(extractorInfo.id || ""))) {
    return String(extractorInfo.id);
  }

  const errorText = String(extractorInfo && extractorInfo.error ? extractorInfo.error : "");
  const errorMatch = errorText.match(/\[Douyin\]\s+(\d{10,})\b/) || errorText.match(/\baweme[_-]?id[=:]\s*(\d{10,})\b/i);
  if (errorMatch) return errorMatch[1];

  const candidates = [cleanUrl, extractorInfo && extractorInfo.webpage_url].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const parsed = parseHttpUrl(candidate);
      const match = parsed.pathname.match(/\/(?:video|note|share\/video)\/(\d{10,})/);
      if (match) return match[1];
    } catch {
      // Ignore non-URL values and continue with the next candidate.
    }
  }

  return "";
}

async function fetchJson(targetUrl, headers = {}, request = requestUrl) {
  const response = await request(targetUrl, {
    limit: maxRemoteJsonBytes,
    headers: {
      "Accept": "application/json,text/plain,*/*",
      ...headers
    }
  });
  if (response.statusCode < 200 || response.statusCode >= 300 || response.truncated) {
    throw new Error("目标接口未返回完整 JSON");
  }
  return JSON.parse(response.body || "{}");
}

function firstUrlFromUrlList(resource) {
  if (!resource) return "";
  if (typeof resource === "string") {
    return /^https?:\/\//.test(resource) ? resource : "";
  }
  if (Array.isArray(resource.url_list)) {
    const url = resource.url_list.find((value) => typeof value === "string" && /^https?:\/\//.test(value));
    if (url) return url;
  }
  if (typeof resource.uri === "string" && /^https?:\/\//.test(resource.uri)) {
    return resource.uri;
  }
  return "";
}

function isDouyinLikeUrl(cleanUrl) {
  try {
    const host = parseHttpUrl(cleanUrl).hostname.toLowerCase();
    return host.includes("douyin.com") || host.includes("iesdouyin.com") || host.includes("amemv.com");
  } catch {
    return false;
  }
}

function isTikTokLikeUrl(cleanUrl) {
  try {
    const host = parseHttpUrl(cleanUrl).hostname.toLowerCase();
    return host === "tiktok.com" || host.endsWith(".tiktok.com");
  } catch {
    return false;
  }
}

function getDouyinShareCandidates(cleanUrl, extractorInfo = {}) {
  const awemeId = extractDouyinAwemeId(cleanUrl, extractorInfo);
  const candidates = awemeId
    ? [`https://www.douyin.com/share/video/${awemeId}/`, `https://www.iesdouyin.com/share/video/${awemeId}/`]
    : [cleanUrl];
  return [...new Set(candidates)];
}

function buildSnapAnyHeaders(cleanUrl, locale = "en", timestamp = Date.now()) {
  const timestampText = String(timestamp);
  return {
    "Accept": "application/json",
    "Accept-Language": locale,
    "Content-Type": "application/json",
    "G-Timezone": "Asia/Shanghai",
    "G-Timestamp": timestampText,
    "G-Footer": crypto
      .createHmac("sha256", snapAnyClientSigningKey)
      .update(`${cleanUrl}${locale}${timestampText}`)
      .digest("hex"),
    "Origin": "https://snapany.com",
    "Referer": "https://snapany.com/",
    "X-No-Error-Toast": "1"
  };
}

function isDirectResourceUrl(value) {
  try {
    const url = parseHttpUrl(value);
    return !/\.(?:m3u8|mpd)(?:$|[?#])/i.test(url.href);
  } catch { return false; }
}

function buildSnapAnyResult(apiResponse, cleanUrl, platform, sourceDetail) {
  const medias = Array.isArray(apiResponse?.medias) ? apiResponse.medias : [];
  const items = [];
  const seen = new Set();
  const push = (url, type, label, ext, headers, quality = '', mediaMode = '') => {
    if (!isDirectResourceUrl(url) || seen.has(url)) return;
    seen.add(url);
    items.push({label, quality: quality || ext.toUpperCase(), type, action:'open', url,
      ext, headers, mediaMode});
  };
  for (const media of medias) {
    if (!media || !['video','audio','image'].includes(media.media_type)) continue;
    const headers = { ...getProxyHeadersForHost(String(media.resource_url || '')) };
    // Only replay resource headers, never arbitrary cookies or auth data.
    for (const name of ['User-Agent', 'Referer', 'Origin']) {
      if (typeof media.headers?.[name] === 'string') headers[name] = media.headers[name];
    }
    if (media.media_type === 'video') {
      push(media.resource_url, '视频', platform.name === '哔哩哔哩' ? '完整视频 MP4（含声音）' : 'MP4 视频', 'mp4', headers, 'MP4', 'combined');
    } else if (media.media_type === 'audio') {
      push(media.resource_url,'音频','原声音频','m4a',headers);
    } else push(media.resource_url,'图片','图片资源','jpg',headers);
    for (const variant of Array.isArray(media.variants) ? media.variants : []) {
      const quality = String(variant.quality_label || variant.quality || '');
      if (isDirectResourceUrl(variant.video_url) && isDirectResourceUrl(variant.audio_url) && ['m4a','mp4'].includes(variant.audio_ext || 'm4a')) {
        items.push({label:`完整视频 MP4（含声音） ${quality}`,quality,type:'视频',action:'open',url:variant.video_url,audioUrl:variant.audio_url,ext:'mp4',mediaMode:'combined',headers});
      }
      push(variant.video_url, '视频', `${variant.audio_url ? '仅视频' : '视频'} ${quality}`.trim(), variant.video_ext || 'mp4', headers, quality, variant.audio_url ? 'video-only' : 'combined');
      push(variant.audio_url, '音频', '仅音频 M4A', variant.audio_ext || 'm4a', headers, 'Audio', 'audio-only');
    }
  }
  if (!items.length) return null;
  const previewUrl = medias.find(m => isDirectResourceUrl(m?.preview_url))?.preview_url || '';
  if (previewUrl && !seen.has(previewUrl)) items.push({label:'封面图片',quality:'Cover',type:'图片',action:'open',url:previewUrl,ext:'jpg'});
  const title = apiResponse.title || apiResponse.text || `${platform.name}作品`;
  return {url:cleanUrl,platform,success:true,title:`${title} · 媒体已提取`,
    note:'已取得可保存资源；仅视频、仅音频已分别标注。',
    sourceDetail:{...sourceDetail,extractor:'snapany-fallback',title,awemeId:apiResponse.id || '',thumbnail:previewUrl},items:items.slice(0,20)};
}

async function extractSnapAny(cleanUrl, platform, sourceDetail, request = requestUrl) {
  if (platform.name === '通用网页') return null;
  const body = JSON.stringify({link:cleanUrl});
  const response = await request('https://api.snapany.com/v1/extract/post', {
    method:'POST',body,limit:maxRemoteJsonBytes,timeout:20000,
    headers:{...buildSnapAnyHeaders(cleanUrl),'Content-Length':Buffer.byteLength(body)}
  });
  if (response.statusCode < 200 || response.statusCode >= 300 || response.truncated) return null;
  return buildSnapAnyResult(JSON.parse(response.body || '{}'),cleanUrl,platform,sourceDetail);
}

function buildTikwmResult(apiResponse, cleanUrl, platform, sourceDetail) {
  const data = apiResponse && apiResponse.code === 0 ? apiResponse.data : null;
  if (!data) return null;

  const videoUrl = data.hdplay || data.play || data.wmplay || "";
  if (!/^https?:\/\//.test(videoUrl)) return null;

  const commonHeaders = {
    "User-Agent": browserUserAgent,
    "Referer": cleanUrl,
    "Origin": "https://www.tiktok.com"
  };
  const items = [];
  if (/^https?:\/\//.test(data.cover || "")) {
    items.push({
      label: "封面图片",
      quality: "Cover",
      type: "图片",
      action: "open",
      url: data.cover,
      ext: "jpg",
      headers: commonHeaders
    });
  }
  items.push({
    label: data.hdplay ? "TikTok HD MP4 视频" : "TikTok MP4 视频",
    quality: data.hdplay ? "HD" : "MP4",
    type: "视频",
    action: "open",
    url: videoUrl,
    ext: "mp4",
    size: Number(data.size || data.hd_size || 0),
    mediaMode: "combined",
    headers: commonHeaders
  });
  if (/^https?:\/\//.test(data.music || "")) {
    items.push({
      label: `MP3 音频 ${data.music_info && data.music_info.title ? data.music_info.title : "TikTok 原声"}`,
      quality: "Original Sound",
      type: "音频",
      action: "open",
      url: data.music,
      ext: "mp3",
      size: Number(data.music_info && data.music_info.size ? data.music_info.size : 0),
      headers: commonHeaders
    });
  }

  return {
    url: cleanUrl,
    platform,
    title: `${data.title || "TikTok 视频"} · 媒体已提取`,
    note: "TikTok 主提取器受限时，已通过专用冗余通道提取视频和可用原声音频。",
    sourceDetail: {
      ...sourceDetail,
      extractor: "tikwm-fallback",
      title: data.title || "",
      author: data.author && (data.author.nickname || data.author.unique_id) ?
        (data.author.nickname || data.author.unique_id) : "",
      duration: Number(data.duration || 0),
      thumbnail: data.cover || ""
    },
    items
  };
}

async function extractTikwm(cleanUrl, platform, sourceDetail, request = requestUrl) {
  if (!isTikTokLikeUrl(cleanUrl)) return null;
  const endpoint = `https://www.tikwm.com/api/?url=${encodeURIComponent(cleanUrl)}&hd=1`;
  const data = await fetchJson(endpoint, {
    "User-Agent": browserUserAgent,
    "Accept": "application/json,text/plain,*/*",
    "Referer": "https://www.tikwm.com/"
  }, request);
  return buildTikwmResult(data, cleanUrl, platform, sourceDetail);
}

function mergeTikTokFallback(result, fallback) {
  if (!result || !fallback || !Array.isArray(result.items) || !Array.isArray(fallback.items)) return result;
  const fallbackMedia = fallback.items.filter((item) => item.type === "视频" || item.type === "音频");
  const fallbackUrls = new Set(fallbackMedia.map((item) => item.url));
  const primaryCover = result.items.find((item) => item.type === "图片");
  const primaryMedia = result.items.filter((item) =>
    item !== primaryCover && !fallbackUrls.has(item.url)
  );
  const merged = [primaryCover, ...fallbackMedia, ...primaryMedia].filter(Boolean);
  return {
    ...result,
    note: merged.some((item) => item.type === "音频")
      ? "已通过主提取器获取视频，并通过 TikTok 冗余通道补充可用原声音频。"
      : result.note,
    sourceDetail: {
      ...result.sourceDetail,
      tiktokFallback: "tikwm"
    },
    items: merged.slice(0, 12)
  };
}

async function extractDouyinShareHtml(cleanUrl, platform, sourceDetail, extractorInfo = {}, request = requestUrl) {
  if (!isDouyinLikeUrl(cleanUrl)) return null;

  for (const candidate of getDouyinShareCandidates(cleanUrl, extractorInfo)) {
    try {
      const response = await request(candidate, {
        limit: maxRemoteJsonBytes,
        timeout: 15000,
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9",
          "Referer": "https://www.douyin.com/"
        }
      });
      const item = getDouyinShareItemFromHtml(response.body || "");
      const result = buildDouyinShareResult(item, cleanUrl, response.finalUrl || candidate, platform, sourceDetail);
      if (result) return result;
    } catch {
      // Try the next public share-page form before falling back to yt-dlp.
    }
  }
  return null;
}

function buildDouyinMusicItem(detail, referer) {
  const music = detail && detail.aweme_detail && detail.aweme_detail.music;
  const audioUrl = firstUrlFromUrlList(music && music.play_url);
  if (!audioUrl) return null;

  const title = music.title || music.author || "抖音原声音频";
  return {
    label: `MP3 音频 ${title}`.trim(),
    quality: "Original Sound",
    type: "音频",
    action: "open",
    url: audioUrl,
    ext: "mp3",
    size: 0,
    formatId: music.mid || music.id_str || "",
    codec: "mp3",
    headers: {
      "User-Agent": browserUserAgent,
      "Referer": referer || "https://www.douyin.com/",
      "Origin": "https://www.douyin.com"
    }
  };
}

async function extractDouyinMusic(cleanUrl, extractorInfo = {}, request = requestUrl) {
  const awemeId = extractDouyinAwemeId(cleanUrl, extractorInfo);
  if (!awemeId) return null;

  const referer = `https://www.douyin.com/video/${awemeId}`;
  const detailUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${encodeURIComponent(awemeId)}&aid=6383&device_platform=webapp&channel=channel_pc_web`;
  const detail = await fetchJson(detailUrl, {
    "User-Agent": browserUserAgent,
    "Referer": referer,
    "Accept": "application/json,text/plain,*/*"
  }, request);

  if (detail.status_code !== 0 || !detail.aweme_detail) {
    return null;
  }

  return buildDouyinMusicItem(detail, referer);
}

async function addPlatformExtraItems(result, cleanUrl, platform, extractorInfo = {}, request = requestUrl) {
  if (!result || !Array.isArray(result.items)) return result;

  if (
    platform.name === "抖音 / TikTok" &&
    isDouyinLikeUrl(cleanUrl) &&
    !result.items.some((item) => item.type === "音频")
  ) {
    const musicItem = await extractDouyinMusic(cleanUrl, extractorInfo, request).catch(() => null);
    if (musicItem) {
      const items = [...result.items];
      const insertIndex = items[0] && items[0].type === "图片" ? 1 : 0;
      items.splice(insertIndex, 0, musicItem);
      return {
        ...result,
        note: "已提取视频资源，并补充了抖音原声音频 MP3。请只处理你有权使用或平台允许保存的内容。",
        sourceDetail: {
          ...result.sourceDetail,
          douyinAudioExtractor: "douyin-web-detail"
        },
        items
      };
    }
  }

  return result;
}

let biliModule;
async function extractBilibili(cleanUrl, platform, sourceDetail, io = {requestUrl, fetchJson}) {
  biliModule ||= import('./lib/bilibili.mjs');
  return (await biliModule).extractBilibili(cleanUrl,platform,sourceDetail,io);
}

async function readTrackChunk(targetUrl, filePath, limit, offset, expectedTotal, etag, deadlineAt, redirectCount=0) {
  const parsed = parseHttpUrl(targetUrl);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error('媒体轨道读取超过总时限');
  const resolved = await waitWithin(() => assertPublicUrl(parsed), AbortSignal.timeout(Math.min(remaining, 4000)))
    .catch(error => {
      if (error.name === 'TimeoutError') throw new Error('媒体轨道 DNS 解析超时');
      throw error;
    });
  const client = parsed.protocol === 'https:' ? https : http;
  const end=Math.min(offset+4*1024*1024-1,limit-1);
  const headers={...getProxyHeadersForHost(parsed.hostname),Range:`bytes=${offset}-${end}`};
  if(offset&&etag)headers['If-Range']=etag;
  return new Promise((resolve,reject)=>{
    let remoteResponse;
    const hardTimer=setTimeout(()=>{
      const error=new Error('媒体轨道读取超过总时限，请重新提取后重试。');
      remoteResponse?.destroy(error);req.destroy(error);reject(error);
    },Math.max(1,deadlineAt-Date.now()));
    hardTimer.unref();
    const finish=(error,value)=>{clearTimeout(hardTimer);error?reject(error):resolve(value);};
    const req=client.get(parsed,{headers,lookup:createPinnedLookup(resolved),timeout:30000},async remote=>{
      remoteResponse=remote;
      try {
        if ([301,302,303,307,308].includes(remote.statusCode) && remote.headers.location) {
          remote.resume();if(redirectCount>=4)throw new Error('资源重定向过多');
          clearTimeout(hardTimer);
          const value=await readTrackChunk(new URL(remote.headers.location,parsed).href,filePath,limit,offset,expectedTotal,etag,deadlineAt,redirectCount+1);finish(null,value);return;
        }
        if (etag && remote.headers.etag && remote.headers.etag !== etag) {
          throw new Error('媒体轨道在分段读取期间发生变化，请重新提取。');
        }
        let total=Number(remote.headers['content-length']||0),partial=remote.statusCode===206,expectedBytes=total;
        if(partial){
          const range=String(remote.headers['content-range']||'').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
          if(!range||Number(range[1])!==offset||Number(range[2])>end||Number(range[2])<offset)throw new Error('媒体轨道分段范围无效');
          total=Number(range[3]);
          expectedBytes=Number(range[2])+1-offset;
          if(!Number.isSafeInteger(total)||total<=Number(range[2])||(expectedTotal&&expectedTotal!==total))throw new Error('媒体轨道大小不一致');
        } else if(remote.statusCode!==200||offset)throw new Error('媒体轨道不可访问（HTTP '+remote.statusCode+'）');
        if(total>limit)throw new Error('媒体轨道超出合并大小限制');
        let bytes=0;
        const bounded=new Transform({transform(chunk,encoding,callback){bytes+=chunk.length;callback(bytes+offset>limit?new Error('合并资源过大'):null,chunk)}});
        await pipelineAsync(remote,bounded,fs.createWriteStream(filePath,{flags:offset?'a':'w'}));
        if(!bytes||(expectedBytes&&bytes!==expectedBytes))throw new Error('媒体轨道下载不完整');
        finish(null,{bytes,total:partial?total:bytes,etag:remote.headers.etag||etag,finalUrl:parsed.href});
      } catch(e){remote.destroy();finish(e);}
    });
    req.on('timeout',()=>req.destroy(new Error('媒体轨道读取超时')));req.on('error',e=>finish(e));
  });
}

async function downloadTrackToFile(targetUrl, filePath, limit, deadlineAt=Date.now()+90000) {
  let offset=0,total=0,etag='',current=targetUrl;
  do {
    const chunk=await readTrackChunk(current,filePath,limit,offset,total,etag,deadlineAt);
    offset+=chunk.bytes;total=chunk.total;etag=chunk.etag;current=chunk.finalUrl;
  } while(offset<total);
  return offset;
}

function createDownloadLimiter(limit = maxDownloadBytes) {
  let received = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      callback(exceedsDownloadLimit(received, limit) ? new Error("Media size limit exceeded") : null, chunk);
    }
  });
}

async function proxyRemoteFile(targetUrl, filename, res, redirectCount = 0, clientRange = "", ifRange = "") {
  const parsed = parseHttpUrl(targetUrl);
  const resolved = await waitWithin(() => assertPublicUrl(parsed), AbortSignal.timeout(4000));
  if (res.destroyed) return;

  const client = parsed.protocol === "https:" ? https : http;
  let completed = false;
  let activeRemoteResponse = null;
  const finishWithError = (status, message) => {
    if (completed) return;
    completed = true;
    if (!res.headersSent) {
      sendText(res, status, message);
    } else {
      res.destroy();
    }
  };
  const requestHeaders = getProxyHeadersForHost(`${parsed.hostname}${parsed.pathname}`);
  if (clientRange) {
    requestHeaders.Range = clientRange;
    if (ifRange) requestHeaders["If-Range"] = ifRange;
  } else if (/tiktokcdn|tiktok\.com/i.test(parsed.hostname)) {
    // These CDN hosts can require a range even for a complete initial save.
    requestHeaders.Range = "bytes=0-";
  }

  const req = client.get(parsed, {
    timeout: downloadTimeoutMs,
    headers: requestHeaders,
    lookup: createPinnedLookup(resolved)
  }, async (remoteRes) => {
    activeRemoteResponse = remoteRes;
    const location = remoteRes.headers.location;
    if ([301, 302, 303, 307, 308].includes(remoteRes.statusCode) && location && redirectCount < 4) {
      completed = true;
      remoteRes.destroy();
      try {
        await proxyRemoteFile(new URL(location, parsed).toString(), filename, res, redirectCount + 1, clientRange, ifRange);
      } catch {
        if (!res.headersSent) sendText(res, 400, "资源地址不可访问");
      }
      return;
    }

    if (remoteRes.statusCode === 416) {
      completed = true;
      const range = remoteRes.headers["content-range"];
      if (/^bytes \*\/\d+$/.test(range || "")) res.setHeader("Content-Range", range);
      remoteRes.destroy();
      sendText(res, 416, "请求的范围超出资源长度。");
      return;
    }
    if (remoteRes.statusCode < 200 || remoteRes.statusCode >= 300) {
      remoteRes.destroy();
      finishWithError(502, `目标资源响应异常：${remoteRes.statusCode}`);
      return;
    }

    const contentLength = Number(remoteRes.headers["content-length"] || 0);
    const totalBytes = getRemoteTotalBytes(remoteRes.headers);
    if (exceedsDownloadLimit(totalBytes)) {
      remoteRes.destroy();
      finishWithError(413, "目标资源过大，已停止代理。");
      return;
    }

    const safeName = String(filename || path.basename(parsed.pathname) || "resource")
      .replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_")
      .slice(0, 120) || "resource";
    const contentType = remoteRes.headers["content-type"] || "application/octet-stream";
    if (!/^(video|audio|image)\//i.test(contentType) && !/^application\/(octet-stream|mp4|vnd\.apple\.mpegurl|x-mpegurl)/i.test(contentType)) {
      remoteRes.destroy();
      finishWithError(415, "目标地址不是可保存的媒体资源。");
      return;
    }
    const needsPlatformHeaders = Boolean(requestHeaders.Referer || requestHeaders.Origin);
    if (totalBytes && shouldRedirectLargeDownload(totalBytes) && !needsPlatformHeaders) {
      completed = true;
      remoteRes.destroy();
      res.writeHead(302, {
        "Location": parsed.toString(),
        "Cache-Control": "no-store",
        "X-MuseMatrix-Download-Mode": "direct"
      });
      res.end();
      return;
    }
    const responseHeaders = {
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "Accept-Ranges": remoteRes.headers["accept-ranges"] || (remoteRes.statusCode === 206 ? "bytes" : "none")
    };
    if (contentLength) responseHeaders["Content-Length"] = String(contentLength);
    if (remoteRes.headers["content-range"]) {
      responseHeaders["Content-Range"] = remoteRes.headers["content-range"];
    }
    for (const header of ["etag", "last-modified"]) {
      if (remoteRes.headers[header]) responseHeaders[header] = remoteRes.headers[header];
    }
    res.writeHead(remoteRes.statusCode === 206 ? 206 : 200, responseHeaders);

    // pipeline propagates backpressure and aborts incomplete transfers on failure.
    pipeline(remoteRes, createDownloadLimiter(), res, () => { completed = true; });
  });

  req.on("timeout", () => req.destroy(new Error("目标资源请求超时")));
  req.on("error", (err) => {
    finishWithError(502, "目标资源连接失败，请重新提取或稍后重试。");
  });
  res.once("close", () => {
    if (completed) return;
    completed = true;
    req.destroy();
    if (activeRemoteResponse) activeRemoteResponse.destroy();
  });
}

function normalizeExtractorResults(info, cleanUrl, platform, sourceDetail) {
  if (!info || info.error) {
    return null;
  }

  const formats = [
    ...(Array.isArray(info.formats) ? info.formats : []),
    ...(Array.isArray(info.requested_downloads) ? info.requested_downloads : [])
  ];
  if (info.url && /^https?:\/\//.test(info.url)) {
    formats.push({
      format_id: info.format_id || "selected",
      url: info.url,
      ext: info.ext || "",
      vcodec: info.vcodec || "",
      acodec: info.acodec || "",
      format_note: info.format_note || info.resolution || "selected",
      resolution: info.resolution || "",
      height: info.height || 0,
      filesize: info.filesize || info.filesize_approx || 0
    });
  }
  const seen = new Set();
  const usableFormats = formats
    .filter((format) => format && typeof format.url === "string" && isDirectResourceUrl(format.url))
    .filter((format) => {
      const key = `${format.url}|${format.format_id || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  const hasVideo = (format) => format.vcodec && format.vcodec !== "none";
  const hasAudio = (format) => format.acodec && format.acodec !== "none";
  const scoreFormat = (format) => {
    const sizeScore = Math.min(Number(format.filesize || format.filesize_approx || 0) / 1000000, 200);
    return (format.height || 0) * 10 + (format.tbr || format.vbr || format.abr || 0) + sizeScore;
  };
  const sortBest = (list) => list.sort((a, b) => Number(/^(avc1|h264)/i.test(b.vcodec || "")) - Number(/^(avc1|h264)/i.test(a.vcodec || "")) || scoreFormat(b) - scoreFormat(a));
  const selected = [];
  const pushFormat = (format, labelPrefix, type) => {
    if (!format || selected.some((item) => item.url === format.url && !item.audioUrl)) return;
    const quality = format.format_note || format.resolution || (format.height ? `${format.height}p` : format.ext || "media");
    selected.push({
      label: `${labelPrefix} ${quality}`.trim(),
      quality,
      type,
      action: "open",
      url: format.url,
      ext: format.ext || "",
      size: format.filesize || format.filesize_approx || 0,
      formatId: format.format_id || "",
      mediaMode: hasVideo(format) ? (hasAudio(format) ? "combined" : "video-only") : "audio-only",
      codec: [format.vcodec, format.acodec].filter(Boolean).join(" / "),
      headers: format.http_headers || undefined
    });
  };

  const muxedMp4 = sortBest(usableFormats.filter((format) => format.ext === "mp4" && hasVideo(format) && hasAudio(format)))[0];
  const videoOnlyMp4 = sortBest(usableFormats.filter((format) => format.ext === "mp4" && hasVideo(format) && !hasAudio(format)))[0];
  const audioOnly = sortBest(usableFormats.filter((format) => hasAudio(format) && !hasVideo(format)))[0];
  const audioOnlyPreferred = sortBest(usableFormats.filter((format) => ["mp3", "m4a", "aac"].includes(format.ext) && hasAudio(format) && !hasVideo(format)))[0] || audioOnly;
  const fallbackVideos = sortBest(usableFormats.filter((format) => hasVideo(format))).slice(0, 6);
  const fallbackAudio = sortBest(usableFormats.filter((format) => hasAudio(format) && !hasVideo(format))).slice(0, 4);

  const mergeAudio = sortBest(usableFormats.filter(format => ['m4a','mp4'].includes(format.ext) && hasAudio(format) && !hasVideo(format)))[0];
  if (!muxedMp4 && videoOnlyMp4 && mergeAudio) {
    selected.push({label:`完整视频 MP4（含声音） ${videoOnlyMp4.height || ''}p`,quality:videoOnlyMp4.height?`${videoOnlyMp4.height}p`:'MP4',type:'视频',action:'open',url:videoOnlyMp4.url,audioUrl:mergeAudio.url,ext:'mp4',mediaMode:'combined',headers:videoOnlyMp4.http_headers});
  }
  pushFormat(muxedMp4, "MP4 视频", "视频");
  pushFormat(videoOnlyMp4, "仅视频 MP4", "视频");
  pushFormat(audioOnlyPreferred, audioOnlyPreferred && audioOnlyPreferred.ext === "mp3" ? "MP3 音频" : "仅音频", "音频");
  fallbackVideos.forEach((format) => pushFormat(format, hasAudio(format) ? "视频" : "仅视频", "视频"));
  fallbackAudio.forEach((format) => pushFormat(format, format.ext === "mp3" ? "MP3 音频" : "仅音频", "音频"));

  const items = selected.slice(0, 12);

  if (info.thumbnail && /^https?:\/\//.test(info.thumbnail)) {
    items.unshift({
      label: "封面图片",
      quality: "Thumbnail",
      type: "图片",
      action: "open",
      url: info.thumbnail
    });
  }

  if (!items.length && info.url && isDirectResourceUrl(info.url)) {
    const kind = getMediaKind(info.ext || "");
    items.push({
      label: kind === "网页" ? "提取到的媒体资源" : `${kind}资源`,
      quality: info.ext || "media",
      type: kind === "网页" ? "资源" : kind,
      action: "open",
      url: info.url,
      ext: info.ext || ""
    });
  }

  if (!items.some(item => ["视频", "音频", "资源"].includes(item.type))) {
    return null;
  }

  return {
    url: cleanUrl,
    platform,
    title: info.title ? `${info.title} · 媒体已提取` : `${platform.name} 媒体已提取`,
    note: "已通过本机提取器生成媒体资源列表。请只处理你有权使用或平台允许保存的内容。",
    sourceDetail: {
      ...sourceDetail,
      extractor: "yt-dlp",
      title: info.title || "",
      author: info.uploader || info.channel || "",
      duration: info.duration || 0,
      thumbnail: info.thumbnail || "",
      cookieConfigured: Boolean(getCookieFilePath() || process.env.YTDLP_COOKIES_FROM_BROWSER)
    },
    items
  };
}

function detectPlatform(rawUrl) {
  let parsed;
  try {
    parsed = parseHttpUrl(rawUrl);
  } catch {
    return { name: "未知平台", host: "", icon: "?" };
  }

  const host = parsed.hostname.replace(/^www\./, "");
  const platforms = [
    ["抖音 / TikTok", ["douyin.com", "iesdouyin.com", "amemv.com", "tiktok.com"], "♪"],
    ["YouTube", ["youtube.com", "youtu.be"], "▶"],
    ["哔哩哔哩", ["bilibili.com", "b23.tv"], "B"],
    ["X / Twitter", ["x.com", "twitter.com"], "X"],
    ["Pinterest", ["pinterest.com", "pinterest.ca", "pin.it"], "P"],
    ["小红书", ["xiaohongshu.com", "xhslink.com", "xhslink.cn"], "红"],
    ["快手", ["kuaishou.com", "gifshow.com"], "快"],
    ["微博", ["weibo.com", "weibo.cn"], "微"],
    ["Facebook", ["facebook.com", "fb.watch"], "f"],
    ["Instagram", ["instagram.com"], "◎"],
    ["Reddit", ["reddit.com"], "R"],
    ["Vimeo", ["vimeo.com"], "V"],
    ["直接媒体链接", ["mp4", "webm", "mov", "m4v", "mkv", "mp3", "m4a", "wav", "aac", "ogg", "flac", "jpg", "jpeg", "png", "webp", "gif", "avif"], "↗"]
  ];

  const pathname = parsed.pathname.toLowerCase();
  const direct = platforms.at(-1);
  const extension = getExtension(pathname);
  if (direct[1].includes(extension)) {
    return {
      name: direct[0],
      host,
      icon: direct[2],
      direct: true,
      kind: getMediaKind(extension),
      extension
    };
  }

  const match = platforms.find(([, domains]) => domains.some((domain) => isSameOrSubdomain(host, domain)));
  return match ? { name: match[0], host, icon: match[2] } : { name: "通用网页", host, icon: "↗" };
}

async function resolvePlatformUrl(cleanUrl, platform, request = requestUrl) {
  if(platform.name==='抖音 / TikTok'&&isDouyinLikeUrl(cleanUrl)&&parseHttpUrl(cleanUrl).hostname==='v.douyin.com'){
    const response=await request(cleanUrl,{method:'HEAD',timeout:12000,followRedirects:false});
    const target=parseHttpUrl(new URL(response.headers?.location||response.finalUrl,cleanUrl).href);
    if(!['douyin.com','iesdouyin.com','amemv.com'].some(domain=>isSameOrSubdomain(target.hostname,domain)))throw new Error('分享链接没有指向抖音作品');
    const id=extractDouyinAwemeId(target.href);
    return id?`https://www.douyin.com/video/${id}`:target.href;
  }
  if (platform.name !== '哔哩哔哩' || parseHttpUrl(cleanUrl).hostname !== 'b23.tv') return cleanUrl;
  const response = await request(cleanUrl, {method:'HEAD',timeout:12000});
  const target = parseHttpUrl(response.finalUrl);
  if (!isSameOrSubdomain(target.hostname,'bilibili.com')) throw new Error('分享链接没有指向 B 站视频');
  const ids=extractBilibiliId(target.href);
  if (!ids) return target.href;
  const canonical = new URL(ids.bvid ? `https://www.bilibili.com/video/${ids.bvid}/` : `https://www.bilibili.com/video/av${ids.aid}/`);
  const page=target.searchParams.get('p');if(page&&/^\d+$/.test(page)&&Number(page)>1)canonical.searchParams.set('p',page);
  return canonical.href;
}

async function buildResults(rawUrl) {
  const budget = AbortSignal.timeout(parseBudgetMs);
  const scopedRequest = (signal, limit) => (url, options = {}) => requestUrl(url, {
    ...options,
    timeout: Math.min(options.timeout || 10000, limit),
    signal
  });
  const withBudget = (ms) => AbortSignal.any([budget, AbortSignal.timeout(ms)]);
  const parsed = parseHttpUrl(rawUrl);
  // Validate before invoking yt-dlp or any platform fallback so subprocesses
  // cannot become an SSRF bypass around the HTTP helper's DNS checks.
  await waitWithin(() => assertPublicUrl(parsed), withBudget(4000));
  const platform = detectPlatform(rawUrl);
  const ext = platform.extension || getExtension(parsed.pathname);
  const directKind = platform.kind || getMediaKind(ext);
  const cleanUrl = parsed.toString();
  const hostLabel = platform.host || parsed.hostname.replace(/^www\./, "");
  const sourceDetail = {
    url: cleanUrl,
    host: hostLabel,
    protocol: parsed.protocol.replace(":", ""),
    pathname: parsed.pathname || "/",
    mediaKind: directKind,
    extension: ext || "",
    isDirectMedia: Boolean(platform.direct),
    detectedAt: new Date().toISOString()
  };

  if (platform.direct) {
    const head = await scopedRequest(budget, 1800)(cleanUrl, { method: "HEAD" }).catch(() => null);
    const contentType = head ? String(head.headers["content-type"] || "") : "";
    const contentLength = head ? Number(head.headers["content-length"] || 0) : 0;
    return {
      url: cleanUrl,
      platform,
      title: `${directKind}资源已整理`,
      note: "这是一个直接资源链接，后端已完成来源、类型和格式识别。",
      sourceDetail: {
        ...sourceDetail,
        contentType,
        contentLength
      },
      items: [
        {
          label: `${directKind}原始资源`,
          quality: "Original",
          type: directKind,
          action: "open",
          url: cleanUrl
        }
      ]
    };
  }

  const platformSignal = withBudget(14000);
  const platformRequest = scopedRequest(platformSignal, 6500);
  const platformJson = (url, headers) => fetchJson(url, headers, platformRequest);
  const extractorUrl = await resolvePlatformUrl(cleanUrl, platform, platformRequest).catch(() => cleanUrl);
  let platformExtractorError = "";
  let noteAccessIssue = "";
  if (platform.name === '小红书') {
    const noteResult = await extractXiaohongshu(cleanUrl, platform, sourceDetail, {
      requestUrl: platformRequest,
      reportAccessIssue: issue => { noteAccessIssue = issue; }
    });
    if (noteResult) return noteResult;
  }
  if (["X / Twitter", "Pinterest", "Vimeo", "快手"].includes(platform.name)) {
    const embedded = await extractPublicPlatform(cleanUrl, platform, sourceDetail, {
      requestUrl: platformRequest, fetchJson: platformJson
    }).catch(() => null);
    if (embedded) return embedded;
  }
  if (platform.name === "哔哩哔哩") {
    const bilibiliResult = await extractBilibili(extractorUrl, platform, sourceDetail, {
      requestUrl: platformRequest, fetchJson: platformJson
    }).catch((err) => ({
      error: err.message,
      extractor: "bilibili-api"
    }));
    if (bilibiliResult && !bilibiliResult.error) {
      return bilibiliResult;
    }
    platformExtractorError = bilibiliResult && bilibiliResult.error ? bilibiliResult.error : "";
  }

  if (platform.name === "抖音 / TikTok" && isDouyinLikeUrl(cleanUrl)) {
    const feedResult = await extractDouyinFeed(extractDouyinAwemeId(extractorUrl), cleanUrl, platform, sourceDetail, {
      fetchJson: platformJson
    });
    if (feedResult) return feedResult;
    const douyinShareResult = await extractDouyinShareHtml(cleanUrl, platform, sourceDetail, {
      webpage_url: extractorUrl
    }, platformRequest);
    if (douyinShareResult) {
      return douyinShareResult;
    }
  }

  const knownMediaPlatform = platform.name !== "通用网页";
  let extractorInfo;
  let unusableMedia = false;
  const validateMedia = async (candidate, signal) => {
    if (!candidate || platform.name !== "YouTube") return candidate;
    const request = scopedRequest(signal, 3500);
    const verified = await validateYouTubeMedia(candidate, url => request(url, {
      binary: true,
      limit: 128,
      headers: { ...getProxyHeadersForHost(new URL(url).hostname), Range: "bytes=0-127" }
    }));
    if (!verified) unusableMedia = true;
    return verified;
  };
  if (knownMediaPlatform && !noteAccessIssue) {
    const alternates = {
      shared: async signal => validateMedia(
        await extractSnapAny(cleanUrl, platform, sourceDetail, scopedRequest(signal, 17000)), signal
      )
    };
    if (isTikTokLikeUrl(cleanUrl)) {
      alternates.tiktok = signal => extractTikwm(cleanUrl, platform, sourceDetail, scopedRequest(signal, 9000));
    }
    const media = await chooseFallback({
      signal: budget,
      primary: async signal => {
        extractorInfo = await runYtDlp(extractorUrl, signal);
        let result = normalizeExtractorResults(extractorInfo, cleanUrl, platform, sourceDetail);
        const request = scopedRequest(signal, 1800);
        if (result) {
          result = await addPlatformExtraItems(result, cleanUrl, platform, extractorInfo || {}, request);
        } else if (isDouyinLikeUrl(cleanUrl) && !extractDouyinAwemeId(extractorUrl) &&
          extractDouyinAwemeId(cleanUrl, extractorInfo || {})) {
          result = await extractDouyinShareHtml(cleanUrl, platform, sourceDetail, extractorInfo, request);
        }
        return { result: await validateMedia(result, signal) };
      },
      alternates,
      combine: results => {
        const primary = results.get("primary")?.result;
        const shared = results.get("shared");
        const tiktok = results.get("tiktok");
        if (hasCompleteVideo(shared) && !hasCompleteVideo(primary)) return shared;
        if (primary) return mergeTikTokFallback(primary, tiktok);
        return tiktok || shared;
      }
    });
    if (media) return media;
  }
  const pageDetails = noteAccessIssue ? {} : await fetchPageDetails(cleanUrl, scopedRequest(budget, knownMediaPlatform ? 2200 : 8000));
  const detailItems = [
    {
      label: "原始链接",
      quality: "Source",
      type: "链接",
      action: "open",
      url: cleanUrl
    },
    {
      label: "来源域名",
      quality: hostLabel,
      type: "来源详情",
      action: "inspect",
      url: cleanUrl
    }
  ];

  if (pageDetails.thumbnail) {
    detailItems.push({
      label: "页面封面",
      quality: "OpenGraph",
      type: "图片",
      action: "open",
      url: pageDetails.thumbnail
    });
  }

  const rawExtractorError = platformExtractorError || (extractorInfo && extractorInfo.error ? extractorInfo.error : "");
  const friendlyExtractorError = noteAccessIssue ||
    (unusableMedia ? "YouTube 返回的媒体地址无法下载，请稍后重新提取。" : "") ||
    (budget.aborted ? "媒体提取超时，请稍后重试。" : "") ||
    explainExtractorError(rawExtractorError);
  const failedItems = knownMediaPlatform ? [] : detailItems;

  return {
    url: cleanUrl,
    platform,
    success: false,
    status: noteAccessIssue ? "source_access_restricted" : unusableMedia ? "upstream_media_unavailable" :
      budget.aborted ? "timeout" : friendlyExtractorError ? "extractor_blocked" : "no_media",
    title: pageDetails.title || (knownMediaPlatform ? `${platform.name} 解析未完成` : `${platform.name} 链接详情已识别`),
    note: (budget.aborted ? "媒体提取超时，请稍后重试。" : "") || pageDetails.description || friendlyExtractorError || (getYtDlpPath()
      ? "已完成来源识别和网页详情读取，但当前链接没有返回可用媒体格式。"
      : "已完成来源识别和网页详情读取。若要提取多平台真实媒体，请在服务器安装 yt-dlp 或设置 YTDLP_PATH。"),
    sourceDetail: {
      ...sourceDetail,
      extractor: getYtDlpPath() ? "yt-dlp-failed-or-empty" : "not-configured",
      ...(exposeErrorDetails ? { extractorError: rawExtractorError } : {}),
      extractorHint: friendlyExtractorError,
      cookieConfigured: Boolean(getCookieFilePath() || process.env.YTDLP_COOKIES_FROM_BROWSER),
      contentType: pageDetails.contentType || "",
      title: pageDetails.title || "",
      description: pageDetails.description || "",
      thumbnail: pageDetails.thumbnail || "",
      favicon: pageDetails.favicon || "",
      ...(exposeErrorDetails ? { metadataError: pageDetails.error || "" } : {})
    },
    items: failedItems
  };
}

async function buildResultsCached(rawUrl, refresh = false) {
  const cacheKey = parseHttpUrl(rawUrl).toString();
  const now = Date.now();
  const cached = parseCache.get(cacheKey);
  if (!refresh && cached && cached.expiresAt > now) {
    return cached.result;
  }
  if (cached) parseCache.delete(cacheKey);

  if (parseInFlight.has(cacheKey)) {
    return parseInFlight.get(cacheKey);
  }

  if (parseInFlight.size >= 4) {
    const error = new Error("解析服务繁忙，请稍后重试。");
    error.statusCode = 503;
    throw error;
  }

  const pending = buildResults(rawUrl)
    .then((result) => {
      const hasMedia = Array.isArray(result.items) && result.items.some((item) =>
        item && typeof item.url === "string" && /^https?:\/\//.test(item.url)
      );
      if (hasMedia && result.success !== false) {
        parseCache.set(cacheKey, { result, expiresAt: Date.now() + parseCacheTtlMs });
        if (parseCache.size > 100) parseCache.delete(parseCache.keys().next().value);
      }
      return result;
    })
    .finally(() => parseInFlight.delete(cacheKey));
  parseInFlight.set(cacheKey, pending);
  return pending;
}

const server = http.createServer((req, res) => {
  applySecurityHeaders(res);
  let parsedReqUrl;
  try {
    parsedReqUrl = new URL(req.url || "/", `http://${host}:${port}`);
  } catch {
    sendText(res, 400, "Bad request");
    return;
  }

  const isApiRequest = parsedReqUrl.pathname.startsWith("/api/");
  if (isApiRequest) applyCors(req, res);

  if (draining) {
    res.setHeader("Connection", "close");
    res.setHeader("Retry-After", "1");
    sendJson(res, 503, { status: "draining", error: "服务正在切换版本，请稍后重试。" });
    return;
  }

  if (isApiRequest && req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (req.method === "GET" && parsedReqUrl.pathname === "/api/health") {
    sendJson(res, 200, {
      status: "ok",
      extractor: (mediaToolsReady || getYtDlpCommand()) ? "yt-dlp" : "not-configured",
      ...(mediaToolsReady ? { ffmpeg: "ready" } : {}),
      node: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      revision: process.env.RENDER_GIT_COMMIT || process.env.COMMIT_REF || "local"
    });
    return;
  }

  if (req.method === "GET" && parsedReqUrl.pathname === "/api/download") {
    const targetUrl = parsedReqUrl.searchParams.get("url");
    const filename = parsedReqUrl.searchParams.get("filename") || "resource";
    if (!targetUrl) {
      sendText(res, 400, "缺少资源 URL 参数");
      return;
    }

    const audioUrl = parsedReqUrl.searchParams.get('audio');
    if (audioUrl) {
      const preparation=parsedReqUrl.searchParams.get('prepare');
      if(preparation){
        try {
          parseHttpUrl(targetUrl);parseHttpUrl(audioUrl);
          if (preparation !== '1' && preparation !== 'status') {
            sendJson(res, 400, {error: '无效的准备请求。'});
            return;
          }
          const state = preparation === '1'
            ? prepareMergedFile(targetUrl, audioUrl, downloadTrackToFile, true)
            : getMergedPreparation(targetUrl, audioUrl);
          sendJson(res, state.status === 'failed' ? 502 : state.status === 'ready' ? 200 : 202, state);
        } catch {sendJson(res,400,{error:'媒体地址无效。'});}
        return;
      }
      // Both source URLs go through the same DNS/redirect checks before local-only remuxing.
      mergedFile(targetUrl,audioUrl,downloadTrackToFile).then(async file=>{
        if(res.destroyed)return;
        const safeName=String(filename).replace(/[^\w.\-\u4e00-\u9fa5]+/g,'_').slice(0,120);
        const handle = await fs.promises.open(file.path, 'r');
        if (res.destroyed) {
          await handle.close();
          return;
        }
        res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':String(file.size),'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,'Cache-Control':'no-store'});
        pipeline(handle.createReadStream(), res, () => {});
      }).catch(error=>{if(!res.headersSent&&!res.destroyed)sendText(res,error.status||502,'完整视频合并失败，请重新提取后重试，或分别保存音频和视频轨。');});
      return;
    }
    const clientRange = String(req.headers.range || "");
    if (!isValidRangeHeader(clientRange)) {
      sendText(res, 416, "Range 请求格式不正确");
      return;
    }

    proxyRemoteFile(targetUrl, filename, res, 0, clientRange, String(req.headers["if-range"] || "")).catch((err) => {
      if (!res.headersSent) {
        sendText(res, 400, "资源地址无效或不可访问。");
      }
    });
    return;
  }

  if (req.method === "POST" && parsedReqUrl.pathname === "/api/parse") {

    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      sendJson(res, 415, { error: "请求必须使用 application/json。" });
      return;
    }

    req.setEncoding("utf8");
    let body = "";
    let bodyTooLarge = false;
    req.on("data", (chunk) => {
      if (bodyTooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body, "utf8") > maxJsonBodySize) {
        bodyTooLarge = true;
        if (!res.headersSent) {
          sendJson(res, 413, { error: "链接请求内容过大，请只提交一个 URL。" });
        }
        req.destroy();
      }
    });
    req.on("error", () => {});
    req.on("end", async () => {
      if (bodyTooLarge) {
        return;
      }
      try {
        const payload = JSON.parse(body || "{}");
        if (!payload || typeof payload.url !== "string") {
          sendJson(res, 400, { error: "请先粘贴一个媒体链接。" });
          return;
        }
        const result = await buildResultsCached(payload.url, payload.refresh === true);
        sendJson(res, 200, result);
      } catch (err) {
        const policyBlocked = /本机、内网或保留地址/.test(String(err && err.message));
        const invalidUrl = err instanceof SyntaxError || err instanceof TypeError || /URL|http|链接格式/.test(String(err && err.message)) || policyBlocked;
        sendJson(res, invalidUrl ? 400 : err.statusCode === 503 ? 503 : 502, {
          error: err.statusCode === 503 ? "解析服务繁忙，请稍后重试。" : policyBlocked
            ? "该链接指向本机、内网或保留地址，服务不会访问。"
            : invalidUrl
            ? "链接格式不正确，请粘贴完整的 http/https URL，例如 https://example.com/video.mp4"
            : "解析服务执行失败，请稍后重试。",
          ...(exposeErrorDetails ? { detail: String(err && err.message ? err.message : "unknown error").slice(0, 500) } : {})
        });
      }
    });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendText(res, 405, "Method not allowed");
    return;
  }

  let safePath;
  try {
    safePath = parsedReqUrl.pathname === "/" ? "/index.html" : decodeURIComponent(parsedReqUrl.pathname);
  } catch {
    sendText(res, 400, "Bad request");
    return;
  }
  const filePath = path.normalize(path.join(publicDir, safePath));
  if (!filePath.startsWith(`${publicDir}${path.sep}`) && filePath !== publicDir) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(content);
  });
});

function drainService() {
  if (draining) return;
  draining = true;
  console.log("Service stopping, draining active HTTP requests");
  server.close(error => {
    if (error) {
      console.error(`Service shutdown failed: ${error.code || "close error"}`);
      process.exitCode = 1;
    }
  });
  // Render's default SIGTERM grace period is 30 seconds.
  setTimeout(() => {
    console.error("Service shutdown deadline reached");
    server.closeAllConnections();
    process.exit(1);
  }, 25000).unref();
}

async function startService() {
  if (process.env.RENDER === "true") {
    await checkMediaTools();
    mediaToolsReady = true;
  }
  server.listen(port, host, () => {
    process.on("SIGTERM", drainService);
    process.on("SIGINT", drainService);
    console.log(`Inspiration Link Studio is running at http://${host}:${server.address().port}`);
  });
}

if (require.main === module) {
  startService().catch(error => {
    console.error(`Startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseHttpUrl,
  createDownloadLimiter,
  downloadTrackToFile,
  assertPublicUrl,
  server,
  detectPlatform,
  getMediaKind,
  isPrivateIp,
  createPinnedLookup,
  getDouyinShareCandidates,
  buildSnapAnyHeaders,
  buildSnapAnyResult,
  resolveDownloadLimit,
  exceedsDownloadLimit,
  resolveProxyDownloadLimit,
  shouldRedirectLargeDownload,
  isValidRangeHeader,
  getRemoteTotalBytes,
  extractBilibiliId,
  extractBilibili,
  extractDouyinAwemeId,
  buildDouyinMusicItem,
  isDouyinLikeUrl,
  isTikTokLikeUrl,
  buildTikwmResult,
  mergeTikTokFallback,
  getDouyinShareItemFromHtml,
  buildDouyinShareResult,
  getProxyHeadersForHost,
  explainExtractorError,
  normalizeExtractorResults,
  buildYtDlpArgs,
  runJsonCommand,
  resolvePlatformUrl,
  buildResults,
  buildResultsCached
};
