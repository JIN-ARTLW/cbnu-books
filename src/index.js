/**
 * cbnul-lite — 충북대학교 도서관 장서검색 (경량 버전)
 *
 * 단일 Cloudflare Worker 가 두 가지 역할을 한다:
 *   1) /api/*  → 충북대 Pyxis API 프록시 (브라우저 CORS 우회 + 캐싱)
 *   2) 그 외   → public/ 정적 자산 서빙 (env.ASSETS)
 *
 * Pyxis 검색 호출 형식 (직접 확인함):
 *   GET /pyxis-api/1/collections/2/search
 *       ?all=k|a|검색어        ← 필드명=매치타입|연산자|값  (k=키워드, a=AND)
 *       &facet=false&fuzzy=false&max=20&offset=0
 *       &isForPyxis3=true       ← 이게 없으면 parameterMissing
 *   collection 2 = 전체 장서
 */

import { shelfOf, SHELF_PLACE } from "./shelves.js";

const UPSTREAM_ORIGIN = "https://cbnul.chungbuk.ac.kr";
const PYXIS_PREFIX = "/pyxis-api/1";
const COLLECTION = "2"; // 전체 장서
const ALLOWED_FIELDS = new Set(["all", "title", "author", "publisher"]);
const ALLOWED_SORTS = new Set(["score", "PUBLISH_YEAR", "TITLE", "AUTHOR"]);

// 표지 프록시로 통과시킬 호스트(접미사 매칭). 실제 Pyxis 데이터에 등장하는 것 + 흔한 서점.
// 아무 URL이나 열어주면 공개 이미지 프록시로 악용되므로 반드시 화이트리스트로 제한한다.
const COVER_HOSTS = [
  "aladin.co.kr",
  "kakaocdn.net",
  "pstatic.net",
  "kyobobook.co.kr",
  "yes24.com",
  "nl.go.kr",
  "chungbuk.ac.kr",
];

/**
 * 엣지 캐시 정책.
 * `fresh` = 이 시간 안이면 그대로 신선한 응답. 지나면 stale 을 즉시 주고 뒤에서 갱신한다.
 * 캐시 API 자체에는 HARD_TTL 만큼 보관시켜(=Cache-Control max-age) 만료로 지워지지 않게 한다.
 * (Workers Cache API 는 stale-while-revalidate 를 스스로 해주지 않으므로 직접 구현.)
 */
// 캐시 보관 기간. 길게 잡아두면 업스트림이 통째로 죽어도 한 번이라도 조회된 검색어는
// 계속 응답할 수 있다(신선도는 FRESH 로 따로 관리하므로 평소 동작에는 영향 없음).
const HARD_TTL = 2592000; // 30일
// items(권별 소장위치)는 대출상태가 아니라 "어느 서고에 꽂혀 있나"라서 거의 안 변한다.
// 길게 잡아야 검색 한 번에 20건씩 부르는 비용이 상쇄된다.
const FRESH = { search: 180, biblio: 1800, cover: 604800, items: 21600 };

// 릴레이는 신뢰할 수 있으니 넉넉히, 직접 호출은 실패가 곧 6초 낭비라 짧게 끊는다.
const RELAY_TIMEOUT_MS = 8000;
const DIRECT_TIMEOUT_MS = 2500;
const COVER_TIMEOUT_MS = 6000; // 표지 프록시(도서관이 아니라 서점 CDN 이라 별개)

// 보안 헤더. CSP는 외부 표지(img https:)와 인라인 onerror/style('unsafe-inline')을
// 허용해 앱이 깨지지 않게 하면서, 외부 스크립트·object·클릭재킹은 막는다.
const SECURITY = {
  "Content-Security-Policy":
    "default-src 'self'; base-uri 'self'; object-src 'none'; " +
    "frame-ancestors 'none'; form-action 'self'; " +
    // blob: 은 대출목록 캔버스로 만든 PNG 미리보기용.
    "img-src 'self' https: data: blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self' 'unsafe-inline'; connect-src 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

function json(data, { status = 200, fresh = 0, route = null } = {}) {
  // 브라우저용 Cache-Control. swr 을 넉넉히 줘서 재방문 시 네트워크를 기다리지 않게 한다.
  const cc = fresh
    ? `public, max-age=${fresh}, stale-while-revalidate=${fresh * 8}`
    : "no-store";
  const res = new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cc,
      ...SECURITY,
    },
  });
  // 엣지 캐시가 "언제까지 신선한지" 판단할 근거. 캐시에 저장할 때만 의미가 있다.
  if (fresh) res.headers.set("x-cbnu-fresh", String(fresh));
  // 어느 경로로 받아왔는지. 릴레이가 조용히 죽어 direct 로만 돌고 있는지 바로 보인다.
  if (route) res.headers.set("x-cbnu-route", route);
  return res;
}

