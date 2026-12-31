/**
 * 책장 번호 안내 — 청구기호 → 몇 번 책장인가.
 *
 * 중앙도서관 서가 끝에는 "책장 번호 + 이 책장이 담는 청구기호 구간"이 붙어 있다.
 * 층만 알려주는 것보다 훨씬 좁혀 주므로, 라벨을 읽어 표로 옮겨 둔다.
 *
 * 출처: 사용자가 현장에서 찍은 영상(IMG_2984.MOV, 2026-12-31).
 *       ffmpeg 이 없어 AVFoundation 으로 프레임을 떠서 판독 — tools/video-sheet.swift 참고.
 *
 * 라벨 글자를 그대로 옮겼다. 딱 한 군데만 고쳤고, 근거는 이렇다:
 *
 *   책장 14 라벨은 "530.8 ㅈ216ㅇ ~ 530.8 ㅂ584ㄱ" 인데, 같은 530.8 안에서
 *   ㅈ 로 시작해 ㅂ 로 끝날 수는 없다(자모순 역행). 앞뒤 책장과 맞춰보면:
 *     13 끝 530.8 ㅇ962ㅇ → 14 시작 530.8 ㅈ216ㅇ   (ㅇ < ㅈ, 자연스러움)
 *     14 끝 ??? ㅂ584ㄱ   → 15 시작 532.8 ㅂ584ㄱ   (같은 책 = 경계)
 *   14 끝이 14 시작보다 뒤여야 하므로 분류번호는 532.8 일 수밖에 없다.
 *   → 14 끝을 532.8 ㅂ584ㄱ 로 둔다. 라벨의 "530.8" 이 오타다.
 *   (이 값이 틀렸더라도 14·15 는 바로 옆 책장이라 실무상 영향은 거의 없다.)
 *
 * 고치지 않은 것 — 라벨 표기 그대로:
 *   · 책장 22 "576 동계업계", 23 "577 동계공업" (KDC 표준 주제명과 다름).
 *
 * 아직 없는 것(= 해당 책은 책장 번호 없이 층만 나간다):
 *   · 책장 1~12 (500 ~ 530.1). 영상이 13번에서 끝난다.
 *   · 400번대(자연과학)를 비롯한 나머지 주제 전부.
 *   · 어느 자료실(4-1/4-2)인지 — 사용자도 불확실. 두 방에 걸쳐 번호가 이어지는 것으로 보여
 *     방 이름 없이 번호만 안내한다(지금도 500번대는 "4-1·2 자료실" 로 묶어 표시 중).
 */

/**
 * 이 표가 가리키는 자료실.
 *
 * 영상에 방 표시가 안 나왔고 사용자도 4-1 인지 4-2 인지 확신하지 못했다.
 * 다만 책장 번호가 13~27 로 이어지는 걸 보면 두 방에 걸쳐 번호가 연속이고,
 * 그러면 번호 자체가 방을 대신한다. 그래서 방을 특정하지 않고 둘을 묶어 쓴다
 * (KDC_FLOOR 의 500번대 값과 같은 문자열이라 표시가 어긋나지 않는다).
 */
export const SHELF_PLACE = { floor: "4층", room: "4-1·2 자료실" };

/** 한글 자모 순서. 저자기호 비교에 쓴다(Intl 에 기대지 않으려고 직접 둔다). */
const JAMO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";

/**
 * 청구기호 한 개를 비교 가능한 조각으로 쪼갠다.
 *   "R522.1059 ㄴ77ㄴ"  → { pre: "R",  num: 522.1059, mark: "ㄴ77ㄴ" }
 *   "530.8 ㅇ962ㅇ v.2" → { pre: "",   num: 530.8,    mark: "ㅇ962ㅇ" }
 * 숫자가 없으면 null(비교 불가).
 */
export function parseCall(s) {
  if (!s) return null;
  const t = String(s).trim();
  // 별치기호(R, DA, P …)가 앞에 붙는 두 가지 꼴을 모두 받는다: "R522.1" 과 "DA 911".
  const m = t.match(/^([A-Za-z]{1,3})?\s*(\d+(?:\.\d+)?)\s*(\S*)/);
  if (!m) return null;
  return { pre: (m[1] || "").toUpperCase(), num: parseFloat(m[2]), mark: m[3] || "" };
}

/**
 * 저자기호를 토큰 배열로. "ㅇ962ㅇ" → [["j",11],["n",962],["j",11]]
 * 자모는 자모 순서로, 숫자는 수로 비교해야 "ㄱ99" < "ㄱ100" 이 성립한다.
 */
function markTokens(mark) {
  const out = [];
  let i = 0;
  while (i < mark.length) {
    const c = mark[i];
    const j = JAMO.indexOf(c);
    if (j >= 0) {
      out.push(["j", j]);
      i++;
    } else if (c >= "0" && c <= "9") {
      let k = i;
      while (k < mark.length && mark[k] >= "0" && mark[k] <= "9") k++;
      out.push(["n", parseInt(mark.slice(i, k), 10)]);
      i = k;
    } else {
      // 그 밖의 글자는 코드포인트로. (드물지만 순서가 뒤집히지는 않게)
      out.push(["c", c.codePointAt(0)]);
      i++;
    }
  }
  return out;
}

/** 저자기호 비교. a<b 면 음수. */
function cmpMark(a, b) {
  const ta = markTokens(a);
  const tb = markTokens(b);
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i];
    const y = tb[i];
    if (!x) return -1; // 짧은 쪽이 앞 ("ㄱ77" < "ㄱ77ㄴ")
    if (!y) return 1;
    if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1; // 종류가 다르면 j < n < c
    if (x[1] !== y[1]) return x[1] < y[1] ? -1 : 1;
  }
  return 0;
}

