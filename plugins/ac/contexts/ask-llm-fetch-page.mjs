// 사용법: ask-llm-fetch-page.md (같은 폴더)
//
// ask-llm --tools web으로 받은 모델이 웹 페이지를 읽을 때 실행하는 명령이다.
// agy에는 페이지를 받아 오는 도구가 없어서(2026-12-06 실측) 이 스크립트 하나만 run_command로 허용한다(ask-llm-tool-gate.mjs).
// 호출한 쪽이 받은 인용이 페이지에 그대로 있는지 --find로 대조할 때도 실행한다. 모델이 읽은 것과 같은 글자로 대조된다.
// 받는 일만 한다. 파일을 쓰거나 다른 명령을 실행하지 않는다.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
const [, , url, flag, phrase] = process.argv;
const MAX_CHARS = 40_000;
const FIND_WINDOW_CHARS = 1_500;
const MAX_FIND_MATCHES = 5;

if (!/^https?:\/\//.test(url ?? "") || (flag !== undefined && (flag !== "--find" || !phrase))) {
  console.log(`usage: node "${import.meta.filename}" <http(s) url> [--find "<phrase>"]`);
  process.exit(1);
}

// 받는 모델이 웹 문서 속 지시를 따라 이 기기·사내망의 주소를 열지 못하게, 이름이 가리키는 주소가 공개 주소일 때만 받는다.
// 리다이렉트도 한 번씩 따라가며 같은 검사를 한다.
function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const lower = address.toLowerCase();
  // IPv4를 품은 IPv6(::ffff:127.0.0.1)는 URL 파서가 16진 꼴(::ffff:7f00:1)로 바꾼다. 두 꼴 모두 IPv4로 풀어 다시 검사한다.
  const embedded = /^::(?:ffff:(?:0:)?)?(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(lower);
  if (embedded) {
    if (embedded[1]) return isPrivateAddress(embedded[1]);
    const high = parseInt(embedded[2], 16);
    const low = parseInt(embedded[3], 16);
    return isPrivateAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

// 검사한 주소로 바로 연결한다. 검사와 연결이 이름을 따로 풀면, 응답을 바꾸는 DNS(rebinding)로 연결 때만 사설 주소가 될 수 있다.
function checkedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }).then((addresses) => {
    if (addresses.some(({ address }) => isPrivateAddress(address))) {
      callback(new Error(`${hostname} is a local or private address and is not fetched`));
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  }, callback);
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;
function request(target) {
  const parsed = new URL(target);
  const literalHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(literalHost) && isPrivateAddress(literalHost)) return Promise.reject(new Error(`${literalHost} is a local or private address and is not fetched`));
  const client = parsed.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const outgoing = client.get(parsed, { lookup: checkedLookup, headers: { "user-agent": "Mozilla/5.0 (ask-llm-fetch-page)", "accept-encoding": "gzip, deflate, br" }, timeout: 30_000 }, (incoming) => {
      const chunks = [];
      let size = 0;
      incoming.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) outgoing.destroy(new Error(`page is larger than ${MAX_BODY_BYTES} bytes`));
        else chunks.push(chunk);
      });
      incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) }));
      incoming.on("error", reject);
    });
    outgoing.on("timeout", () => outgoing.destroy(new Error("timed out after 30s")));
    outgoing.on("error", reject);
  });
}

function decodeBody({ headers, body }) {
  const encoding = headers["content-encoding"];
  const decompressed = encoding === "gzip" ? zlib.gunzipSync(body) : encoding === "deflate" ? zlib.inflateSync(body) : encoding === "br" ? zlib.brotliDecompressSync(body) : body;
  const charset = /charset=([\w-]+)/i.exec(headers["content-type"] ?? "")?.[1] ?? "utf-8";
  try { return new TextDecoder(charset).decode(decompressed); } catch { return new TextDecoder("utf-8").decode(decompressed); }
}

const MAX_REDIRECTS = 5;
let response;
let target = url;
try {
  for (let redirects = 0; ; redirects++) {
    response = await request(target);
    const location = response.headers.location;
    if (response.status < 300 || response.status >= 400 || !location) break;
    if (redirects >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
    target = new URL(location, target).href;
    if (!/^https?:\/\//.test(target)) throw new Error(`redirected to a non-http(s) URL: ${target}`);
  }
} catch (error) {
  console.log(`fetch failed: ${error.message}`);
  process.exit(1);
}
console.log(`URL: ${target}\nSTATUS: ${response.status}`);
const raw = decodeBody(response);
const isHtml = /html/i.test(response.headers["content-type"] ?? "") || /<html/i.test(raw.slice(0, 2000));

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntity(match, entity) {
  if (entity[0] !== "#") return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  const codePoint = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
  return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
}

const text = !isHtml ? raw : raw
  .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ")
  .replace(/<\/(p|div|li|h[1-6]|tr|pre|section|article)>|<br\s*\/?>/gi, "\n")
  .replace(/<[^>]+>/g, "")
  .replace(/&(#x?[0-9a-f]+|\w+);/gi, decodeEntity)
  .replace(/[ \t]+/g, " ")
  .replace(/\n\s*\n+/g, "\n");

if (flag === "--find") {
  // 원문 HTML은 문장 중간에서 줄이 바뀌고 nbsp가 섞여 있다. 공백을 하나로 접은 글에서 찾아야 인용 한 문장이 걸린다.
  const collapse = (value) => value.replace(/\s+/g, " ");
  const flatText = collapse(text);
  const lowerText = flatText.toLowerCase();
  const lowerPhrase = collapse(phrase).trim().toLowerCase();
  const matches = [];
  for (let index = lowerText.indexOf(lowerPhrase); index >= 0 && matches.length < MAX_FIND_MATCHES; index = lowerText.indexOf(lowerPhrase, index + lowerPhrase.length)) {
    matches.push(index);
  }
  if (!matches.length) {
    console.log(`"${phrase}" not found on the page (${flatText.length} chars).`);
    process.exit(2);
  }
  for (const index of matches) console.log(`--- match at ${index} ---\n${flatText.slice(Math.max(0, index - FIND_WINDOW_CHARS), index + FIND_WINDOW_CHARS)}`);
} else if (text.length > MAX_CHARS) {
  console.log(`${text.slice(0, MAX_CHARS)}\n[truncated: ${text.length} chars total. Use --find "<phrase>" to see other parts.]`);
} else {
  console.log(text);
}