/** 캐시에 넣을 사본. 오래 보관되도록 max-age 를 늘리고 저장 시각을 박아둔다. */
function forCache(res) {
  const copy = new Response(res.body, res);
  copy.headers.set("Cache-Control", `public, max-age=${HARD_TTL}`);
  copy.headers.set("x-cbnu-at", String(Date.now()));
  return copy;
}

/** 캐시에서 꺼낸 사본을 브라우저용 헤더로 되돌린다. */
function fromCache(hit, state) {
  const res = new Response(hit.body, hit);
  const fresh = +res.headers.get("x-cbnu-fresh") || FRESH.search;
  const at = +res.headers.get("x-cbnu-at") || 0;
  // 업스트림이 오래 죽어 있으면 꽤 묵은 캐시가 나갈 수 있다. 몇 초짜리 자료인지
  // 알려주면 프론트가 "N일 전 정보" 같은 안내를 띄울 수 있다.
  if (at) res.headers.set("x-cbnu-age", String(Math.floor((Date.now() - at) / 1000)));
  res.headers.delete("x-cbnu-at");
  res.headers.set(
    "Cache-Control",
    `public, max-age=${fresh}, stale-while-revalidate=${fresh * 8}`
  );
  res.headers.set("x-cbnu-cache", state);
  return res;
}

/** 저장된 캐시 사본이 아직 신선한가. */
function isFresh(hit) {
  const at = +hit.headers.get("x-cbnu-at") || 0;
  const fresh = +hit.headers.get("x-cbnu-fresh") || FRESH.search;
  return Date.now() - at < fresh * 1000;
}

/**
 * 업스트림 호출 — **한국 릴레이 우선, Cloudflare 직접 호출은 예비용.**
 *
 * 충북대 방화벽이 Cloudflare 엣지에서 오는 연결을 조용히 드롭한다.
 * 실측(2026-10-25, 25초 간격 14회): 엣지 8/14(57%)·실패는 전부 6초 타임아웃,
 * 한국 일반 IP 14/14(100%). 그래서 한국에 둔 릴레이(relay/relay.mjs)로 나가고,
 * 릴레이가 죽었을 때만 직접 호출로 떨어진다(0%보다는 57%가 나으므로).
 *
 * 실패·타임아웃 시 UpstreamError 를 throw.
 */
async function upstreamGet(path, env, meta) {
  const full = PYXIS_PREFIX + path;
  const tried = [];

  // 1순위: Durable Object 경유. 이유는 아래 Upstream 클래스 주석 참고.
  if (env?.UPSTREAM) {
    try {
      const out = await viaDO(env, UPSTREAM_ORIGIN + full);
      if (meta) meta.route = "do";
      return out;
    } catch (err) {
      tried.push(`do(${err.name}: ${err.message})`);
    }
  }

  if (env?.RELAY_BASE && env?.RELAY_SECRET) {
    try {
      const out = await viaRelay(env, full);
      if (meta) meta.route = "relay";
      return out;
    } catch (err) {
      tried.push(`relay(${err.name}: ${err.message})`);
    }
  } else {
    tried.push("relay(미설정)");
  }

  try {
    const out = await viaDirect(full);
    if (meta) meta.route = "direct";
    return out;
  } catch (err) {
    tried.push(`direct(${err.name}: ${err.message})`);
  }

  throw new UpstreamError(tried.join(" | "));
}

class UpstreamError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpstreamError";
  }
}

/**
 * Durable Object 를 거쳐 업스트림을 부른다.
 *
 * 왜 이게 되는가: 충북대 방화벽은 Worker 의 일반 서브리퀘스트 경로를 드롭하지만,
 * DO 안에서 나가는 연결은 타지 않는다. 같은 서울(ICN) colo 인데도 그렇다.
 * 실측(2026-10-25, 질의를 매번 바꿔 캐시 배제, 교대 호출 20회×5세트):
 *
 *   세트 1: 직접  0/20   DO 20/20      세트 4: 직접  0/20   DO 20/20
 *   세트 2: 직접  0/20   DO 20/20      세트 5: 직접 20/20   DO 20/20
 *   세트 3: 직접 20/20   DO 20/20
 *   → 직접 60/100, DO 100/100. 직접이 전멸한 구간 전부에서 DO 는 무손실.
 *
 * 지연 차이는 1ms 수준이라 사실상 없다.
 *
 * 주의 ① DO 의 위치는 **생성 시점에 고정**된다. 해외에서 온 첫 요청이 DO 를 해외에
 *   만들어 버리면 그 DO 는 계속 해외에 남아 차단을 탄다(해외 엣지는 0~25%).
 *   그래서 항상 locationHint "apac" 을 준다.
 * 주의 ② DO 하나는 요청을 순차 처리하므로 풀로 나눠 동시성을 확보한다.
 */
