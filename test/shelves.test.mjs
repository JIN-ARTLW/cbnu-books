/**
 * 책장 번호 조회 검증.  실행:  npm test
 *
 * 왜 테스트를 두는가: 책장 표는 현장 라벨을 눈으로 옮겨 적은 데이터라 오타가 섞이기 쉽다.
 * 특히 "구간이 거꾸로" 같은 실수는 조용히 "해당 책장 없음"으로 떨어져서 눈에 안 띈다.
 * 실제로 책장 14 라벨 오류를 이 검사가 잡았다.
 */
import { shelfOf, parseCall, SHELVES } from "../src/shelves.js";
import { readFile } from "node:fs/promises";

let pass = 0;
const fails = [];
const eq = (got, want, why) => {
  if (got === want) pass++;
  else fails.push(`${why} — 받은 값 ${JSON.stringify(got)}, 기대 ${JSON.stringify(want)}`);
};
const t = (callNo, want, why) => {
  const r = shelfOf(callNo);
  eq(r ? r.n : null, want, `shelfOf(${JSON.stringify(callNo)}) ${why}`);
};
// 라벨 구간 안에서 나온 값인지(exact) 까지 보는 검사
const tx = (callNo, wantN, wantExact, why) => {
  const r = shelfOf(callNo);
  eq(r ? `${r.n}/${r.exact}` : null, `${wantN}/${wantExact}`, `shelfOf(${JSON.stringify(callNo)}) ${why}`);
};

// ── 라벨에 적힌 경계 자체가 그 책장으로 나와야 한다
t("530.1 ㄱ239ㅇ", 13, "13 시작");
t("530.8 ㅇ962ㅇ", 13, "13 끝");
t("530.8 ㅈ216ㅇ", 14, "14 시작");
t("532.8 ㅂ584ㄱ", 14, "14 끝 (15 시작과 같은 책 → 앞 책장)");
t("539.7 ㅂ946ㄷ", 15, "15 끝");
t("539.7 ㅂ958ㄱ", 16, "16 시작");
t("R522.1059 ㄴ77ㄴ", 27, "27 시작");
t("R542 ㅊ788ㄷ", 27, "27 끝");

// ── 구간 한가운데
t("534 ㄱ100ㄱ", 15, "도로공학");
t("550 ㅇ123ㅁ", 18, "기계공학");
t("567 ㄱ999ㅎ", 20, "통신공학");
t("594.5 ㄴ500ㄱ", 25, "요리");
t("R510 ㄱ1ㄱ", 26, "참고도서 앞쪽");
t("531 ㄱ1ㄱ", 14, "530.8~532.8 사이 — 14 가 받는다");

// ── 분류번호가 같아 저자기호로만 갈리는 자리 (530.8 이 13·14 에 걸침)
t("530.8 ㄱ1ㄱ", 13, "ㄱ은 맨 앞 → 13");
tx("530.8 ㅇ999ㅎ", 13, false, "13 끝과 14 시작 사이 빈틈 → 앞 책장(13), 확정 아님");
t("530.8 ㅈ999ㅎ", 14, "14 안");

// ── 저자기호 정렬: 숫자는 수로, 자모는 자모순
t("569 ㅇ816ㄱ", 20, "20 끝");
t("569 ㅇ819ㄷ", 21, "21 시작");
t("569 ㅇ99ㄱ", 20, "ㅇ99 < ㅇ816 — 문자열이 아니라 수로 비교해야 한다");
tx("569 ㅇ817ㄱ", 20, false, "20 끝과 21 시작 사이 빈틈 → 앞 책장(20), 확정 아님");
tx("531.1 ㅊ298ㄱ6", 14, true, "530.8~532.8 은 14 구간 안 → 확정");
tx("567 ㄱ837ㅌ", 20, true, "구간 한가운데 → 확정");

// ── 표 밖이면 조용히 null (틀린 번호를 주느니 모른다고 한다)
t("911.05 ㄱ513ㅎ", null, "역사 — 표에 없는 주제");
t("598.9 ㄱ1ㄱ", null, "26 끝을 넘음 — 표 바깥은 메우지 않는다");
t("520 ㄱ1ㄱ", null, "13 시작보다 앞 — 책장 1~12 미확보 구간");
t("R600 ㄱ1ㄱ", null, "R 이지만 27 끝을 넘음");
t("DA 911 ㅎ269ㅎ", null, "별치기호 DA — 비교 대상 아님");
t("", null, "빈 값");
t(null, null, "null");
t("표지없음", null, "숫자 없음");
t("530.8 Smith", null, "서양서(로마자 저자기호) — 4-3·4 자료실이라 이 표 밖");
t("550 Johnson", null, "서양서");