/** 청구기호 비교. 별치기호가 다르면 비교 불가(null). */
function cmpCall(a, b) {
  if (!a || !b) return null;
  if (a.pre !== b.pre) return null;
  if (a.num !== b.num) return a.num < b.num ? -1 : 1;
  return cmpMark(a.mark, b.mark);
}

/**
 * 책장 표. from/to 는 라벨에 적힌 시작·끝 청구기호.
 * 한 책장이 떨어진 구간 둘을 담기도 한다(26번: 일반서 끝 + 참고도서 시작).
 */
export const SHELVES = [
  { n: 13, ranges: [["530.1 ㄱ239ㅇ", "530.8 ㅇ962ㅇ"]] },
  { n: 14, ranges: [["530.8 ㅈ216ㅇ", "532.8 ㅂ584ㄱ"]] }, // 라벨은 끝을 530.8 로 적었다(위 주석)
  { n: 15, ranges: [["532.8 ㅂ584ㄱ", "539.7 ㅂ946ㄷ"]] },
  { n: 16, ranges: [["539.7 ㅂ958ㄱ", "539.997 ㅇ582ㅅ"]] },
  { n: 17, ranges: [["539.997 ㅈ224ㅁ", "547.83 ㅇ552ㅋ"]] },
  { n: 18, ranges: [["547.9 ㅎ773ㅅ", "558.3 ㄴ66ㅎ"]] },
  { n: 19, ranges: [["558.3 ㅅ954ㅇ", "561.1 ㅍ56ㅎ"]] },
  { n: 20, ranges: [["561.1 ㅍ78ㅈ", "569 ㅇ816ㄱ"]] },
  { n: 21, ranges: [["569 ㅇ819ㄷ", "570.301 ㄷ52ㅎ"]] },
  { n: 22, ranges: [["570.301 ㅅ176ㅎ3", "576 ㅇ125ㅅ"]] },
  { n: 23, ranges: [["576 ㅇ238ㅁ", "592.023 ㅇ389ㅍ"]] },
  { n: 24, ranges: [["592.023 ㅇ472ㅇ", "594.5 ㄱ788ㅇ"]] },
  { n: 25, ranges: [["594.5 ㄱ825ㄴ", "598.1 ㅁ988ㅎ"]] },
  { n: 26, ranges: [["598.1 ㅂ134", "598.7"], ["R500", "R522.1 ㄴ77ㅅ"]] },
  { n: 27, ranges: [["R522.1059 ㄴ77ㄴ", "R542 ㅊ788ㄷ"]] },
].map((s) => ({
  n: s.n,
  ranges: s.ranges.map(([a, b]) => [parseCall(a), parseCall(b)]),
}));

/** 별치기호별로 구간을 번호순으로 늘어놓은 것. 빈틈 메우기에 쓴다. */
const SEGS = (() => {
  const by = new Map();
  for (const s of SHELVES) {
    for (const [from, to] of s.ranges) {
      if (!from || !to) continue;
      if (!by.has(from.pre)) by.set(from.pre, []);
      by.get(from.pre).push({ n: s.n, from, to });
    }
  }
  return by;
})();

/**
 * 청구기호 → { n: 책장 번호, exact: 라벨 구간 안인가 }. 표가 못 덮는 곳이면 null.
 *
 * 라벨에 적힌 시작·끝은 "그 책장의 첫 책 / 마지막 책"이라 양쪽 다 포함으로 본다.
 * 경계에 걸친 책(앞 책장 끝 == 뒤 책장 시작)은 앞 책장으로 보낸다. 바로 옆이라 상관없다.
 *
 * exact: false 가 왜 필요한가.
 * 라벨 값이 "구간"이 아니라 "책"을 가리키다 보니 책장 사이에 빈틈이 생긴다
 * (13 끝 530.8 ㅇ962ㅇ, 14 시작 530.8 ㅈ216ㅇ → 그 사이 ㅇ999 는 어디에도 안 걸린다).
 * 라벨을 찍은 뒤 들어온 책이 여기 떨어지므로 앞 책장으로 메우는데, 이건 추정이다.
 * 실제로 531.x 책들이 여기 떨어지는데 책장 14 의 주제 칸에는 530.8 하나뿐이라,
 * 15 의 맨 앞일 가능성도 있다. 그래서 화면에는 "근처"라고 밝혀서 보여준다.
 *
 * 표 전체의 바깥(13 시작 앞, 27 끝 뒤)은 메우지 않고 null 로 둔다 — 모르는 건 모른다고 한다.
 */
export function shelfOf(callNo) {
  const c = parseCall(callNo);
  if (!c) return null;
  // 서양서(로마자 저자기호)는 전 주제가 4층 4-3·4 자료실에 따로 꽂힌다.
  // 분류번호가 같아도 이 표의 서가가 아니다.
  if (/^[A-Za-z]/.test(c.mark)) return null;

  const segs = SEGS.get(c.pre);
  if (!segs) return null; // 별치기호가 표에 없음 (DA, P …)

  for (const s of segs) {
    if (cmpCall(c, s.from) >= 0 && cmpCall(c, s.to) <= 0) return { n: s.n, exact: true };
  }
  for (let i = 0; i < segs.length - 1; i++) {
    if (cmpCall(c, segs[i].to) > 0 && cmpCall(c, segs[i + 1].from) < 0) {
      return { n: segs[i].n, exact: false };
    }
  }
  return null;
}