const DO_POOL = 8;
const DO_TIMEOUT_MS = 8000;

function pathHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

async function viaDO(env, targetUrl) {
  const id = env.UPSTREAM.idFromName(`kr-${pathHash(targetUrl) % DO_POOL}`);
  const stub = env.UPSTREAM.get(id, { locationHint: "apac" });
  const res = await stub.fetch("https://upstream/", {
    headers: { "x-target": targetUrl },
  });
  if (!res.ok) throw new Error(`do ${res.status}`);
  return res.json();
}

/** 업스트림 호출만 담당하는 DO. 상태를 저장하지 않는다. */
export class Upstream {
  async fetch(request) {
    const target = request.headers.get("x-target");
    if (!target) return new Response("no target", { status: 400 });
    try {
      const res = await fetch(target, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0 (cbnul-lite proxy)",
        },
        signal: AbortSignal.timeout(DO_TIMEOUT_MS),
      });
      return new Response(res.body, {
        status: res.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    } catch (err) {
      // 상위가 릴레이·직접 호출로 넘어갈 수 있게 실패를 상태코드로 알린다.
      return new Response(JSON.stringify({ error: err.name }), { status: 599 });
    }
  }
}

/** 한국 릴레이 경유. 요청마다 HMAC 서명(타임스탬프 포함)을 붙인다. */
async function viaRelay(env, path) {
  const ts = String(Date.now());
  const sig = await hmacHex(env.RELAY_SECRET, `${ts}\n${path}`);
  const res = await fetch(env.RELAY_BASE.replace(/\/+$/, "") + path, {
    headers: {
      Accept: "application/json",
      "x-cbnu-ts": ts,
      "x-cbnu-sig": sig,
    },
    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`relay ${res.status}`);
  return res.json();
}

/** Cloudflare 엣지에서 도서관으로 직접. 자주 막히므로 짧게 끊는다. */
async function viaDirect(path) {
  const res = await fetch(UPSTREAM_ORIGIN + path, {
    headers: {
      Accept: "application/json",
      // 도서관 서버가 가끔 빈 UA 를 막으므로 평범한 값을 보낸다.
      "User-Agent": "Mozilla/5.0 (cbnul-lite proxy)",
    },
    cf: { cacheTtl: 180, cacheEverything: true },
    signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  return res.json();
}

async function hmacHex(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function handleSearch(url, env, ctx) {
  const meta = {};
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ error: "검색어가 비어 있습니다." }, { status: 400 });

  const field = ALLOWED_FIELDS.has(url.searchParams.get("field"))
    ? url.searchParams.get("field")
    : "all";
  const size = Math.min(Math.max(+url.searchParams.get("size") || 20, 1), 50);
  const page = Math.max(+url.searchParams.get("page") || 1, 1);
  const offset = (page - 1) * size;
  const sort = ALLOWED_SORTS.has(url.searchParams.get("sort"))
    ? url.searchParams.get("sort")
    : "score";
  const order = url.searchParams.get("order") === "ASC" ? "ASC" : "DESC";

  // Pyxis 값 형식: 매치타입(k) | 연산자(a) | 검색어
  const value = `k|a|${q}`;
  const params = new URLSearchParams({
    [field]: value,
    facet: "false",
    fuzzy: "false",
    max: String(size),
    offset: String(offset),
    isForPyxis3: "true",
  });
  if (sort !== "score") {
    params.set("sort", sort);
    params.set("order", order);
  }

  const raw = await upstreamGet(
    `/collections/${COLLECTION}/search?${params.toString()}`,
    env,
    meta
  );
  const data = raw?.data;
  const list = data && typeof data === "object" ? data.list || [] : [];
  const total =
    data && typeof data === "object" && typeof data.totalCount === "number"
      ? data.totalCount
      : 0;

  // 자료유형 우선순위로 페이지 내 재정렬: 국내단행본 → (전자책·서양서·기타 단행본) → 나머지.
  // (Pyxis 정렬 결과를 유형 묶음으로만 재배치, 묶음 안 순서는 유지 = 안정 정렬)
  const items = list.map(normalizeBiblio);
  items.sort((a, b) => typeRank(a.type) - typeRank(b.type));

  // 권별 소장위치(보존서고 여부)를 붙인다. 이것만 검색 응답에 없어서 건별로 더 불러야 한다.
  // 개별 캐시가 6시간이라 평소엔 거의 캐시 히트고, 실패한 건은 조용히 추정값으로 남는다.
  const placed = await mapLimited(items, ITEMS_CONCURRENCY, async (it) => {
    // 서가에서 찾을 실물이 없으면(전자책 등) 소장위치를 물어볼 이유가 없다.
    if (!it.holdings.some(hasPhysical)) return true;
    const raw = await fetchItems(it.id, env, ctx);
    if (!raw) return false;
    applyPlaces(it.holdings, raw);
    return true;
  });
  // 한 건이라도 못 받았으면 곧 다시 시도하도록 신선도를 짧게 준다(추정값이 굳지 않게).
  const complete = placed.every(Boolean);

  return json(
    { total, page, size, items },
    { fresh: complete ? FRESH.search : 30, route: meta.route }
  );
}

// 자료유형 정렬 순위(작을수록 먼저).
function typeRank(type) {
  const t = type || "";
  if (t === "국내단행본") return 0;
  if (t === "전자책" || t.includes("단행본")) return 1; // 전자책·서양서단행본·기타 단행본
  return 2; // 정기간행물·학위논문·비도서 등
}

/**
 * 한 자료의 소장위치만. 대출 목록에 미리 담아둔 책(=검색 응답 스냅샷)이
 * 이 기능보다 먼저 담긴 것이면 보존서고 표시가 빠져 있어서, 목록을 열 때 채워 넣는다.
 */
const shelfFields = (r) => ({ shelf: r ? r.n : null, shelfApprox: r ? !r.exact : false });

async function handleItems(id, env, ctx, callNo) {
  if (!/^\d+$/.test(id)) return json({ error: "잘못된 id" }, { status: 400 });
  const raw = await fetchItems(id, env, ctx);
  if (!raw) {
    return json({ error: "소장 정보를 가져오지 못했습니다." }, { status: 503 });
  }
  const byBranch = copiesByBranch(raw);
  const places = {};
  for (const [branch, copies] of byBranch) {
    const list = summarizePlaces(copies);
    if (!list) continue;
    places[branch] = {
      place: list[0].name,
      preserved: list[0].preserved,
      request: list[0].request,
      otherPlaces: list.slice(1).map((p) => p.name),
      // 청구기호를 같이 보내 준 경우에만 책장 번호까지. (목록에 이미 담긴 책 보정용)
      ...shelfFields(
        callNo && branch === "중앙도서관" && !list[0].preserved && !HAS_FLOOR.test(list[0].name)
          ? shelfOf(callNo)
          : null
      ),
    };
  }
  return json({ id, places }, { fresh: FRESH.items });
}

async function handleBiblio(id, env) {
  const meta = {};
  if (!/^\d+$/.test(id)) return json({ error: "잘못된 id" }, { status: 400 });
  const raw = await upstreamGet(`/biblios/${id}?isForPyxis3=true`, env, meta);
  const rec = raw?.data?.list?.[0];
  if (!rec) return json({ error: "자료를 찾을 수 없습니다." }, { status: 404 });

  return json(
    {
      id,
      title: rec.titleStatement || "",
      author: rec.author || "",
      publication: rec.publication || "",
      isbn: rec.isbn || null,
      thumbnail: cleanThumb(rec.thumbnail),
      type: rec.biblioType?.name || rec.materialType?.name || "",
      // content 는 책 소개가 아니라 MARC 레코드라 파싱해서 의미있는 항목만.
      marc: parseMarc(rec.content),
    },
    { fresh: FRESH.biblio, route: meta.route }
  );
}

/**
 * 표지 이미지 프록시.
 * 목적은 두 가지 — ① 대출목록 이미지를 만들 때 캔버스가 오염(tainted)되지 않게
 * 같은 출처로 이미지를 받아오고(다른 출처 이미지를 그리면 toBlob 이 SecurityError),
 * ② 엣지에 오래 캐싱해 표지 로딩을 빠르게 한다.
 * 화이트리스트 호스트만 통과시켜 공개 이미지 프록시로 악용되는 걸 막는다.
 */
async function handleCover(url) {
  const raw = url.searchParams.get("u") || "";
  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: "잘못된 주소" }, { status: 400 });
  }
  if (target.protocol !== "https:") {
    return json({ error: "https 만 허용" }, { status: 400 });
  }
  const host = target.hostname.toLowerCase();
  const allowed = COVER_HOSTS.some(
    (h) => host === h || host.endsWith("." + h)
  );
  if (!allowed) return json({ error: "허용되지 않은 출처" }, { status: 403 });

  const up = await fetch(target.toString(), {
    headers: { Accept: "image/*", "User-Agent": "Mozilla/5.0 (cbnul-lite proxy)" },
    cf: { cacheTtl: FRESH.cover, cacheEverything: true },
    signal: AbortSignal.timeout(COVER_TIMEOUT_MS),
  });
  const type = up.headers.get("content-type") || "";
  if (!up.ok || !type.startsWith("image/")) {
    return json({ error: "표지를 가져오지 못했습니다." }, { status: 404 });
  }
  const res = new Response(up.body, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Cache-Control": `public, max-age=${FRESH.cover}, immutable`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
  res.headers.set("x-cbnu-fresh", String(FRESH.cover));
  return res;
}