// ── 권차·복본기호가 붙어도 된다
t("594.5 ㄴ500ㄱ v.2", 25, "권차 무시");
t("550 ㅇ123ㅁ c.2", 18, "복본 무시");

// ── parseCall 자체
eq(JSON.stringify(parseCall("R522.1059 ㄴ77ㄴ")), JSON.stringify({ pre: "R", num: 522.1059, mark: "ㄴ77ㄴ" }), "parseCall 별치기호");
eq(JSON.stringify(parseCall("530.8 ㅇ962ㅇ")), JSON.stringify({ pre: "", num: 530.8, mark: "ㅇ962ㅇ" }), "parseCall 일반");

// ── 표 정합성: 모든 구간이 오름차순이고, 책장끼리 번호가 이어지는가
for (const s of SHELVES) {
  for (const [a, b] of s.ranges) {
    if (!a || !b) { fails.push(`책장 ${s.n}: 구간 파싱 실패`); continue; }
    if (a.pre !== b.pre) { fails.push(`책장 ${s.n}: 시작·끝 별치기호가 다름 (${a.pre} / ${b.pre})`); continue; }
    if (a.num > b.num) { fails.push(`책장 ${s.n}: 구간이 거꾸로 — 시작 ${a.num} > 끝 ${b.num}`); continue; }
    // 분류번호가 같으면 저자기호가 오름차순이어야 한다. shelfOf 로 간접 확인:
    const probe = shelfOf(`${a.pre}${a.num} ${a.mark}`);
    if (a.num === b.num && (!probe || probe.n !== s.n)) {
      fails.push(`책장 ${s.n}: 같은 번호 안에서 저자기호가 거꾸로 (${a.mark} ~ ${b.mark})`);
      continue;
    }
    pass++;
  }
  if (s.n !== SHELVES[0].n) {
    const prev = SHELVES.find((x) => x.n === s.n - 1);
    if (!prev) fails.push(`책장 ${s.n}: 앞 번호(${s.n - 1})가 표에 없다`);
    else pass++;
  }
}

// ── 원본 기록(data/shelves-500.json)과 코드 표가 어긋나지 않는가.
// 영상에서 옮겨 적은 쪽을 고쳤는데 코드만, 혹은 기록만 바뀌는 일을 막는다.
// 책장 14 끝은 의도적으로 다르다(라벨 오타 보정 — src/shelves.js 머리말 참고).
{
  const raw = JSON.parse(await readFile(new URL("../data/shelves-500.json", import.meta.url), "utf8"));
  const 예외 = new Set(["14:끝"]);
  for (const r of raw.책장) {
    const s = SHELVES.find((x) => x.n === r.n);
    if (!s) { fails.push(`책장 ${r.n}: 코드 표에 없다`); continue; }
    const want = [[r.시작, r.끝], ...(r.시작2 ? [[r.시작2, r.끝2]] : [])];
    if (want.length !== s.ranges.length) { fails.push(`책장 ${r.n}: 구간 개수가 다르다`); continue; }
    want.forEach(([a, b], i) => {
      const [ca, cb] = s.ranges[i];
      const norm = (x) => `${x.pre}${x.num} ${x.mark}`.trim();
      if (!예외.has(`${r.n}:시작`) && norm(parseCall(a)) !== norm(ca)) fails.push(`책장 ${r.n} 시작: 기록 "${a}" vs 코드 "${norm(ca)}"`);
      else if (!예외.has(`${r.n}:끝`) && norm(parseCall(b)) !== norm(cb)) fails.push(`책장 ${r.n} 끝: 기록 "${b}" vs 코드 "${norm(cb)}"`);
      else pass++;
    });
  }
}

for (const f of fails) console.log("실패  " + f);
console.log(`\n통과 ${pass} · 실패 ${fails.length}`);
process.exit(fails.length ? 1 : 0);
