/* TBM 충실도 판정 — 북마크로 safe.skons.net 화면 위에서 실행한다.
 *
 * - 로그인은 사이트에 이미 되어 있는 상태를 그대로 쓴다(아이디·비밀번호·토큰을 읽거나 보내지 않음).
 * - 사이트가 스스로 보내는 목록 요청의 조회조건(날짜·조직·승인여부)만 바꿔 넣고, 응답 내용을 받는다.
 * - 사진은 이 화면에서 직접 받고(10분 유효), 축소한 뒤 Claude API로 보낸다.
 * - API 키는 이 휴대폰 브라우저(localStorage)에만 저장한다.
 */
(() => {
  "use strict";
  if (window.__tbmJudge) { window.__tbmJudge.show(); return; }

  const VERSION = "2026-12-17b";
  const TEST = window.TBM_JUDGE_TEST || null;
  const SCRIPT_SRC = (document.currentScript && document.currentScript.src) || "";
  // 스크립트가 있는 폴더 (Netlify: 사이트 루트, GitHub Pages: /tbm-judge/)
  const BASE = TEST?.base || (SCRIPT_SRC ? new URL(".", SCRIPT_SRC).href.replace(/\/$/, "") : "");
  const TBM_PATH = "/safety-activity/tbm/";
  const LIST_RE = /\/safetyactivity\/tbmactivity\/\?/;
  const DETAIL_RE = /\/safetyactivity\/tbmactivity\/(\d+)\/?(?:\?|$)/;
  const STORE = "tbmJudge.settings";
  const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"]);
  const PRICE = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
  const KRW = 1400;
  const LIMIT_MIN = 25; // 승인된 건은 등록 후 이 시간(분)까지만 판정한다(수정할 시간을 남기려고)
  const WON_PER_ITEM = { "claude-opus-5-5": 90, "claude-sonnet-5-5": 35, "claude-haiku-5-5": 3 };
  const IMG_ORDER = ["작업장 전경", "현장위험성평가 입간판사진", "보호구 사진(안전모)", "보호구 사진(안전화)"];
  const DEFAULTS = {
    apiKey: "", model: "claude-opus-5-5", effort: "medium", concurrency: 4,
    includeApproved: false,
    company_name: "SKO", skt_area: "수도권", region_name: "치국설계", team_name: "강북치국설계팀",
  };

  const loadSettings = () => {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(STORE) || "{}"); } catch { /* 무시 */ }
    const fromBookmark = typeof window.TBM_JUDGE_KEY === "string" && window.TBM_JUDGE_KEY.startsWith("sk-ant-")
      ? { apiKey: window.TBM_JUDGE_KEY.replace(/\s+/g, "") } : {};
    return Object.assign({}, DEFAULTS, s, fromBookmark, TEST?.settings || {});
  };
  let settings = loadSettings();
  /* localStorage가 막히거나 가득 찬 경우를 대비해 IndexedDB에도 저장한다 */
  const idb = (mode, fn) => new Promise((resolve, reject) => {
    const req = indexedDB.open("tbmJudge", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("kv", mode);
      const r = fn(tx.objectStore("kv"));
      tx.oncomplete = () => resolve(r && r.result);
      tx.onerror = () => reject(tx.error);
    };
  });
  const idbGet = (key = STORE) => idb("readonly", (st) => st.get(key)).catch(() => null);
  const idbSet = (v, key = STORE) => idb("readwrite", (st) => st.put(v, key));

  /** 저장 → 성공하면 "", 실패하면 이유 문자열 */
  const saveSettings = async (s) => {
    settings = Object.assign({}, settings, s);
    if (TEST) return "";
    const errs = [];
    let ok = false;
    try {
      localStorage.setItem(STORE, JSON.stringify(settings));
      ok = JSON.parse(localStorage.getItem(STORE) || "{}").apiKey === settings.apiKey;
    } catch (e) { errs.push("localStorage: " + (e.name || e)); }
    try {
      await idbSet(JSON.stringify(settings));
      ok = ok || JSON.parse((await idbGet()) || "{}").apiKey === settings.apiKey;
    } catch (e) { errs.push("IndexedDB: " + (e.name || e)); }
    return ok ? "" : errs.join(", ") || "저장 후 다시 읽기 실패";
  };
  /* 오늘 판정한 결과 저장: 내용이 그대로인 건은 다시 API를 부르지 않는다. 날짜가 바뀌면 비운다. */
  const RESULTS = "tbmJudge.results";
  let saved = { date: "", items: {} }; // items: id → {fp, ai, at}
  const parseSaved = (t) => {
    try { const o = JSON.parse(t || "{}"); if (o.date === today() && o.items) return o; } catch { /* 무시 */ }
    return { date: today(), items: {} };
  };
  const loadSaved = async () => {
    let ls = null;
    try { ls = localStorage.getItem(RESULTS); } catch { /* 무시 */ }
    const a = parseSaved(ls), b = parseSaved(await idbGet(RESULTS));
    saved = { date: today(), items: b.items };
    for (const [id, x] of Object.entries(a.items)) if (!(saved.items[id]?.at > x.at)) saved.items[id] = x;
  };
  const putSaved = async (id, x) => {
    saved.items[id] = x;
    const t = JSON.stringify(saved);
    try { localStorage.setItem(RESULTS, t); } catch { /* 무시 */ }
    try { await idbSet(t, RESULTS); } catch { /* 무시 */ }
  };
  const maskKey = (k) => (k ? `…${k.slice(-4)}` : "");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  /* ───────── 사이트 요청 가로채기: 목록 조회조건 바꿔 넣기 + 응답 내용 받기 ───────── */
  const origFetch = window.fetch.bind(window);
  let active = false;
  let overrides = {};
  const waiters = [];

  const rewrite = (url) => {
    if (!active || !LIST_RE.test(url)) return url;
    const u = new URL(url, location.href);
    for (const [k, v] of Object.entries(overrides)) u.searchParams.set(k, v);
    return u.toString();
  };
  const deliver = (url, text) => {
    for (const w of [...waiters]) {
      if (!w.test(url)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      try { w.resolve(JSON.parse(text)); } catch (e) { w.reject(e); }
    }
  };
  const waitFor = (test, ms = 25000) => new Promise((resolve, reject) => {
    const w = { test, resolve, reject };
    waiters.push(w);
    setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) { waiters.splice(i, 1); reject(new Error("사이트 응답이 없습니다(시간 초과)")); }
    }, ms);
  });

  const XO = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    const u = rewrite(String(url));
    if (active && /tbmactivity/.test(u)) {
      this.addEventListener("load", () => {
        if (this.status !== 200) return;
        const t = this.responseType === "" || this.responseType === "text" ? this.responseText : JSON.stringify(this.response);
        deliver(u, t);
      });
    }
    return XO.call(this, method, u, ...rest);
  };
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = rewrite(url);
    if (u !== url) input = typeof input === "string" || input instanceof URL ? u : new Request(u, input);
    const res = await origFetch(input, init);
    if (active && /tbmactivity/.test(u) && res.ok) res.clone().text().then((t) => deliver(u, t)).catch(() => {});
    return res;
  };

  /* ───────── 화면 조작 ───────── */
  const findButton = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
  const findRow = (id) => [...document.querySelectorAll("tbody tr")].find((tr) => tr.querySelector("td")?.textContent.trim() === String(id));
  const closeDialog = async () => {
    for (let i = 0; i < 50; i++) {
      const btn = document.querySelector('[role="dialog"] button[aria-label="close"]');
      if (!btn) return;
      if (i % 10 === 0) btn.click();
      await sleep(100);
    }
  };

  const trace = [];
  let skippedOld = 0;
  const ageMin = (r) => (Date.now() - new Date(r?.created_at).getTime()) / 60000;
  /** 판정 대상: 대기 건 + (선택 시) 승인된 건 중 등록 후 25분 이내 */
  const isTarget = (r) => !!TEST?.allStatus || r.is_approved === "대기"
    || (settings.includeApproved && r.is_approved === "승인" && ageMin(r) <= LIMIT_MIN);
  async function collect(onDetail, log) {
    trace.length = 0; skippedOld = 0;
    const d = today();
    // 화면의 '전체'는 서버에서 빈 값이다. 설정에 '전체'라고 써도 빈 값으로 보낸다.
    const all = (v) => { const t = String(v ?? "").trim(); return t === "전체" ? "" : t; };
    overrides = {
      created_at_after: d, created_at_before: d,
      company_name: all(settings.company_name), skt_area: all(settings.skt_area),
      region_name: all(settings.region_name), team_name: all(settings.team_name),
      is_approved: settings.includeApproved || TEST?.allStatus ? "" : "대기",
    };
    active = true;
    try {
      const btn = findButton("검색");
      if (!btn) throw new Error("[검색] 버튼을 찾지 못했습니다. TBM 현황 화면에서 실행해 주세요.");
      let p = waitFor((u) => LIST_RE.test(u));
      btn.click();
      let body = await p;
      const rows = [];
      log(`${settings.includeApproved ? "오늘 등록" : "대기"} ${body.count}건 확인 (표 ${document.querySelectorAll("tbody tr").length}줄)`);
      for (;;) {
        await sleep(400);
        rows.push(...body.results);
        for (const r of body.results) {
          if (!isTarget(r)) { if (r.is_approved === "승인") skippedOld++; continue; }
          if (TEST?.limit && rows.length && Object.keys(cards).length >= TEST.limit) break;
          const tr = findRow(r.id);
          if (!tr) { log(`${r.id}: 화면 표에서 행을 찾지 못함 (표 ${document.querySelectorAll("tbody tr").length}줄)`); trace.push(`${r.id} 행 없음`); continue; }
          log(`${r.id} 상세 여는 중…`);
          const dp = waitFor((u) => { const m = u.match(DETAIL_RE); return !!m && m[1] === String(r.id); });
          tr.querySelector("td").click();
          const detail = await dp;
          await closeDialog();
          trace.push(`${r.id} 상세 OK`);
          onDetail(detail, rows);
        }
        if (!body.next) break;
        // 목록은 최신 등록순이다. 이 쪽의 마지막 건이 이미 시간이 지났으면 다음 쪽은 볼 필요가 없다.
        if (settings.includeApproved && !TEST?.allStatus && ageMin(body.results[body.results.length - 1]) > LIMIT_MIN) break;
        const nb = document.querySelector('button[aria-label="Go to next page"]');
        if (!nb) break;
        p = waitFor((u) => LIST_RE.test(u));
        nb.click();
        body = await p;
      }
      return rows;
    } finally {
      active = false;
    }
  }

  /* ───────── 사진: 받기 + 축소(세로로 긴 앱 체크리스트는 나눔) ───────── */
  async function loadPhoto(img) {
    const r = await origFetch(img.photo, { mode: "cors", credentials: "omit" });
    if (!r.ok) throw new Error(`사진 받기 실패 ${r.status} (${img.description})`);
    return r.blob();
  }
  async function toParts(blob, maxEdge = 1568) {
    const bmp = await createImageBitmap(blob);
    const { width: w, height: h } = bmp;
    const ranges = [];
    if (h > 2.2 * w) {
      const step = Math.round(w * 1.3), th = Math.round(w * 1.4);
      for (let top = 0; top < h; top += step) {
        ranges.push([top, Math.min(h, top + th)]);
        if (top + th >= h) break;
      }
    } else ranges.push([0, h]);
    return ranges.map(([t, b]) => {
      const sh = b - t, s = Math.min(1, maxEdge / Math.max(w, sh));
      const c = document.createElement("canvas");
      c.width = Math.round(w * s); c.height = Math.round(sh * s);
      c.getContext("2d").drawImage(bmp, 0, t, w, sh, 0, 0, c.width, c.height);
      return c.toDataURL("image/jpeg", 0.85).split(",")[1];
    });
  }

  /* ───────── 판정 ───────── */
  let CRITERIA = TEST?.criteria || null;
  async function loadCriteria() {
    if (CRITERIA) return CRITERIA;
    const r = await origFetch(`${BASE}/criteria.json?v=${Date.now()}`);
    if (!r.ok) throw new Error("점검기준(criteria.json)을 불러오지 못했습니다");
    CRITERIA = await r.json();
    return CRITERIA;
  }

  function buildSystem(c) {
    const rows = c.items.filter((i) => /^\d+$/.test(i.no))
      .map((i) => `${i.no}. [${i["구분"]}] ${i["점검항목"]} — 미흡 기준: ${i["미흡기준"]} (근거: ${i["판단근거"]})`).join("\n");
    return `당신은 통신 현장 TBM(작업 전 안전점검) 등록 건의 충실도를 점검하는 안전관리 보조자입니다.
TBM 1건의 등록 정보와 사진(작업장 전경, 입간판/체크리스트, 안전모, 안전화, 기타)을 보고 아래 점검기준(${c.version})으로 판정합니다.

[점검기준]
${rows}

[판정 방법]
- 기준에 해당하는 문제만 findings에 넣습니다. 문제가 없으면 result는 "적합", findings는 빈 목록.
- 하나라도 미흡이면 result는 "미흡". 미흡은 없고 애매한 항목만 있으면 "확인필요".
- 3번(안전화)은 명백히 안전화가 아닌 경우만 미흡이고, 애매하면 지적하지 않습니다.
- 5번은 높은 곳에 사람이 있는 경우에만 봅니다. 애매하면 확인필요.
- 6번: 등록한 작업유형과 사진의 실제 작업 장소가 다르면 미흡입니다. 사진이 어디인지 애매하면 확인필요.
  · 미흡: 옥상/옥탑으로 등록했는데 작업장 전경이 도로·평지·실내 등 옥상이 아닌 곳이고, 다른 사진에도 옥상이 없는 경우.
  · 미흡: 평지·실내 작업이나 현황 조사 등으로 등록했는데 사진의 작업 위치가 옥상·옥탑, 철탑 위, 맨홀 안 등인 경우.
  · 지적하지 않음(확인필요로도 두지 않음): 평지 작업끼리의 실내·실외·지하주차장·도로 차이. 작업유형은 정해진 목록에서 고르는데 지하주차장처럼 맞는 이름이 없는 장소가 있기 때문입니다.
  · C1 작업의 옥상·장비 문제는 7번으로만 지적하고 6번에 중복해서 넣지 않습니다.
- 7번은 '작업 위험등급'이 C1일 때만 봅니다. '시설물 위험등급'은 7번과 상관없습니다(작업 위험등급이 C2 이상이면 7번은 지적하지 않음). 전경이나 다른 사진의 작업 위치에 중계기·안테나·장비함·철탑·강관주 등 장비가 분명히 보이거나 옥상 등 위험 구간이면 미흡.
  · 사진에 실제로 보이는 것만 근거로 합니다. 작업명·작업내용에 '강관주', '중계기' 같은 말이 있어도 그것만으로 미흡이 아닙니다(신규 설치 자리 조사·기초설계일 수 있음).
  · 멀리 배경에 작게·흐릿하게 보이는 기둥이나 구조물은 장비로 보지 않습니다. 장비인지 애매하면 확인필요.
- 8~12번은 입간판(종이 체크리스트 사진 또는 앱 체크리스트 이미지)을 읽어 판단합니다.
  · 9번: 투입인원 칸에 손으로 쓴 이름은 서명으로 인정합니다. 인쇄·라벨·앱 입력 이름만 있고 서명이 없으면 미흡, 칸이 비어 있어도 미흡.
  · 11번: '공통사항' 칸에 체크가 하나도 없을 때만 미흡입니다. 공통사항에 체크가 하나라도 있으면 지적하지 않습니다. 혹서기·혹한기 용품, 현장특성 칸의 체크는 공통사항이 아닙니다.
  · 12번: 현장특성·건설장비·공통사항·혹서기·혹한기 칸 어디든 '기타'에 체크하고 괄호가 비어 있으면 미흡.
- 사진을 읽을 수 없어 판단이 안 되면 그 항목을 확인필요로 둡니다.
- reason은 '현재 상태'입니다. 지금 어떻게 되어 있는지만 25자 이내로 씁니다.
- fix는 '조치'입니다. 작성자가 무엇을 하면 기준에 맞는지 25자 이내로 씁니다.
  · 위험등급은 작업유형을 고르면 자동으로 정해져 따로 고칠 수 없습니다. 6·7번 조치는 "등급 수정"이라고 쓰지 말고 바꿀 작업유형 이름을 아래에서 골라 씁니다(이때는 40자까지).
    '일반 실외 평지 작업'(C2), '일반 실내 평지 작업'(C2), '옥상/옥탑 작업(추락위험 없음)'(C2), '옥상/옥탑 작업(추락위험)'(C3)
  예) 7번: reason "C1 등록, 전경에 옥탑 안테나" / fix "작업유형을 '옥상/옥탑 작업(추락위험 없음)'으로 변경"
      9번: reason "투입인원 이름만 인쇄, 서명 없음" / fix "투입인원 전원 서명 받기"
      11번: reason "공통사항 체크 없음" / fix "해당 공통사항 체크"
      12번: reason "현장특성 '기타' 체크, 내용 빈칸" / fix "'기타' 괄호에 내용 적기"
      6번: reason "옥상 작업 등록, 전경은 도로" / fix "옥상 전경 재촬영 또는 '일반 실외 평지 작업'으로 변경"
      4번: reason "후드티 착용" / fix "작업복으로 갈아입고 재촬영"
- 현장 작업자가 바로 알아듣도록 쉬운 말로 씁니다.`;
  }

  function summarize(d) {
    const w = d.work_id || {};
    const targets = Object.values(w.work_target_json_name || {}).join(", ") || w.work_target_text || "-";
    const facility = (w.facility_risks || []).map((f) => f.final_grade || "-").join(", ") || "-";
    const comp = (d.companion || []).length;
    return [
      `TBM ID: ${d.id}`,
      `작성자: ${w.worker_name} (${w.worker_team}), 동행자 ${comp}명 → 투입인원 ${comp + 1}명`,
      `작업유형: ${w.work_type} / 작업 위험등급: ${w.work_grade} / 시설물 위험등급: ${facility}`,
      `작업명: ${w.work_name} / 작업내용: ${w.work_content} / 무선국 구분: ${w.workinfo_type}`,
      `작업대상(국소): ${targets}`,
      `작업시간: ${w.work_start_datetime} ~ ${w.work_end_datetime}`,
      `현장 위험요소(입력): ${w.work_risk_desc_on_eye || "-"} / 해소방법(입력): ${w.work_risk_correct_action_on_eye || "-"}`,
    ].join("\n");
  }

  function ruleChecks(d, dupOf) {
    const w = d.work_id || {};
    const kinds = new Set((d.tbm_act_images || []).map((i) => i.description));
    const f = [], notes = [];
    if (!kinds.has("현장위험성평가 입간판사진")) f.push(["1", "미흡", "입간판 사진 없음", "체크리스트(입간판) 사진 첨부"]);
    if (!kinds.has("보호구 사진(안전모)")) f.push(["2", "확인필요", "안전모 사진 없음", "안전모 착용 사진 첨부"]);
    if (!kinds.has("보호구 사진(안전화)")) f.push(["3", "확인필요", "안전화 사진 없음", "안전화 착용 사진 첨부"]);
    if (!kinds.has("작업장 전경")) f.push(["6", "확인필요", "작업장 전경 사진 없음", "작업장 전경 사진 첨부"]);
    if (dupOf[d.id]) f.push(["중복", "미흡", `${dupOf[d.id]}과 같은 작업 중복 등록`, "중복 건 삭제"]);
    return { f, notes };
  }

  function findDuplicates(rows) {
    const groups = {};
    for (const r of rows) {
      const w = r.work_id || {};
      const key = JSON.stringify([w.worker_name, (w.work_start_datetime || "").slice(0, 10),
        [...(w.work_target_json || [])].sort().join("|") || w.work_target_text]);
      (groups[key] ||= []).push(r.id);
    }
    const dup = {};
    for (const ids of Object.values(groups)) {
      if (ids.length < 2) continue;
      const first = Math.min(...ids);
      for (const i of ids) if (i !== first) dup[i] = first;
    }
    return dup;
  }

  const SCHEMA = {
    type: "object",
    properties: {
      result: { type: "string", enum: ["적합", "미흡", "확인필요"] },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            no: { type: "string", description: "점검기준 번호" },
            level: { type: "string", enum: ["미흡", "확인필요"] },
            reason: { type: "string", description: "현재 상태(25자 이내)" },
            fix: { type: "string", description: "조치(25자 이내, 6·7번은 40자 이내)" },
          },
          required: ["no", "level", "reason", "fix"],
          additionalProperties: false,
        },
      },
    },
    required: ["result", "findings"],
    additionalProperties: false,
  };

  const usage = [];
  async function callClaude(system, content) {
    const s = settings;
    const body = {
      model: s.model, max_tokens: 8000,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content }],
      output_config: { effort: s.effort, format: { type: "json_schema", schema: SCHEMA } },
    };
    const headers = {
      "content-type": "application/json", "x-api-key": s.apiKey,
      "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true",
    };
    if (FALLBACK_MODELS.has(s.model)) { body.fallbacks = "default"; headers["anthropic-beta"] = "server-side-fallback-2026-07-01"; }
    let r;
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await origFetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
      if (r.status !== 429 && r.status !== 529 && r.status < 500) break;
      await sleep(2000 * (attempt + 1));
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) throw new Error("API 키가 맞지 않습니다(설정 확인)");
    if (!r.ok) throw new Error(`API 오류 ${r.status}: ${(j.error && j.error.message) || ""}`.slice(0, 140));
    usage.push([s.model, j.usage || {}]);
    if (j.stop_reason === "refusal") throw new Error("AI가 판정을 거절함");
    const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    try { return JSON.parse(text); } catch { throw new Error(`AI 응답 해석 실패 (${j.stop_reason})`); }
  }

  /** AI에 보내는 내용(입력값 + 사진 파일)이 바뀌었는지 비교하는 값. 사진 주소의 서명(? 뒤)은 매번 바뀌므로 뺀다. */
  const fingerprint = (d) => {
    const photos = (d.tbm_act_images || []).map((i) => `${i.description}=${String(i.photo).split("?")[0].split("/").slice(3).join("/")}`).sort();
    const t = `${summarize(d)}\n${photos.join("\n")}`;
    let a = 5381, b = 52711;
    for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); a = (a * 33) ^ c; b = (b * 31 + c) | 0; }
    return `${t.length}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
  };

  /** 사진을 한 번만 받아 d에 보관한다(화면 표시와 판정이 같이 씀) */
  async function loadPhotos(d) {
    if (d.__photos) return d.__photos;
    const imgs = [...(d.tbm_act_images || [])].sort((a, b) => {
      const ia = IMG_ORDER.indexOf(a.description), ib = IMG_ORDER.indexOf(b.description);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const photos = [];
    for (const img of imgs) photos.push({ img, blob: await loadPhoto(img) });
    d.__thumbs = photos.map((p) => ({ label: p.img.description, url: URL.createObjectURL(p.blob) }));
    return (d.__photos = photos);
  }

  async function judgeOne(d, criteria) {
    const content = [{ type: "text", text: summarize(d) }];
    for (const { img, blob } of await loadPhotos(d)) {
      const parts = await toParts(blob);
      content.push({ type: "text", text: `[사진: ${img.description}]` + (parts.length > 1 ? ` (${parts.length}조각, 위→아래 순)` : "") });
      for (const b64 of parts) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } });
    }
    content.push({ type: "text", text: "위 TBM 1건을 점검기준으로 판정하세요." });
    return callClaude(buildSystem(criteria), content);
  }

  function costKRW() {
    let usd = 0;
    for (const [m, u] of usage) {
      const [pi, po] = PRICE[m] || [4, 20];
      const cin = (u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0) + 0.05 * (u.cache_read_input_tokens || 0);
      usd += (cin * pi + (u.output_tokens || 0) * po) / 1e6;
    }
    return Math.round(usd * KRW);
  }

  /* ───────── 화면(UI) ───────── */
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
<style>
  *{box-sizing:border-box;font-family:-apple-system,"Malgun Gothic","Apple SD Gothic Neo",sans-serif}
  .panel,.panel *{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;touch-action:manipulation}
  input,select,textarea{-webkit-user-select:auto!important;user-select:auto!important;pointer-events:auto}
  .panel{pointer-events:auto;position:absolute;right:0;top:0;bottom:0;width:min(480px,100%);background:#f6f7f9;color:#1d2329;
    box-shadow:-4px 0 24px rgba(0,0,0,.25);display:flex;flex-direction:column;font-size:15px}
  .panel.min{top:auto;height:52px;width:auto;left:auto;border-radius:12px 0 0 0}
  /* 휴대폰: 위쪽은 사이트 조회 화면이 보이게, 판정 창은 아래쪽 절반 */
  @media (max-width:700px){
    .panel{top:auto;left:0;right:0;width:100%;height:55%;border-radius:14px 14px 0 0;box-shadow:0 -4px 24px rgba(0,0,0,.25)}
    .panel.big{height:92%}
    .panel.min{left:auto;width:auto;height:52px;border-radius:12px 0 0 0}
    header{border-radius:14px 14px 0 0}
  }
  header{display:flex;align-items:center;gap:8px;padding:12px 14px;background:#1f3a5f;color:#fff}
  header b{flex:1;font-size:16px}
  header button{background:none;border:0;color:#fff;font-size:20px;padding:2px 6px;cursor:pointer}
  .body{flex:1;overflow:auto;padding:12px}
  .min .body{display:none}
  .row{display:flex;gap:8px;align-items:center;margin-bottom:10px}
  .go{flex:1;background:#1f6feb;color:#fff;border:0;border-radius:10px;padding:14px;font-size:17px;font-weight:700;cursor:pointer}
  .go:disabled{background:#8aa4c8}
  .seg{display:flex;margin-bottom:10px;border:1px solid #1f3a5f;border-radius:8px;overflow:hidden}
  .seg button{flex:1;border:0;background:#fff;color:#1f3a5f;padding:9px 6px;font-size:14px;cursor:pointer}
  .seg button.on{background:#1f3a5f;color:#fff;font-weight:700}
  .tm{display:inline-block;margin-top:4px;font-size:15px;font-weight:700}
  .tm.ok{color:#0969da}.tm.soon{color:#d1242f}.tm.end{color:#8c959f}
  .cond{font-size:13px;color:#57606a;margin-bottom:10px}
  .status{font-size:13px;color:#57606a;white-space:pre-line;margin:6px 0 10px}
  .sum{background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:10px;font-weight:600}
  .card{background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:10px;border-left:6px solid #aaa}
  .card.미흡{border-color:#d1242f}.card.확인필요{border-color:#d4a72c}.card.직접확인{border-color:#8250df}.card.적합{border-color:#2da44e}.card.대기중{border-color:#c0c4ca}
  .card .h{font-weight:700}
  .badge{display:inline-block;border-radius:6px;padding:1px 7px;font-size:13px;color:#fff;margin-left:4px}
  .b미흡{background:#d1242f}.b확인필요{background:#bf8700}.b직접확인{background:#8250df}.b적합{background:#2da44e}.b대기중{background:#8c959f}
  .f{margin-top:8px;padding-top:8px;border-top:1px dashed #d0d7de}
  .f .t{font-weight:600}.f .n{color:#57606a}.f .x{color:#0b5cad}
  .note{margin-top:6px;color:#8250df;font-size:13px}
  .photos{display:none;margin-top:8px;gap:6px;flex-wrap:wrap}.photos.on{display:flex}
  .photos figure{margin:0;width:calc(50% - 3px)}.photos img{width:100%;border-radius:6px}.photos figcaption{font-size:11px;color:#57606a}
  .lnk{font-size:13px;color:#0b5cad;background:none;border:0;padding:0;margin-top:6px;cursor:pointer}
  label{display:block;font-size:13px;color:#57606a;margin:10px 0 4px}
  input,select{width:100%;padding:10px;border:1px solid #d0d7de;border-radius:8px;font-size:16px;background:#fff}
  .err{color:#d1242f;font-size:14px;margin-top:10px;white-space:pre-line}
  .okmsg{color:#1a7f37;font-size:14px;margin-top:10px}
  .save{margin-top:14px;width:100%;background:#1f3a5f;color:#fff;border:0;border-radius:10px;padding:12px;font-size:16px}
  .hint{font-size:12px;color:#8c959f;margin-top:4px}
  .photos img{cursor:zoom-in}
  .viewer{position:fixed;inset:0;background:rgba(0,0,0,.93);pointer-events:auto;overflow:auto;z-index:10;touch-action:pan-x pan-y pinch-zoom;overscroll-behavior:contain;display:flex}
  .viewer img{display:block;margin:auto;flex:none;cursor:zoom-in}
  .viewer .vx{position:fixed;top:12px;right:12px;width:48px;height:48px;border:0;border-radius:24px;background:#fff;color:#111;font-size:22px;z-index:2}
  .viewer .vt{position:fixed;left:12px;bottom:12px;background:rgba(0,0,0,.65);color:#fff;font-size:13px;padding:6px 10px;border-radius:8px;pointer-events:none}
</style>
<div class="panel">
  <header><b>TBM 판정</b><button id="big" title="크게/작게">⇕</button><button id="cfg" title="설정">⚙</button><button id="min" title="접기">▁</button><button id="x" title="닫기">✕</button></header>
  <div class="body" id="body"></div>
</div>`;
  document.documentElement.appendChild(host);
  const $ = (sel) => root.querySelector(sel);
  /* 사진 크게 보기: 누르면 화면 전체, 다시 누르면 그 부분 확대/원래 크기, ✕ 또는 빈 곳을 누르면 닫힘 */
  const openViewer = (src, label) => {
    root.querySelector(".viewer")?.remove();
    const v = document.createElement("div");
    v.className = "viewer";
    v.innerHTML = `<img alt=""><button class="vx" aria-label="닫기">✕</button><div class="vt"></div>`;
    const im = v.querySelector("img");
    v.querySelector(".vt").textContent = `${label} · 사진을 누르면 확대`;
    let big = false, fit = 0;
    const onKey = (e) => { if (e.key === "Escape") close(); };
    const close = () => { v.remove(); window.removeEventListener("keydown", onKey, true); };
    im.onload = () => {
      const w = im.naturalWidth, h = im.naturalHeight, W = v.clientWidth, H = v.clientHeight;
      fit = h > 2.2 * w ? Math.min(W, 700) : Math.min(W, H * w / h); // 세로로 긴 체크리스트는 폭에 맞추고 스크롤
      im.style.width = fit + "px";
    };
    im.onclick = (e) => {
      const r = im.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      big = !big;
      im.style.width = (big ? fit * 2.5 : fit) + "px";
      im.style.cursor = big ? "zoom-out" : "zoom-in";
      const n = im.getBoundingClientRect();
      v.scrollLeft += n.left + fx * n.width - v.clientWidth / 2;
      v.scrollTop += n.top + fy * n.height - v.clientHeight / 2;
    };
    v.onclick = (e) => { if (e.target === v) close(); };
    v.querySelector(".vx").onclick = close;
    window.addEventListener("keydown", onKey, true);
    root.appendChild(v);
    im.src = src;
  };
  root.addEventListener("click", (e) => {
    const im = e.target.closest?.(".photos img");
    if (im) openViewer(im.src, im.closest("figure")?.querySelector("figcaption")?.textContent || "사진");
  });
  const panel = $(".panel"), bodyEl = $("#body");

  const cards = {}; // id → {detail, state, findings, notes}
  let running = false, lastReport = "", started = 0, runs = 0, lastStatus = "";

  const hm = (t) => new Date(t).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  const apText = (d) => (d.is_approved === "승인" && d.approval_process?.status === "자동승인" ? "자동승인" : d.is_approved);
  /** 승인 상태·등록 시각·남은 수정 시간. 파랑=수정 가능, 빨강=10분 이하, 회색=마감 */
  function timeHTML(d) {
    const out = [apText(d)];
    if (d.created_at) out.push(`${hm(d.created_at)} 등록`);
    let cls = "ok";
    if (d.edit_deadline) {
      const left = Math.floor((new Date(d.edit_deadline) - Date.now()) / 60000);
      cls = left < 0 ? "end" : left <= 10 ? "soon" : "ok";
      out.push(left < 0 ? "수정 마감" : `${hm(d.edit_deadline)}까지 수정 가능 (${left}분 남음)`);
    }
    return `<span class="tm ${cls}">${esc(out.join(" · "))}</span>`;
  }
  const srcText = (c) => (c.src === "saved" ? `저장된 결과(${hm(c.at)} 판정)` : c.src === "changed" ? "수정됨 → 새로 판정" : "");
  // 화면을 열어 둔 동안 남은 시간을 계속 맞춘다(사이트·API 요청 없음)
  setInterval(() => root.querySelectorAll("[data-tm]").forEach((e) => {
    const c = cards[e.dataset.tm];
    if (c) e.innerHTML = timeHTML(c.detail);
  }), 20000);

  function cardHTML(c) {
    const w = c.detail.work_id || {};
    const st = c.state;
    let html = `<div class="h">${esc(c.detail.id)} ${esc(w.worker_name)} ${esc(w.work_grade)} <span class="badge b${st}">${st}</span></div>
      <div class="n" style="font-size:13px;color:#57606a">${esc(w.work_name)}</div>
      <div data-tm="${esc(c.detail.id)}">${timeHTML(c.detail)}</div>${srcText(c) ? `<div class="n" style="font-size:13px;color:#57606a">${esc(srcText(c))}</div>` : ""}`;
    (c.findings || []).forEach((f, i) => {
      const [no, lv, now, fix] = f;
      const title = CRITERIA?.items.find((x) => x.no === no)?.["점검항목"];
      html += `<div class="f"><div class="t">${"①②③④⑤⑥⑦⑧⑨⑩"[i] || "-"} ${esc(no)}${/^\d+$/.test(no) ? "번" : ""} ${esc(title || "")}${lv === "확인필요" && st === "미흡" ? " (확인필요)" : ""}</div>
        <div class="n">현재: ${esc(now)}</div>${fix ? `<div class="x">조치: ${esc(fix)}</div>` : ""}</div>`;
    });
    (c.notes || []).forEach((n) => { html += `<div class="note">※ ${esc(n)}</div>`; });
    if (c.detail.__thumbs?.length) {
      html += `<button class="lnk" data-ph="${c.detail.id}">사진 보기 ▾</button><div class="photos" id="ph${c.detail.id}">` +
        c.detail.__thumbs.map((t) => `<figure><img src="${t.url}"><figcaption>${esc(t.label)}</figcaption></figure>`).join("") + `</div>`;
    }
    if (!running) html += ` <button class="lnk" data-re="${c.detail.id}" style="margin-left:12px">다시 판정 (약 ${wonPerItem()}원)</button>`;
    return html;
  }

  const wonPerItem = () => WON_PER_ITEM[settings.model] || 90;

  function renderMain(statusText = "") {
    const order = { 미흡: 0, 확인필요: 1, 직접확인: 2, 대기중: 3, 적합: 4 };
    const list = Object.values(cards).sort((a, b) => order[a.state] - order[b.state] || a.detail.id - b.detail.id);
    const cnt = (s) => list.filter((c) => c.state === s).length;
    const done = list.length && !running;
    bodyEl.innerHTML = `
      <div class="cond">${settings.apiKey ? `API 키 ${esc(maskKey(settings.apiKey))} · ` : `<b style="color:#d1242f">API 키 없음 → ⚙ 설정</b> · `}${esc(today())} · ${esc(settings.company_name)} / ${esc(settings.skt_area || "전체")} / ${esc(settings.region_name || "전체")} / ${esc(settings.team_name || "전체")}</div>
      <div class="seg"><button data-inc="0" class="${settings.includeApproved ? "" : "on"}" ${running ? "disabled" : ""}>대기만</button><button data-inc="1" class="${settings.includeApproved ? "on" : ""}" ${running ? "disabled" : ""}>승인 건도 (등록 ${LIMIT_MIN}분 이내)</button></div>
      <div class="row"><button class="go" id="go" ${running ? "disabled" : ""}>${running ? "판정 중…" : "판정 시작"}</button></div>
      <div class="status">${esc(statusText)}</div>
      ${done ? `<div class="sum">${list.length}건 — 미흡 ${cnt("미흡")} · 확인필요 ${cnt("확인필요")} · 적합 ${cnt("적합")}<br>
        <span style="font-weight:400;font-size:13px;color:#57606a">${Math.round((Date.now() - started) / 1000)}초 · 새로 판정 ${usage.length}건 약 ${costKRW().toLocaleString()}원 · 저장된 결과 ${list.filter((c) => c.src === "saved").length}건 0원</span></div>` : ""}
      ${list.map((c) => `<div class="card ${c.state}">${cardHTML(c)}</div>`).join("")}`;
    $("#go").onclick = run;
    bodyEl.querySelectorAll("[data-inc]").forEach((b) => {
      b.onclick = async () => { await saveSettings({ includeApproved: b.dataset.inc === "1" }); renderMain(statusText); };
    });
    bodyEl.querySelectorAll("[data-re]").forEach((b) => { b.onclick = () => rejudge(b.dataset.re); });
    bodyEl.querySelectorAll("[data-ph]").forEach((b) => {
      b.onclick = () => { root.getElementById("ph" + b.dataset.ph).classList.toggle("on"); };
    });
  }

  /* 설정: 입력칸 대신 [변경] 버튼 → 휴대폰 기본 입력 창(prompt). 사이트 설정 때문에 자판이 막히는 문제를 피한다. */
  function renderSettings(msgText = "", isErr = false) {
    const s = settings;
    const FIELDS = [
      ["apiKey", "Claude API 키", "sk-ant- 로 시작하는 키 전체를 붙여넣으세요"],
      ["company_name", "회사", "예: SKO"],
      ["skt_area", "영역", "예: 수도권 (빈칸 또는 '전체' = 전체)"],
      ["region_name", "사업장", "예: 치국설계, 강남Access (빈칸 또는 '전체' = 전체)"],
      ["team_name", "팀", "예: 강북치국설계팀 (빈칸 또는 '전체' = 전체)"],
      ["model", "모델", "claude-opus-5-5 / claude-sonnet-5-5 / claude-haiku-5-5"],
    ];
    const shown = (k) => k === "apiKey" ? (s.apiKey ? `저장됨 ${maskKey(s.apiKey)}` : "없음") : (s[k] || "전체");
    bodyEl.innerHTML = `
      ${msgText ? `<div class="${isErr ? "err" : "okmsg"}" style="margin:0 0 10px">${esc(msgText)}</div>` : ""}
      ${FIELDS.map(([k, label]) => `
        <div style="display:flex;align-items:center;gap:8px;background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:8px">
          <div style="flex:1;min-width:0"><div style="font-size:13px;color:#57606a">${label}</div>
            <div style="font-weight:600;word-break:break-all">${esc(shown(k))}</div></div>
          <button data-k="${k}" style="background:#1f3a5f;color:#fff;border:0;border-radius:8px;padding:10px 14px;font-size:15px">변경</button>
        </div>`).join("")}
      <button class="save" id="done">완료 (판정 화면으로)</button>
      <div class="hint" style="margin-top:12px">값은 이 휴대폰 브라우저에만 저장됩니다 · 버전 ${VERSION}</div>`;
    bodyEl.querySelectorAll("button[data-k]").forEach((b) => {
      b.onclick = async () => {
        const [k, label, hint] = FIELDS.find((f) => f[0] === b.dataset.k);
        const v0 = window.prompt(`${label}\n${hint}`, k === "apiKey" ? "" : s[k] || "");
        if (v0 === null) return;
        let v = k === "apiKey" ? v0.replace(/\s+/g, "") : v0.trim();
        if (k === "apiKey" && !v.startsWith("sk-ant-")) return renderSettings("API 키는 sk-ant- 로 시작해야 합니다. 키 전체를 다시 붙여넣어 주세요.", true);
        if (k === "model" && !["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].includes(v)) return renderSettings("모델 이름이 맞지 않습니다.", true);
        if (location.hostname !== "safe.skons.net") return renderSettings("safe.skons.net TBM 현황 화면에서 북마크를 눌러 설정해 주세요.", true);
        const err = await saveSettings({ [k]: v });
        if (err) return renderSettings(`저장하지 못했습니다 (${err}). 이 창을 닫기 전까지는 입력한 값으로 판정할 수 있습니다.`, true);
        renderSettings(`${label} 저장했습니다 ✓`);
      };
    });
    $("#done").onclick = () => renderMain();
  }

  function buildReport() {
    const order = { 미흡: 0, 확인필요: 1, 직접확인: 2, 대기중: 3, 적합: 4 };
    return Object.values(cards).sort((a, b) => order[a.state] - order[b.state]).map((c) => {
      const w = c.detail.work_id || {};
      const lines = [`■ ${c.detail.id} ${w.worker_name} ${w.work_grade} ${w.work_name} — ${c.state}`];
      (c.findings || []).forEach(([no, lv, now, fix]) => lines.push(`  - ${no} [${lv}] 현재: ${now}${fix ? ` / 조치: ${fix}` : ""}`));
      (c.notes || []).forEach((n) => lines.push(`  ※ ${n}`));
      return lines.join("\n");
    }).join("\n");
  }

  let dupOf = {};
  /** AI로 판정하고 결과를 저장한다. 실패한 건은 저장하지 않으므로 다음에 다시 판정한다. */
  async function judgeCard(c, criteria) {
    try {
      const ai = await judgeOne(c.detail, criteria);
      Object.assign(c, { ai, at: Date.now(), err: "" });
      await putSaved(c.detail.id, { fp: c.fp, ai, at: c.at });
    } catch (e) { c.err = e.message; }
  }
  /** AI 결과 + 규칙 점검(사진 누락·중복)을 합쳐 최종 상태를 정한다 */
  function settle(c) {
    const { f, notes } = ruleChecks(c.detail, dupOf);
    const seen = new Set(f.map((x) => x[0] + x[1]));
    if (c.err) f.push(["AI 판정", "확인필요", c.err, ""]);
    else for (const x of c.ai?.findings || []) if (!seen.has(x.no + x.level)) f.push([x.no, x.level, x.reason, x.fix]);
    const order = { 미흡: 0, 확인필요: 1 };
    c.findings = f.sort((a, b) => order[a[1]] - order[b[1]]);
    c.notes = notes;
    c.state = f.some((x) => x[1] === "미흡") ? "미흡" : f.length ? "확인필요" : "적합";
  }
  /** [다시 판정] 버튼: 이 건만 AI로 다시 판정 */
  async function rejudge(id) {
    const c = cards[id];
    if (!c || running) return;
    running = true; started = Date.now(); usage.length = 0;
    const beforeErr = c.err;
    const before = { findings: c.findings, notes: c.notes, state: c.state };
    Object.assign(c, { state: "대기중", findings: [], notes: [] });
    renderMain(`${id} 다시 판정 중…`);
    try {
      await judgeCard(c, await loadCriteria());
      if (c.err) throw new Error(c.err);
      c.src = "new"; lastStatus = "";
      settle(c);
    } catch (e) { Object.assign(c, before, { err: beforeErr }); lastStatus = `오류: ${e.message}`; }
    running = false;
    lastReport = buildReport();
    renderMain(lastStatus);
  }

  async function run() {
    if (running) return;
    if (!settings.apiKey) { renderSettings(); return; }
    // 주소 형식(끝의 / 유무 등)과 관계없이, TBM 목록 화면의 [검색] 버튼과 표가 있으면 진행한다
    const onTbm = /\/safety-activity\/tbm\/?$/.test(location.pathname) || (findButton("검색") && document.querySelector("table"));
    if (location.hostname !== "safe.skons.net") {
      renderMain(`여기는 ${location.hostname} 입니다.\n이 북마크는 안전관리 시스템(safe.skons.net)에 로그인한 뒤 「TBM 현황」 화면에서 눌러야 합니다.\n(API 키도 그 화면에서 저장해야 합니다)`);
      return;
    }
    if (!onTbm) {
      renderMain(`TBM 현황 화면이 아닙니다 (지금 주소: ${location.pathname}).\n왼쪽 메뉴 TBM → TBM 현황으로 이동한 뒤 북마크를 다시 눌러 주세요.`);
      return;
    }
    running = true; started = Date.now(); usage.length = 0;
    for (const k of Object.keys(cards)) delete cards[k];
    let status = "조회 중…";
    const log = (m) => { status = m; renderMain(status); };
    renderMain(status);
    try {
      const criteria = await loadCriteria();
      await loadSaved();
      const rows = await collect((detail) => {
        cards[detail.id] = { detail, state: "대기중", findings: [], notes: [] };
        renderMain(status);
      }, log);

      // 내용이 그대로인 건은 저장된 결과를 쓰고, 처음 보거나 수정된 건만 AI로 판정한다
      const all = Object.values(cards), todo = [];
      for (const c of all) {
        const old = saved.items[c.detail.id];
        c.fp = fingerprint(c.detail);
        if (old && old.fp === c.fp) Object.assign(c, { ai: old.ai, at: old.at, src: "saved" });
        else { c.src = old ? "changed" : "new"; todo.push(c); }
      }
      log(`새로 판정 ${todo.length}건 (약 ${(todo.length * wonPerItem()).toLocaleString()}원) · 저장된 결과 ${all.length - todo.length}건 (0원)${todo.length ? "\nAI 판정 중…" : ""}`);
      const next = [...todo];
      await Promise.all([
        ...Array.from({ length: Math.max(1, settings.concurrency) }, async () => { for (let c; (c = next.shift());) await judgeCard(c, criteria); }),
        ...all.filter((c) => c.src === "saved").map((c) => loadPhotos(c.detail).catch(() => {})),
      ]);

      dupOf = findDuplicates(rows.filter((r) => cards[r.id]));
      for (const c of all) settle(c);
      status = Object.keys(cards).length ? "" : trace.length ? `상세를 열지 못했습니다: ${trace.join(", ")}` : settings.includeApproved ? "지금 판정할 건이 없습니다." : "오늘 대기 건이 없습니다.";
      if (skippedOld) status += `${status ? "\n" : ""}등록 후 ${LIMIT_MIN}분이 지난 승인 건은 제외했습니다.`;
    } catch (e) {
      status = `오류: ${e.message}${trace.length ? `\n(${trace.join(", ")})` : ""}\n[${navigator.userAgent.match(/(iPhone|Android)[^;)]*/)?.[0] || "PC"}, 버전 ${VERSION}]`;
    } finally {
      running = false;
      lastReport = buildReport();
      lastStatus = status;
      runs++;
      renderMain(status);
    }
  }

  $("#x").onclick = () => { host.style.display = "none"; };
  $("#min").onclick = () => panel.classList.toggle("min");
  $("#big").onclick = () => { panel.classList.remove("min"); panel.classList.toggle("big"); };
  $("#cfg").onclick = () => (bodyEl.querySelector("#done") ? renderMain() : renderSettings());

  window.__tbmJudge = {
    show: () => { host.style.display = ""; panel.classList.remove("min"); },
    run,
    get running() { return running; },
    get report() { return lastReport; },
    get status() { return lastStatus; },
    get runs() { return runs; },
    get cost() { return costKRW(); },
  };
  // 다른 페이지(빈 탭 등)에서 누른 경우: 판정 창 대신 TBM 현황으로 가는 버튼만 보여 준다
  if (location.hostname !== "safe.skons.net" && !TEST) {
    bodyEl.innerHTML = `<div class="err" style="margin:0 0 12px">지금 화면은 안전관리 시스템이 아닙니다${location.hostname ? ` (${esc(location.hostname)})` : " (빈 페이지)"}.</div>
      <div style="margin-bottom:12px">① 아래 버튼으로 TBM 현황을 열고 (로그인 필요하면 로그인)<br>② <b>그 화면에서</b> 북마크 「TBM판정」을 다시 눌러 주세요.</div>
      <button class="go" id="goTbm" style="width:100%">안전관리 시스템 TBM 현황 열기</button>`;
    $("#goTbm").onclick = () => { location.href = "https://safe.skons.net/safety-activity/tbm/"; };
    $("#cfg").style.display = "none";
    return;
  }
  (async () => {
    if (!settings.apiKey && !TEST) {
      try { Object.assign(settings, JSON.parse((await idbGet()) || "{}")); } catch { /* 무시 */ }
    }
    settings.apiKey ? renderMain() : renderSettings();
    if (TEST?.autorun) run();
  })();
})();