/**
 * Pyxis 의 content(MARC JSON)를 사람이 읽을 서지정보로 변환.
 * data field 구조: [tag, ind1, ind2, [[subcode, value], ...]]
 * control field 구조: [tag, value]
 */
function parseMarc(content) {
  let m;
  try {
    m = typeof content === "string" ? JSON.parse(content) : content;
  } catch {
    return null;
  }
  if (!m || !Array.isArray(m.fields)) return null;
  const fields = m.fields;
  const df = (tag) => fields.filter((f) => f[0] === tag);
  const subs = (f) => (Array.isArray(f[3]) ? f[3] : []);
  const sv = (f, ...codes) =>
    subs(f)
      .filter((s) => !codes.length || codes.includes(s[0]))
      .map((s) => s[1])
      .join(" ");
  const first = (tag, ...codes) => {
    const f = df(tag)[0];
    return f ? sv(f, ...codes).trim() : "";
  };
  const clean = (s) => s.replace(/\s*[\/:;,]\s*$/, "").trim();

  const subjects = [
    ...new Set(
      [...df("650"), ...df("653")].map((f) => clean(sv(f, "a"))).filter(Boolean)
    ),
  ];
  const links = df("856")
    .map((f) => ({ label: sv(f, "3") || sv(f, "z") || "관련 링크", url: sv(f, "u") }))
    // http(s) 링크만 허용 (javascript:/data: 등 위험 스킴 차단)
    .filter((l) => /^https?:\/\//i.test(l.url));

  return {
    physical: clean(first("300")), // 형태사항 (예: 215 p. ; 22 cm)
    series: clean(first("490", "a") || first("440", "a")), // 총서
    abstract: first("520", "a"), // 초록/책소개 (있을 때만)
    toc: first("505", "a"), // 목차
    subjects,
    links,
  };
}

/**
 * 표지 URL 정리.
 * - 절대 URL(알라딘·네이버·카카오 등): http→https 로 통일해 그대로 사용.
 * - 상대경로(도서관 자체 스캔본 /attachments/...): 외부에서 직접 접근이 안 되므로
 *   null 처리해 placeholder 로 대체한다. (404 방지)
 */
function cleanThumb(u) {
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u.replace(/^http:\/\//i, "https://");
  return null;
}

/**
 * 중앙도서관 청구기호(KDC 분류번호) → 층/자료실 위치.
 * (현장 안내판 기준. 중앙도서관에만 적용 — 타 분관은 건물이 달라 알 수 없음.)
 *   000 총류·100 철학·600 예술 → 4층 4-3·4
 *   400 자연·500 기술          → 4층 4-1·2
 *   200 종교                   → 3층 3-3
 *   300 사회과학               → 3층 3-3·4
 *   700 언어·900 역사          → 3층 3-1
 *   800 문학                   → 3층 3-2
 *   서양서(저자기호가 로마자) → 전 주제 4층 4-3·4
 */
const KDC_FLOOR = {
  0: { floor: "4층", room: "4-3·4 자료실" },
  1: { floor: "4층", room: "4-3·4 자료실" },
  2: { floor: "3층", room: "3-3 자료실" },
  3: { floor: "3층", room: "3-3·4 자료실" },
  4: { floor: "4층", room: "4-1·2 자료실" },
  5: { floor: "4층", room: "4-1·2 자료실" },
  6: { floor: "4층", room: "4-3·4 자료실" },
  7: { floor: "3층", room: "3-1 자료실" },
  8: { floor: "3층", room: "3-2 자료실" },
  9: { floor: "3층", room: "3-1 자료실" },
};

function shelfLocation(callNo) {
  if (!callNo) return null;
  const s = callNo.trim();
  // 별치기호(P=정기간행물, R=참고 등)로 시작하면 일반 서가와 위치가 달라 추정하지 않는다.
  if (/^[A-Za-z]{1,3}\s+\d/.test(s)) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(\S*)/);
  if (!m) return null;
  // 저자기호가 로마자면 서양서 → 전 주제 4층 4-3·4
  if (/^[A-Za-z]/.test(m[2])) return { floor: "4층", room: "4-3·4 자료실" };
  return KDC_FLOOR[+m[1][0]] || null;
}

/* ---------- 권별 소장위치(보존서고 판별) ---------- */

/**
 * 왜 검색 결과만으로는 부족한가.
 *
 * 검색 응답의 branchVolumes 에는 분관 이름("중앙도서관")과 청구기호밖에 없다.
 * 그런데 같은 중앙도서관이라도 책은 개가식 서가(단행본 서고)에 있을 수도,
 * **보존서고**에 있을 수도 있다. 보존서고 책은 서가에 꽂혀 있지 않아서
 * 신청해야 꺼내 준다 — 청구기호만 보고 3층에 올라가면 영영 못 찾는다.
 *
 * 청구기호로는 구분이 불가능하다(실측: 표본 1,268권에서 단행본 서고와 제2보존서고
 * 둘 다 locationPrefix 가 없고 KDC 번호 형태도 똑같다. 그중 34%가 보존서고였다).
 * 그래서 권 단위 엔드포인트를 따로 불러 location.isPreserved 를 확인한다.
 */
const ITEMS_PATH = (id) => `/biblios/${id}/items?isForPyxis3=true`;

/**
 * 도서관 상세페이지 범례에서 확인한 서비스 코드(이름이 직관과 어긋나니 주의).
 *   ABSENT_BOOK_REPORT  서가에 없는 도서 확인 신청
 *   HOLD                예약도서신청
 *   FCL                 우선정리신청
 *   CCL                 보존서고도서신청   ← 캠퍼스간대출이 아니다
 *   PDL                 캠퍼스간대출
 */
const SVC_PRESERVED_REQUEST = "CCL";

/**
 * 검색 한 페이지에 권 조회가 20건 붙으므로 동시 호출 수를 묶어 둔다.
 * Workers 자체도 요청당 동시 연결 6개가 상한이라 더 벌려도 소용이 없고,
 * 도서관 서버에 한꺼번에 몰아치지 않는 편이 안전하다.
 */
const ITEMS_CONCURRENCY = 6;

/**
 * 서가에서 찾을 실물이 있는 소장인가(전자책은 권 조회를 건너뛴다).
 * Pyxis 가 hasItem 을 주면 그걸 믿고, 없으면 청구기호 유무로 본다.
 */
function hasPhysical(h) {
  if (typeof h.hasItem === "boolean") return h.hasItem;
  return !!h.callNo;
}

/** Promise.all 과 같지만 동시 실행 수를 limit 으로 묶는다. 결과 순서는 입력 순서. */
async function mapLimited(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, list.length) }, worker)
  );
  return out;
}

// 소장위치 이름에 이미 층이 적혀 있으면("2층 연속간행물") 청구기호 추정보다 그게 정확하다.
const HAS_FLOOR = /\d\s*층/;

/** 권 목록을 엣지 캐시에 끼고 가져온다. 실패하면 null(= 추정값으로 폴백). */
async function fetchItems(id, env, ctx) {
  const cache = caches.default;
  // 외부로 노출되지 않는 내부 전용 캐시 키.
  const key = new Request(`https://items.cbnu.internal/${id}`);

  const hit = await cache.match(key);
  if (hit && isFresh(hit)) {
    try {
      return await hit.json();
    } catch {
      /* 깨진 캐시는 무시하고 새로 받는다 */
    }
  }

  try {
    const raw = await upstreamGet(ITEMS_PATH(id), env, {});
    const body = new Response(JSON.stringify(raw), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${HARD_TTL}`,
        "x-cbnu-fresh": String(FRESH.items),
        "x-cbnu-at": String(Date.now()),
      },
    });
    const put = cache.put(key, body);
    if (ctx) ctx.waitUntil(put);
    else await put;
    return raw;
  } catch (err) {
    // 신선하지 않더라도 남아 있는 캐시가 추정값보다는 낫다.
    if (hit) {
      try {
        return await hit.json();
      } catch {
        /* 무시 */
      }
    }
    return null;
  }
}

/** 권 응답(분관 id 로 묶인 객체) → 분관 이름별 배열. */
function copiesByBranch(raw) {
  const out = new Map();
  const data = raw?.data;
  if (!data || typeof data !== "object") return out;
  for (const arr of Object.values(data)) {
    if (!Array.isArray(arr)) continue;
    for (const c of arr) {
      const name = c?.branch?.name;
      if (!name) continue;
      if (!out.has(name)) out.set(name, []);
      out.get(name).push(c);
    }
  }
  return out;
}

/**
 * 한 분관의 권들 → 소장위치 요약.
 * 같은 분관에 개가식·보존서고 사본이 섞여 있으면 **찾아갈 수 있는 쪽**을 대표로 올린다.
 */
function summarizePlaces(copies) {
  const seen = new Map();
  for (const c of copies) {
    const loc = c?.location || {};
    const name = (loc.name || "").trim();
    if (!name) continue;
    if (!seen.has(name)) {
      seen.set(name, { name, preserved: !!loc.isPreserved, request: false, n: 0 });
    }
    const e = seen.get(name);
    e.n++;
    if ((c.availableServices || []).includes(SVC_PRESERVED_REQUEST)) e.request = true;
  }
  const places = [...seen.values()];
  if (!places.length) return null;
  // 서가에 바로 있는 사본 우선 → 그 다음 사본 많은 순.
  places.sort((a, b) => (a.preserved ? 1 : 0) - (b.preserved ? 1 : 0) || b.n - a.n);
  return places;
}

/** normalizeBiblio 가 만든 holdings 에 실제 소장위치를 붙인다. */
function applyPlaces(holdings, raw) {
  const byBranch = copiesByBranch(raw);
  for (const h of holdings) {
    const places = summarizePlaces(byBranch.get(h.branch) || []);
    if (!places) continue; // 권 정보 없음 → 기존 추정값 그대로.
    const top = places[0];
    h.place = top.name;
    h.preserved = top.preserved;
    h.request = top.request;
    h.otherPlaces = places.slice(1).map((p) => p.name);
    // 보존서고이거나 위치 이름에 층이 이미 있으면 청구기호 추정 층은 치운다(오히려 오해를 부른다).
    if (top.preserved || HAS_FLOOR.test(top.name)) h.location = null;
    else applyShelf(h);
  }
  return holdings;
}

/**
 * 서가에 바로 꽂혀 있는 중앙도서관 책이면 몇 번 책장인지 본다.
 *
 * 책장 표는 그 방에서 직접 찍은 라벨이라, 걸리기만 하면 청구기호 추정보다 정확하다.
 * 그래서 걸렸을 땐 추정 층·자료실도 표 쪽 값으로 바꾼다 — 참고도서(R500~)처럼
 * 추정이 아예 안 되던 구간도 이걸로 위치가 생긴다.
 *
 * 보존서고 책에는 붙이지 않는다. 서가에 없으니 책장 번호가 의미가 없고,
 * 오히려 찾아가도 된다는 오해를 준다.
 */
function applyShelf(h) {
  if (h.branch !== "중앙도서관") return; // 표는 중앙도서관 것만 있다
  const r = shelfOf(h.callNo);
  if (!r) return;
  h.shelf = r.n;
  h.shelfApprox = !r.exact; // 라벨 구간 사이 빈틈을 메운 값 → 한 칸 어긋날 수 있다
  h.location = SHELF_PLACE;
}

/**
 * 대출상태 코드 표준화.
 * Pyxis 의 cStateCode 는 대출가능을 "READY" 로 주는데, 프론트는 "AVAILABLE"/
 * "NOT_AVAILABLE" 만 색으로 처리한다. 여기서 한 번에 표준 코드로 맞춘다.
 * (정확한 한글 상태 텍스트는 cState 로 그대로 전달되니 표시는 영향 없음.)
 */
function canonStateCode(code, text) {
  if (code === "READY" || code === "AVAILABLE") return "AVAILABLE";
  if (code === "NOT_AVAILABLE") return "NOT_AVAILABLE";
  // 알 수 없는 코드는 상태 텍스트로 추정 ("…가능" 이면 대출가능).
  if (typeof text === "string" && text.includes("가능")) return "AVAILABLE";
  return "NOT_AVAILABLE";
}

/** 검색 레코드에서 프론트가 쓰는 필드만 추린다. */
function normalizeBiblio(r) {
  return {
    id: r.id,
    title: r.titleStatement || "",
    author: r.author || "",
    publication: r.publication || "",
    isbn: r.isbn || null,
    thumbnail: cleanThumb(r.thumbnailUrl),
    type: r.biblioType?.name || r.materialType?.name || "",
    received: r.dateReceived || null,
    holdings: (r.branchVolumes || []).map((b) => {
      const callNo = b.volume && b.volume !== "-" ? b.volume : null;
      return {
        branch: b.name,
        state: b.cState, // "대출가능" / "대출불가" ... (표시용 원문)
        stateCode: canonStateCode(b.cStateCode, b.cState), // "AVAILABLE" / "NOT_AVAILABLE"
        callNo,
        // 층 안내판은 중앙도서관 전용이라 타 분관은 null.
        location: b.name === "중앙도서관" ? shelfLocation(callNo) : null,
        // 아래 다섯은 applyPlaces() 가 권 정보로 채운다. place/preserved 가 null 이면 확인 못 함.
        place: null,
        preserved: null,
        request: false,
        otherPlaces: [],
        shelf: null, // 몇 번 책장인지 (라벨을 읽어 둔 구간만)
        shelfApprox: false, // true 면 "그 근처" — 라벨 구간 사이에 떨어진 책
        // 권 조회를 건너뛸지 판단할 때만 쓰는 내부 신호. 프론트는 안 본다.
        hasItem: typeof b.hasItem === "boolean" ? b.hasItem : undefined,
      };
    }),
  };
}

/** 경로 → 실제 처리. 캐시 갱신에서도 같은 함수를 재사용한다. */
function route(url, env, ctx) {
  if (url.pathname === "/api/search") return handleSearch(url, env, ctx);
  if (url.pathname === "/api/cover") return handleCover(url);
  const mi = url.pathname.match(/^\/api\/items\/(.+)$/);
  if (mi) return handleItems(mi[1], env, ctx, url.searchParams.get("callNo"));
  const m = url.pathname.match(/^\/api\/biblio\/(.+)$/);
  if (m) return handleBiblio(m[1], env);
  return Promise.resolve(json({ error: "not found" }, { status: 404 }));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: SECURITY });
    }

    if (url.pathname.startsWith("/api/")) {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const hit = await cache.match(cacheKey);

      // 캐시가 있으면 신선하든 아니든 **즉시** 돌려준다. 오래됐으면 응답을 보낸 뒤
      // 백그라운드로 갱신(stale-while-revalidate) → 사용자는 업스트림을 기다리지 않는다.
      if (hit) {
        if (isFresh(hit)) return fromCache(hit, "HIT");
        ctx.waitUntil(
          route(url, env, ctx)
            .then((fresh) =>
              fresh.ok ? cache.put(cacheKey, forCache(fresh)) : null
            )
            .catch(() => {}) // 갱신 실패는 조용히 무시 (다음 요청에서 재시도)
        );
        return fromCache(hit, "STALE");
      }

      // Rate limit: 캐시 미스(=실제 업스트림 호출)에만 IP당 적용 → 일반 사용자엔 무영향,
      // 남용·도서관 서버 보호용. 바인딩 미가용 시 조용히 통과(부작용 방지).
      if (env.RATE_LIMITER) {
        const ip = request.headers.get("cf-connecting-ip") || "anon";
        try {
          const { success } = await env.RATE_LIMITER.limit({ key: ip });
          if (!success) {
            return json(
              { error: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." },
              { status: 429 }
            );
          }
        } catch (_) {
          /* 바인딩 문제 시 무시하고 진행 */
        }
      }

      try {
        const res = await route(url, env, ctx);
        // 성공 응답만 캐시에 저장(에러/빈검색 제외). 저장은 응답 반환을 막지 않게 비동기로.
        if (res.ok) {
          const store = forCache(res.clone());
          ctx.waitUntil(cache.put(cacheKey, store));
        }
        return res;
      } catch (err) {
        // 내부 사정(릴레이 주소·시도 내역)은 응답에 담지 않고 로그로만 남긴다.
        // `wrangler tail` 로 확인 가능.
        console.error("[upstream]", url.pathname, String(err));
        return json(
          {
            error: "도서관 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
            code: "UPSTREAM_UNREACHABLE",
            retryable: true,
          },
          { status: 503 }
        );
      }
    }

    // 정적 자산 (보안 헤더를 입혀 반환)
    const asset = await env.ASSETS.fetch(request);
    const out = new Response(asset.body, asset);
    for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v);
    return out;
  },
};
