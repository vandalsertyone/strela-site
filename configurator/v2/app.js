// Сборка страницы «Конструктор ПК»: состояние выбора, рендер шагов/итога, совместимость, оплата частями, Telegram.
import { CATALOG, CATALOG_META, STEPS, FORM_LABEL, FORM_RANK, findPart, loadCatalog, priceTier, TIER_LABEL } from "../data.js";
import { isRequired, filterOptions, noPartAllowed, partFits, checkCompat, recommendedWatt, wattStatus } from "./compat.js?v=2.1";
import { splitPrice, INSTALLMENT_MONTHS, CREDIT_ANNUAL_RATE } from "../installment.js";
import { UPSELL } from "../upsell.js";
import { estimateFps, fpsLevel, gpuBaseFps, RESOLUTIONS } from "../fps.js";
import { topPicks, byPopularity } from "../picks.js";
import { sourceLine, telegramUrl } from "../../js/engine.js";
import { createScene } from "./scene.js?v=preview2";

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};

// ——— состояние ———
const sel = Object.fromEntries(STEPS.map((s) => [s.key, null]));
const touched = {}; // отметить необязательные шаги, где явно выбрали «без детали» (сейчас — только gpu)
let openStep = STEPS[0].key;
let catalogReady = false;
let installmentMonths = INSTALLMENT_MONTHS[0];
const extras = new Set(); // отмеченные допы (id из UPSELL) — уходят консультанту в сообщении
let extrasOffered = false; // окно «Добавим к сборке?» показываем один раз на сборку (до «Начать заново»)
let wasComplete = false;
let fpsRes = 0; // разрешение в блоке FPS: 0 — Full HD, 1 — 2K, 2 — 4K

// ——— появление блоков при прокрутке (.sr, стили — css/configurator.css) ———
// Каждый блок анимируется один раз. Шаги конструктора перерисовываются при каждом клике, поэтому
// уже показанные шаги запоминаем по ключу и новые их копии вставляем без анимации.
const motionOK = "IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches;
const revealedSteps = new Set();
const srIO = motionOK
  ? new IntersectionObserver(
      (entries) => {
        // кто появился в одной «пачке» — выходит лесенкой
        entries
          .filter((e) => e.isIntersecting)
          .forEach((e, k) => {
            const t = e.target;
            t.style.setProperty("--sr-i", Math.min(k, 6));
            t.classList.add("in");
            if (t.dataset.step) revealedSteps.add(t.dataset.step);
            srIO.unobserve(t);
          });
      },
      { threshold: 0.12, rootMargin: "0px 0px -6% 0px" },
    )
  : null;
function sr(node, variant) {
  node.classList.add("sr");
  if (variant) node.classList.add(`sr--${variant}`);
  if (srIO) srIO.observe(node);
  else node.classList.add("in");
}
document.querySelectorAll(".sr").forEach((n) => (srIO ? srIO.observe(n) : n.classList.add("in")));

// 3D-сцена (three.js ~650 КБ + аддоны bloom/геометрии) грузится не сразу, а после загрузки страницы —
// иначе её загрузка и инициализация задерживают первую отрисовку текста (LCP).
// Прокси копит вызовы .set() до готовности; если WebGL недоступен, createScene сама
// подставит облегчённую CSS-версию (см. configurator/scene.js).
const idle = (cb) => ("requestIdleCallback" in window ? requestIdleCallback(cb, { timeout: 1200 }) : setTimeout(cb, 200));
// Ждём полной загрузки страницы и ещё ~1.2 с — пока проиграется появление заголовка (он и есть LCP), и только потом
// тянем three.js и аддоны: так тяжёлые модули не конкурируют с первой отрисовкой текста (LCP).
const afterLoad = (cb) => {
  const go = () => setTimeout(() => idle(cb), 1200);
  if (document.readyState === "complete") go();
  else addEventListener("load", go, { once: true });
};
class SceneProxy {
  constructor(rootEl) {
    this.queue = [];
    this.impl = null;
    afterLoad(() => {
      createScene(rootEl).then((impl) => {
        this.impl = impl;
        this.queue.forEach(([k, v]) => impl.set(k, v));
        this.queue = [];
      });
    });
  }
  set(key, filled) {
    if (this.impl) this.impl.set(key, filled);
    else this.queue.push([key, filled]);
  }
}
const scene = new SceneProxy($("#scene"));

// ——— вкладки «Собрать самому» / «Подбор с ИИ» ———
const tabs = { build: $("#tab-build"), ai: $("#tab-ai") };
const panels = { build: $("#build"), ai: $("#ai") };
const tabList = $(".pc-tabs");
function selectTab(name) {
  if (tabList.dataset.active === name) return;
  tabList.dataset.active = name; // по нему «пилюля» подсветки переезжает под активную вкладку (css)
  for (const k of Object.keys(tabs)) {
    tabs[k].classList.toggle("is-active", k === name);
    tabs[k].setAttribute("aria-selected", String(k === name));
    panels[k].hidden = k !== name;
  }
  // открытая панель мягко проявляется (перезапуск CSS-анимации)
  const p = panels[name];
  p.classList.remove("is-entering");
  if (motionOK) {
    void p.offsetWidth;
    p.classList.add("is-entering");
  }
  syncBar();
}
tabs.build.addEventListener("click", () => selectTab("build"));
tabs.ai.addEventListener("click", () => selectTab("ai"));

// ——— шаги и карточки выбора ———
// Каталог большой (сотни позиций в категории), поэтому варианты рисуются только у раскрытого шага,
// порциями по PAGE, с поиском и быстрыми фильтрами-чипами (FACETS).
const stepsEl = $("#steps");
const stepEls = {};
const PAGE = 12;
const view = Object.fromEntries(STEPS.map((s) => [s.key, { q: "", facets: {}, limit: PAGE }]));

const gb = (n) => (n >= 1000 ? `${+(n / 1000).toFixed(1)} ТБ` : `${n} ГБ`);
const wattBand = (w) => (w < 600 ? "до 550 Вт" : w < 750 ? "600–700 Вт" : w < 900 ? "750–850 Вт" : "от 900 Вт");
// Быстрые фильтры: у каждого шага 1–2 ряда чипов. Показываются, только если среди подходящих вариантов есть выбор.
const FACETS = {
  cpu: [{ key: "brand", get: (p) => p.brand }, { key: "socket", get: (p) => p.socket }],
  motherboard: [{ key: "form", get: (p) => FORM_LABEL[p.form] || p.form }, { key: "mem", get: (p) => p.mem }],
  ram: [{ key: "cap", get: (p) => gb(p.cap), sort: (p) => p.cap }, { key: "rgb", get: (p) => (p.rgb ? "С подсветкой" : null) }],
  gpu: [{ key: "vendor", get: (p) => (p.vendor === "amd" ? "AMD Radeon" : p.vendor === "nvidia" ? "NVIDIA GeForce" : null) }, { key: "vram", get: (p) => (p.vram ? `${p.vram} ГБ` : null), sort: (p) => p.vram }],
  storage: [{ key: "cap", get: (p) => gb(p.cap), sort: (p) => p.cap }, { key: "iface", get: (p) => (p.iface === "nvme" ? "NVMe M.2" : p.form === "2.5" ? 'SATA 2.5"' : "SATA M.2") }],
  hdd: [{ key: "cap", get: (p) => gb(p.cap), sort: (p) => p.cap }],
  psu: [{ key: "watt", get: (p) => wattBand(p.watt), sort: (p) => p.watt }, { key: "rating", get: (p) => p.rating }],
  case: [{ key: "color", get: (p) => ({ white: "Белые", black: "Чёрные" })[p.color] || "Другие цвета" }, { key: "form", get: (p) => (p.form ? `до ${FORM_LABEL[p.form]}` : null), sort: (p) => FORM_RANK[p.form] }],
  cooler: [{ key: "type", get: (p) => (p.type === "aio" ? "Водяное охлаждение" : "Воздушное охлаждение") }, { key: "color", get: (p) => (p.color === "white" ? "Белые" : null) }],
};

/** Короткая строка характеристик под названием варианта */
function specLine(step, p) {
  const bits = {
    cpu: [p.socket, p.cores && `${p.cores} ${coresWord(p.cores)}`, p.tdp && `${p.tdp} Вт`, p.igpu === false ? "без графики" : "есть графика", p.boxCooler && "кулер в комплекте"],
    motherboard: [p.chipset, FORM_LABEL[p.form], p.mem && `${p.slots || ""}×${p.mem}`.replace(/^×/, ""), p.m2 ? `${p.m2}×M.2` : null],
    ram: [p.mem, p.cap && (p.sticks > 1 ? `${gb(p.cap)} (${p.sticks}×${gb(p.cap / p.sticks)})` : gb(p.cap)), p.mhz && `${p.mhz} МГц`, p.rgb && "подсветка"],
    gpu: [p.vram && `${p.vram} ГБ`, p.len && `длина ${p.len} мм`, p.psuRec && `БП от ${p.psuRec} Вт`],
    storage: [p.cap && gb(p.cap), p.iface === "nvme" ? "NVMe" : "SATA", p.form === "m2" ? "M.2" : '2.5"', p.read && `до ${p.read} МБ/с`],
    hdd: [p.cap && gb(p.cap), p.rpm && `${p.rpm} об/мин`],
    psu: [p.watt && `${p.watt} Вт`, p.rating, p.modular && "модульный"],
    case: [p.form && `до ${FORM_LABEL[p.form]}`, p.gpuMax && `видеокарта до ${p.gpuMax} мм`, p.coolerMax && `кулер до ${p.coolerMax} мм`],
    cooler: [p.type === "aio" ? (p.rad ? `водяное охлаждение ${p.rad} мм` : "водяное охлаждение") : p.towers > 1 ? "двухбашенный" : p.lowProfile ? "низкопрофильный" : "башенный", p.tdp && `до ${p.tdp} Вт`, p.type !== "aio" && p.height && `высота ${p.height} мм`],
  }[step];
  return (bits || []).filter(Boolean).join(" · ");
}

function coresWord(n) {
  const m = n % 10;
  const t = n % 100;
  if (m === 1 && t !== 11) return "ядро";
  if (m >= 2 && m <= 4 && (t < 12 || t > 14)) return "ядра";
  return "ядер";
}

// Подсказка над списком: по каким уже выбранным деталям отфильтрован шаг (видно, что конструктор «думает»)
function stepHint(step) {
  const cpu = findPart("cpu", sel.cpu);
  const mb = findPart("motherboard", sel.motherboard);
  const gpu = findPart("gpu", sel.gpu);
  const cl = findPart("cooler", sel.cooler);
  const need = recommendedWatt(sel);
  const mem = mb?.mem || (cpu?.mem?.length === 1 ? cpu.mem[0] : null);
  const bits = {
    motherboard: [cpu && `сокет ${cpu.socket}`, sel.ram && findPart("ram", sel.ram).mem],
    ram: [mem && `только ${mem}`, mb?.slots && `до ${mb.slots} модулей`],
    cooler: [cpu && `сокет ${cpu.socket}`, cpu?.coolTdp && `отводят от ${cpu.coolTdp} Вт`],
    psu: [need && `от ${need} Вт под ваши процессор и видеокарту`],
    case: [mb && `плата ${FORM_LABEL[mb.form] || mb.form}`, gpu?.len && `видеокарта ${gpu.len} мм`, cl?.type === "air" && cl.height && `кулер ${cl.height} мм`, cl?.type === "aio" && cl.rad && `радиатор ${cl.rad} мм`],
    gpu: [sel.case && findPart("case", sel.case).gpuMax && `длина до ${findPart("case", sel.case).gpuMax} мм`],
    cpu: [mb && `сокет ${mb.socket}`],
  }[step];
  const list = (bits || []).filter(Boolean);
  if (!list.length) return null;
  const txt = step === "case" ? `поместятся ${list.join(", ")}` : list.join(" · ");
  const p = el("p", "pc-hint", `<svg class="ico" aria-hidden="true"><use href="#i-filter"/></svg><span><b>Подобрано под вашу сборку:</b> </span>`);
  p.querySelector("span").append(txt);
  return p;
}

function partMeta(step, part) {
  const tags = [];
  if (step === "psu" && recommendedWatt(sel) && part.watt >= recommendedWatt(sel) + 150) tags.push('<span class="tag tag--ok">С запасом по мощности</span>');
  return tags.join("");
}

// Уровень цены точками — только когда у товара есть цена (пока прайс без цен — не показываем)
function tierDots(step, part) {
  const t = priceTier(step, part);
  if (!t) return "";
  const dots = [1, 2, 3].map((i) => `<i class="${i <= t ? "on" : ""}"></i>`).join("");
  return `<span class="pc-tier" aria-label="${TIER_LABEL[t]}" title="${TIER_LABEL[t]}">${dots}</span>`;
}

const norm = (t) => t.toLowerCase().replace(/ё/g, "е");
function visibleOptions(step, parts) {
  const v = view[step];
  const words = norm(v.q).split(/\s+/).filter(Boolean);
  return parts.filter((p) => {
    for (const f of FACETS[step] || []) if (v.facets[f.key] && f.get(p) !== v.facets[f.key]) return false;
    if (!words.length) return true;
    const hay = p._hay || (p._hay = norm(`${p.name} ${p.full} ${p.id}`));
    return words.every((w) => hay.includes(w));
  });
}

function facetRows(step, parts) {
  const rows = [];
  for (const f of FACETS[step] || []) {
    const counts = new Map();
    for (const p of parts) {
      const val = f.get(p);
      if (val == null) continue;
      const cur = counts.get(val) || { n: 0, order: f.sort ? f.sort(p) : val };
      cur.n++;
      counts.set(val, cur);
    }
    if (counts.size < 2 && !view[step].facets[f.key]) continue;
    const vals = [...counts.entries()].sort((a, b) => (a[1].order > b[1].order ? 1 : a[1].order < b[1].order ? -1 : 0));
    const row = el("div", "pc-facets");
    for (const [val] of vals) {
      const on = view[step].facets[f.key] === val;
      const chip = el("button", "pc-chip" + (on ? " is-on" : ""));
      chip.type = "button";
      chip.textContent = val;
      chip.setAttribute("aria-pressed", String(on));
      chip.addEventListener("click", () => {
        view[step].facets[f.key] = on ? undefined : val;
        view[step].limit = PAGE;
        renderSteps({ keepFocus: false });
      });
      row.appendChild(chip);
    }
    rows.push(row);
  }
  return rows;
}

function optionButton(s, p, pick) {
  const opt = el("button", "pc-option" + (sel[s.key] === p.id ? " is-selected" : "") + (pick ? ` pc-option--pick lvl-${pick.tier}${pick.top ? " is-top" : ""}` : ""));
  opt.type = "button";
  opt.innerHTML = `<span class="pc-option__ico"><svg class="ico" aria-hidden="true"><use href="#i-${s.icon}"/></svg></span>
    <span class="pc-option__mid">${pick ? `<span class="pc-pick__tag">${pick.name}</span>` : ""}<span class="pc-option__name"></span><span class="pc-option__spec"></span><span class="pc-option__meta">${partMeta(s.key, p)}</span></span>
    ${tierDots(s.key, p)}
    <span class="pc-option__check"><svg class="ico" aria-hidden="true"><use href="#i-check"/></svg></span>`;
  opt.querySelector(".pc-option__name").textContent = p.name;
  opt.querySelector(".pc-option__spec").textContent = specLine(s.key, p);
  opt.addEventListener("click", () => choose(s.key, p.id));
  return opt;
}

function renderStepBody(s) {
  const body = el("div", "pc-step__body");
  const inner = el("div", "pc-step__inner");
  body.appendChild(inner);
  if (openStep !== s.key) return body; // закрытые шаги — без вариантов (их сотни)
  if (!catalogReady) {
    inner.appendChild(el("p", "pc-empty", "Загружаем каталог комплектующих…"));
    return body;
  }
  // сверху — популярные детали, устаревшее — в конце (см. picks.js)
  const all = byPopularity(s.key, filterOptions(s.key, sel));
  const hiddenCount = CATALOG[s.key].length - all.length;
  const v = view[s.key];

  if (all.length > PAGE || v.q) {
    const search = el("label", "pc-search", `<svg class="ico" aria-hidden="true"><use href="#i-search"/></svg><input type="search" placeholder="Поиск: модель, бренд или код" autocomplete="off" enterkeyhint="search">`);
    const input = search.querySelector("input");
    input.value = v.q;
    input.setAttribute("aria-label", `Поиск: ${s.title.toLowerCase()}`);
    input.addEventListener("input", () => {
      v.q = input.value;
      v.limit = PAGE;
      renderList();
    });
    inner.appendChild(search);
  }
  const hint = stepHint(s.key);
  if (hint) inner.appendChild(hint);
  const facetsWrap = el("div", "pc-facets-wrap");
  inner.appendChild(facetsWrap);
  const list = el("div", "pc-options");
  inner.appendChild(list);
  const foot = el("div", "pc-list-foot");
  inner.appendChild(foot);

  function renderList() {
    facetsWrap.replaceChildren(...facetRows(s.key, all));
    const shown = visibleOptions(s.key, all);
    const items = [];
    if (!isRequired(s.key, sel) && noPartAllowed(s.key, sel) && s.noneLabel && !v.q) {
      const none = el("button", "pc-option" + (sel[s.key] === null && touched[s.key] ? " is-selected" : ""));
      none.type = "button";
      none.innerHTML = `<span class="pc-option__ico"><svg class="ico" aria-hidden="true"><use href="#i-box"/></svg></span>
        <span class="pc-option__mid"><span class="pc-option__name">${s.noneLabel}</span><span class="pc-option__spec">${s.noneHint}</span></span>
        <span class="pc-option__check"><svg class="ico" aria-hidden="true"><use href="#i-check"/></svg></span>`;
      none.addEventListener("click", () => choose(s.key, null));
      items.push(none);
    }
    // «Популярное»: по одной детали каждого уровня, от бюджета до топа (с учётом чипов-фильтров; при поиске — не показываем)
    const picks = !v.q ? topPicks(s.key, shown) : [];
    if (picks.length) {
      const box = el("div", "pc-picks", `<p class="pc-picks__head"><svg class="ico" aria-hidden="true"><use href="#i-spark"/></svg>Популярное<small>что чаще всего берут — от бюджета до топа</small></p>`);
      picks.forEach((pk) => box.appendChild(optionButton(s, pk.part, pk)));
      items.push(box);
    }
    const rest = picks.length ? shown.filter((p) => !picks.some((pk) => pk.part === p)) : shown;
    // выбранный вариант держим первым, даже если он дальше первой страницы (если он не в подборке выше)
    const selected = rest.find((p) => p.id === sel[s.key]);
    const page = rest.filter((p) => p !== selected).slice(0, v.limit - (selected ? 1 : 0));
    if (picks.length && rest.length) items.push(el("p", "pc-picks__all", `Все варианты · ${rest.length}`));
    if (selected) items.push(optionButton(s, selected));
    page.forEach((p) => items.push(optionButton(s, p)));
    items.forEach((n, i) => n.style.setProperty("--oi", Math.min(i, 10)));
    list.replaceChildren(...items);

    foot.replaceChildren();
    const left = rest.length - Math.min(rest.length, v.limit);
    if (left > 0) {
      const more = el("button", "ghost pc-more", `Показать ещё ${Math.min(left, PAGE)} <small>· осталось ${left}</small>`);
      more.type = "button";
      more.addEventListener("click", () => {
        v.limit += PAGE;
        renderList();
      });
      foot.appendChild(more);
    }
    if (all.length === 0 && !(!isRequired(s.key, sel) && noPartAllowed(s.key, sel))) {
      foot.appendChild(el("p", "pc-empty", "Нет вариантов, подходящих к уже выбранным деталям — измените один из предыдущих шагов."));
    } else if (shown.length === 0) {
      foot.appendChild(el("p", "pc-empty", "По этому запросу ничего не нашлось — попробуйте иначе или сбросьте фильтры."));
    } else if (hiddenCount > 0) {
      foot.appendChild(el("p", "pc-empty", `Ещё ${hiddenCount} ${plural(hiddenCount)} скрыто — они не подходят к уже выбранным деталям.`));
    }
  }
  renderList();
  return body;
}

let justOpened = null;
let justDone = null; // шаг, который только что заполнили: у его отметки — короткая анимация «галочка встала»
function renderSteps() {
  STEPS.forEach((s, i) => {
    const wrap = el("div", "pc-step" + (openStep === s.key ? " is-open" : "") + (justOpened === s.key && motionOK ? " is-opening" : "") + (justDone === s.key && motionOK ? " is-just-done" : ""));
    wrap.dataset.step = s.key;
    const head = el(
      "button",
      "pc-step__head",
      `<span class="pc-step__ico"><svg class="ico" aria-hidden="true"><use href="#i-${s.icon}"/></svg><span class="pc-step__mark" aria-hidden="true"><i>${i + 1}</i><svg class="ico"><use href="#i-check"/></svg></span></span>
       <span class="pc-step__title"><b>${s.title}</b><span data-role="subtitle"></span></span>
       <span class="pc-step__badge" data-role="badge"></span>
       <svg class="ico pc-step__chev" aria-hidden="true"><use href="#i-chev"/></svg>`,
    );
    head.type = "button";
    head.setAttribute("aria-expanded", String(openStep === s.key));
    head.addEventListener("click", () => {
      openStep = openStep === s.key ? null : s.key;
      justOpened = openStep; // варианты только что раскрытого шага выйдут лесенкой (см. .is-opening в CSS)
      renderSteps();
      showStep(s.key);
    });
    wrap.appendChild(head);
    wrap.appendChild(renderStepBody(s));
    if (!revealedSteps.has(s.key)) {
      if (stepEls[s.key]) srIO?.unobserve(stepEls[s.key]);
      sr(wrap);
    }
    stepEls[s.key] = wrap;
  });
  stepsEl.replaceChildren(...STEPS.map((s) => stepEls[s.key]));
  justOpened = null;
  justDone = null;
  syncStepTexts();
}

function plural(n) {
  const m = n % 10;
  const t = n % 100;
  if (t >= 11 && t <= 14) return "вариантов";
  if (m === 1) return "вариант";
  if (m >= 2 && m <= 4) return "варианта";
  return "вариантов";
}

function syncStepTexts() {
  STEPS.forEach((s) => {
    const wrap = stepEls[s.key];
    const req = isRequired(s.key, sel);
    wrap.classList.toggle("is-open", openStep === s.key);
    wrap.classList.toggle("is-done", !!sel[s.key] || (!req && !!touched[s.key]));
    const part = findPart(s.key, sel[s.key]);
    $('[data-role="subtitle"]', wrap).textContent = part ? part.name : !req && touched[s.key] && s.noneLabel ? s.noneLabel : req ? "Не выбрано" : "Можно пропустить";
    $('[data-role="badge"]', wrap).textContent = part ? tierWord(s.key, part) : "";
  });
}
const tierWord = (step, part) => ({ 1: "Начальный", 2: "Средний", 3: "Топ" })[priceTier(step, part)] || "";

function choose(step, id) {
  if (sel[step] !== id || !touched[step]) justDone = step;
  sel[step] = id;
  touched[step] = true;
  scene.set(step, findPart(step, id));
  reconcile(step);
  // следующий ещё не заполненный шаг
  const idx = STEPS.findIndex((s) => s.key === step);
  const next = STEPS.slice(idx + 1).find((s) => !sel[s.key] && !touched[s.key])
    ?? STEPS.find((s) => !sel[s.key] && isRequired(s.key, sel));
  openStep = next?.key ?? null;
  justOpened = openStep;
  renderSteps();
  renderCompat();
  renderSummary();
  // сборка только что стала полной — предлагаем допы («картошечку к заказу?»), один раз на сборку
  const complete = isComplete();
  if (complete && !wasComplete && !extrasOffered) setTimeout(openExtras, motionOK ? 900 : 200);
  wasComplete = complete;
  showStep(openStep || step);
}

// Выбор одной детали иногда делает несовместимой уже выбранную деталь ДРУГОЙ категории
// (например, поставили слабый блок питания — мощная видеокарта уже не подходит).
// Здесь такие детали автоматически сбрасываются, а не остаются висеть с ошибкой.
function reconcile(justChosen) {
  const cleared = [];
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const s of STEPS) {
      if (s.key === justChosen) continue;
      if (sel[s.key] === null) {
        // явно выбранное «без детали» перестало быть допустимым (например, взяли процессор без графики)
        if (touched[s.key] && s.noneLabel && !noPartAllowed(s.key, sel)) {
          touched[s.key] = false;
          changed = true;
          cleared.push(s.title);
        }
        continue;
      }
      if (!partFits(s.key, findPart(s.key, sel[s.key]), sel)) {
        sel[s.key] = null;
        delete touched[s.key];
        scene.set(s.key, null);
        changed = true;
        cleared.push(s.title);
      }
    }
    if (!changed) break;
  }
  if (cleared.length) toast(`Пришлось сбросить: ${[...new Set(cleared)].join(", ")} — прежний вариант больше не подходит.`);
}

// ——— совместимость (страховка — при обычной работе интерфейса срабатывать не должна) ———
const compatHead = $("#compatHead");
const compatText = $("#compatText");
const compatList = $("#compatList");
let compatState = null;
function renderCompat() {
  const r = checkCompat(sel);
  const issues = r.issues.filter((issue) => !issue.internal);
  // Служебная проверка не требует действий покупателя и не даёт гарантии совместимости.
  compatHead.hidden = !issues.length && r.issues.length > 0;
  const hasAny = Object.values(sel).some(Boolean);
  const state = !hasAny ? "is-ok" : issues.some((i) => i.level === "error") ? "is-error" : issues.length ? "is-warning" : "is-ok";
  const pulse = motionOK && hasAny && `${state}:${issues.length}` !== compatState;
  compatState = hasAny ? `${state}:${issues.length}` : null;
  compatHead.className = "compat__head " + state;
  if (pulse) {
    // статус изменился — значок коротко «отзывается» кольцом
    void compatHead.offsetWidth;
    compatHead.classList.add("is-pulse");
  }
  const iconId = compatHead.classList.contains("is-ok") ? "check" : "warn";
  compatHead.querySelector("use").setAttribute("href", `#i-${iconId}`);
  compatText.textContent = compatHead.hidden ? "" : !hasAny ? "Выбирайте детали — конструктор сам покажет только совместимые" : state === "is-ok" ? "По выбранным параметрам конфликтов нет" : state === "is-error" ? "Детали несовместимы" : "Что стоит учесть при сборке";
  compatList.replaceChildren();
  compatList.hidden = issues.length === 0;
  issues.forEach((iss) => {
    const li = el("li", "is-" + iss.level, `<svg class="ico" aria-hidden="true"><use href="#i-warn"/></svg><span></span>`);
    li.querySelector("span").textContent = iss.text;
    compatList.appendChild(li);
  });
  renderPower(r.neededWatt);
  return r;
}

// Рекомендуемая мощность блока питания: полоска «сколько от выбранного БП занимает рекомендация»
const powerBox = $("#power");
function renderPower(need) {
  powerBox.hidden = !need;
  if (!need) return;
  const psu = findPart("psu", sel.psu);
  $("#powerNeed").textContent = psu ? `${psu.watt} Вт` : `от ${need} Вт`;
  $("#powerLabel").textContent = psu ? "Блок питания" : "Нужен блок питания";
  const st = psu ? wattStatus(psu.watt, need) : "none";
  powerBox.className = `power is-${st}`;
  $("#powerFill").style.width = psu ? `${Math.min(100, Math.round((need / psu.watt) * 100))}%` : "0%";
  $("#powerText").textContent = !psu
    ? "Считаем по процессору и видеокарте с запасом. Слабые блоки питания мы уже убрали из списка."
    : st === "ok"
      ? `Рекомендуем от ${need} Вт — запас ${psu.watt - need} Вт${psu.watt - need >= 200 ? ", хватит и на будущий апгрейд" : ""}.`
      : st === "warning"
        ? `Рекомендуем от ${need} Вт — этот блок впритык, лучше взять с запасом.`
        : `Нужно от ${need} Вт — этого блока не хватит.`;
}

// ——— итог, оплата частями, отправка ———
const rowsEl = $("#summaryRows");
const totalEl = $("#summaryTotal");
const installmentBox = $("#installment");
const installmentTabs = $("#installmentTabs");
const installmentResult = $("#installmentResult");
const installmentNote = $("#installmentNote");
const sendBtn = $("#pcSend");
const upsellBox = $("#upsell");
const totalNote = $("#summaryNote");

INSTALLMENT_MONTHS.forEach((m) => {
  const b = el("button", "installment__tab" + (m === installmentMonths ? " is-active" : ""), `${m} мес.`);
  b.type = "button";
  b.addEventListener("click", () => {
    installmentMonths = m;
    renderSummary();
  });
  installmentTabs.appendChild(b);
});

// Итог считаем только если у всех выбранных деталей есть цена; пока прайс без цен — «по запросу».
function totals() {
  const parts = STEPS.map((s) => findPart(s.key, sel[s.key])).filter(Boolean);
  const priced = parts.length > 0 && parts.every((p) => p.price != null);
  return { parts, priced, total: priced ? Math.round(parts.reduce((a, p) => a + p.price, 0) * 100) / 100 : null };
}

function buildMessage(t, compat) {
  const missing = STEPS.filter((s) => !sel[s.key] && isRequired(s.key, sel));
  const lines = [missing.length ? "Здравствуйте! Помогите завершить подбор ПК." : "Здравствуйте! Собрал ПК в конструкторе на сайте:"];
  STEPS.forEach((s) => {
    const part = findPart(s.key, sel[s.key]);
    if (part) lines.push(`— ${s.title}: ${part.full || part.name} (код ${part.id})`);
    else if (touched[s.key] && s.noneLabel && !isRequired(s.key, sel)) lines.push(`— ${s.title}: ${s.noneLabel.toLowerCase()}`);
  });
  if (t.parts.length && missing.length) lines.push(`Осталось подобрать — ${missing.map((s) => s.title.toLowerCase()).join(", ")}.`);
  if (extras.size) lines.push(`— Ещё подобрать: ${extraList("word")}`);
  if (!t.parts.length) lines.push("(детали пока не выбраны)");
  else if (t.priced) lines.push(`Итого: ${t.total} BYN (${missing.length ? "только выбранные детали" : "ориентировочно"})`);
  else lines.push("Подскажите, пожалуйста, итоговую цену и наличие.");
  const url = t.parts.length ? shareUrl() : "";
  if (url) lines.push(`Сборка на сайте: ${url}`);
  if (!compat.ok) lines.push("Есть предупреждения о совместимости — прошу проверить.");
  const src = sourceLine();
  if (src) lines.push(src);
  return lines.join("\n");
}

let shownRows = new Set();
let shownTotal = null;
function renderSummary() {
  const t = totals();
  const rowKeys = new Set();
  rowsEl.replaceChildren(
    ...STEPS.map((s) => ({ step: s, part: findPart(s.key, sel[s.key]) }))
      .filter((x) => x.part)
      .map((x) => {
        const key = `${x.step.key}:${x.part.id}`;
        rowKeys.add(key);
        const li = el("li", shownRows.has(key) ? "" : "is-new"); // новая/сменённая деталь «вписывается» в сводку
        // вся строка — кнопка: раскрывает шаг, чтобы поменять деталь
        li.innerHTML = `<button class="pc-sumrow" type="button"><span class="k"></span><span class="v"></span><svg class="ico pc-sumrow__edit" aria-hidden="true"><use href="#i-edit"/></svg></button>`;
        li.querySelector(".k").textContent = x.step.title;
        li.querySelector("button").setAttribute("aria-label", `${x.step.title}: ${x.part.name} — изменить`);
        li.querySelector("button").addEventListener("click", () => editStep(x.step.key));
        const v = li.querySelector(".v");
        if (x.part.price != null) v.textContent = `${x.part.price} BYN`;
        else {
          // без цены справа показываем название целиком: подпись шага сверху, название под ней на всю ширину
          li.classList.add("is-name");
          v.classList.add("v--name");
          v.textContent = x.part.name;
        }
        return li;
      }),
    ...(extras.size ? [extrasRow()] : []),
  );
  summaryEmpty.hidden = t.parts.length > 0 || extras.size > 0;
  renderProgress();
  totalEl.textContent = !t.parts.length ? "—" : t.priced ? `${t.total} BYN` : "По запросу";
  totalEl.classList.toggle("is-ask", t.parts.length > 0 && !t.priced);
  totalEl.classList.toggle("is-empty", !t.parts.length);
  totalNote.hidden = !(t.parts.length > 0 && !t.priced);
  shownRows = rowKeys;
  const key = t.priced ? t.total : t.parts.length;
  if (key !== shownTotal && motionOK && t.parts.length) {
    // итог изменился — короткая вспышка (перезапуск CSS-анимации)
    totalEl.classList.remove("is-bump");
    void totalEl.offsetWidth;
    totalEl.classList.add("is-bump");
  }
  shownTotal = key;

  const compat = checkCompat(sel);
  installmentBox.hidden = !t.priced;
  if (t.priced) {
    [...installmentTabs.children].forEach((b, i) => b.classList.toggle("is-active", INSTALLMENT_MONTHS[i] === installmentMonths));
    const { perMonth, overpay } = splitPrice(t.total, installmentMonths);
    installmentResult.textContent = `≈ ${perMonth} BYN / мес.`;
    installmentNote.textContent = `Переплата за весь срок — ≈ ${Number(overpay.toFixed(2))} BYN. Это кредит, ставка ${(CREDIT_ANNUAL_RATE * 100).toFixed(2)}% годовых; точные условия — у банка-партнёра.`;
  }

  const message = buildMessage(t, compat);
  sendBtn.href = telegramUrl(message);
  sendBtn.querySelector("span").textContent = !t.parts.length ? "Написать консультанту" : !compat.ok ? "Отправить (есть предупреждения)" : t.priced ? "Отправить консультанту в Telegram" : "Узнать цену у консультанта";
  sendBtn.dataset.message = message;

  const requiredFilled = isComplete();
  upsellBox.hidden = !requiredFilled;
  syncUpsell();
  renderFps(requiredFilled);
  renderProfile(requiredFilled);
  shareBtn.disabled = !t.parts.length;
  to3d.hidden = !t.parts.length;
  showParts.hidden = !t.parts.length;
  saveBuild();
}

// Сводка: клик по строке — раскрыть этот шаг и прокрутить к нему
function editStep(key) {
  openStep = key;
  justOpened = key;
  renderSteps();
  showStep(key);
}

// После перерисовки возвращаем фокус на новый заголовок, не прокручивая весь длинный список.
function showStep(key) {
  const head = $(".pc-step__head", stepEls[key]);
  head.focus({ preventScroll: true });
  const dockHeight = preview.classList.contains("is-folded") ? $(".preview-frame").offsetHeight : preview.offsetHeight;
  const gap = narrow.matches ? dockHeight + 14 + (parseFloat(getComputedStyle(preview).top) || 0) : 16;
  const top = head.getBoundingClientRect().top;
  if (!narrow.matches && top >= gap && top < innerHeight / 3 && openStep) return;
  // После закрытия последнего шага не уводим витрину за верхнюю границу экрана.
  const end = narrow.matches ? stepsEl.getBoundingClientRect().bottom - gap - 110
    : $(".pc-layout").getBoundingClientRect().bottom - innerHeight + 14;
  window.scrollBy({ top: Math.min(top - gap, end), behavior: motionOK ? "smooth" : "instant" });
}

// «Профиль» сборки одной строкой — по той же оценке, что и блок FPS (для средней тяжёлой игры на высоких)
const profileBtn = $("#profile");
function renderProfile(complete) {
  const gpu = findPart("gpu", sel.gpu);
  const noGpu = !gpu && touched.gpu && sel.gpu === null;
  const base = gpu && gpuBaseFps(gpu);
  const text = gpu?.pro
    ? "Для работы с графикой и 3D"
    : noGpu
      ? "Для учёбы, работы и лёгких игр"
      : !base
        ? null
        : base[2] >= 60
          ? "Тянет игры в 4K"
          : base[1] >= 60
            ? "Игры в 2K на высоких настройках"
            : base[0] >= 60
              ? "Игры в Full HD на высоких настройках"
              : base[0] >= 30
                ? "Full HD на средних и киберспорт"
                : "Киберспорт и нетребовательные игры";
  profileBtn.hidden = !text;
  if (!text) return;
  const canJump = complete && !!base;
  profileBtn.disabled = !canJump;
  profileBtn.innerHTML = `<svg class="ico" aria-hidden="true"><use href="#i-game"/></svg><span></span>${canJump ? "<small>FPS ↓</small>" : ""}`;
  profileBtn.querySelector("span").textContent = text;
  profileBtn.title = "Примерная оценка по видеокарте";
}
profileBtn.addEventListener("click", () => $("#fps").scrollIntoView({ behavior: motionOK ? "smooth" : "auto", block: "start" }));
const isComplete = () => STEPS.filter((s) => isRequired(s.key, sel)).every((s) => sel[s.key]);

// ——— прогресс сборки: полоска в «Ваша сборка» и закреплённая полоска внизу экрана на телефоне ———
const progressBox = $("#progress");
const progressText = $("#progressText");
const progressCount = $("#progressCount");
const progressFill = $("#progressFill");
const summaryEmpty = $("#summaryEmpty");
const bar = $("#buildBar");
const barFill = $("#barFill");
const barCount = $("#barCount");
const barText = $("#barText");
let progressShown = null;
function progress() {
  const req = STEPS.filter((s) => isRequired(s.key, sel));
  const done = req.filter((s) => sel[s.key]).length;
  const next = req.find((s) => !sel[s.key]);
  const low = (t) => t[0].toLowerCase() + t.slice(1);
  const text = !done ? `Первый шаг — ${low(next.title)}` : next ? `Дальше — ${low(next.title)}` : "Сборка готова — можно отправлять";
  return { done, total: req.length, next, text };
}
function renderProgress() {
  const p = progress();
  const pct = Math.round((p.done / p.total) * 100);
  progressText.textContent = p.text;
  progressCount.textContent = `${p.done} из ${p.total}`;
  progressFill.style.width = `${pct}%`;
  progressBox.classList.toggle("is-done", !p.next);
  barFill.style.strokeDasharray = `${pct} 100`;
  barCount.textContent = p.done;
  barText.textContent = compatHead.classList.contains("is-error") ? "Проверьте совместимость" : p.text;
  bar.classList.toggle("has-warning", compatHead.classList.contains("is-error"));
  bar.classList.toggle("is-done", !p.next);
  const key = `${p.done}/${p.total}`;
  if (motionOK && progressShown !== null && key !== progressShown) {
    bar.classList.remove("is-bump");
    void bar.offsetWidth;
    bar.classList.add("is-bump");
  }
  progressShown = key;
  syncBar();
}
const extraList = (field) => UPSELL.filter((u) => extras.has(u.id)).map((u) => u[field]).join(", ");
function extrasRow() {
  const li = el("li", "is-name is-extra", `<span class="k">Дополнительно подобрать</span><span class="v v--name"></span>`);
  li.querySelector(".v").textContent = extraList("title");
  return li;
}

// ——— примерный FPS в популярных играх (готовая сборка) ———
const fpsBox = $("#fps");
const fpsList = $("#fpsList");
const fpsSub = $("#fpsSub");
const fpsResEl = $("#fpsRes");
const fpsNote = $("#fpsNote");
const fpsNoteText = fpsNote.textContent;
RESOLUTIONS.forEach((r) => {
  const b = el("button", "pc-chip", `${r.label}`);
  b.type = "button";
  b.title = r.hint;
  b.addEventListener("click", () => {
    fpsRes = r.key;
    renderFps(true);
  });
  fpsResEl.appendChild(b);
});
let fpsShown = false;
let fpsKey = null;
function renderFps(complete) {
  fpsBox.hidden = !complete;
  if (!complete) {
    fpsShown = false;
    fpsKey = null;
    return;
  }
  // перерисовываем, только если сменилась видеокарта или разрешение (иначе полоски «перезапускались» бы от любого клика)
  const key = `${sel.gpu}:${fpsRes}`;
  if (key === fpsKey) return;
  fpsKey = key;
  if (!fpsShown) {
    fpsShown = true;
    sr(fpsBox, "card");
  }
  const gpu = findPart("gpu", sel.gpu);
  const rows = gpu ? estimateFps(gpu, fpsRes) : null;
  [...fpsResEl.children].forEach((b, i) => {
    b.classList.toggle("is-on", i === fpsRes);
    b.setAttribute("aria-pressed", String(i === fpsRes));
  });
  fpsResEl.hidden = !rows;
  if (gpu) {
    fpsSub.replaceChildren("С видеокартой ", el("b", "", ""), el("small", "", "Под названием игры — настройки графики"));
    fpsSub.querySelector("b").textContent = gpu.name;
  } else fpsSub.textContent = "Сборка без видеокарты";
  fpsNote.textContent = !gpu
    ? "Без видеокарты FPS в играх не оцениваем: встроенной графики хватит для учёбы, работы и нетребовательных игр. Для современных игр добавьте видеокарту."
    : !rows
      ? "Для этой видеокарты оценки пока нет — консультант подскажет, как она покажет себя в играх."
      : gpu.pro
        ? `Это профессиональная видеокарта — она рассчитана на работу, а не на игры. ${fpsNoteText}`
        : fpsNoteText;
  fpsList.replaceChildren(
    ...(rows || []).map((g, i) => {
      const { level, label } = fpsLevel(g.fps);
      const li = el("li", `lvl-${level}`);
      li.style.setProperty("--i", i);
      li.innerHTML = `<span class="pc-fps__game"><b></b><small></small></span><span class="pc-fps__bar" aria-hidden="true"><i></i></span><span class="pc-fps__num"><b></b><small>FPS</small></span>`;
      li.querySelector(".pc-fps__game b").textContent = g.name;
      li.querySelector(".pc-fps__game small").textContent = `${g.preset[0].toUpperCase()}${g.preset.slice(1)} · ${label}`;
      li.querySelector(".pc-fps__num b").textContent = `~${g.fps}`;
      li.querySelector(".pc-fps__bar i").style.setProperty("--w", `${Math.max(4, Math.min(100, (g.fps / 240) * 100))}%`);
      return li;
    }),
  );
}

// ——— допы: окно «Сборка готова! Добавим к ней?» и карточки под конструктором ———
const extrasDlg = $("#extras");
const extrasGrid = $("#extrasGrid");
const extrasAdd = $("#extrasAdd");
let pending = new Set();
function extraToggle(u, on, onClick, cls) {
  const b = el("button", `${cls}${on ? " is-on" : ""}`, `<span class="pc-upsell__icowrap"><svg class="ico" aria-hidden="true"><use href="#i-${u.icon}"/></svg></span><span class="pc-extra__txt"><b></b><small></small></span><span class="pc-extra__check" aria-hidden="true"><svg class="ico"><use href="#i-check"/></svg></span>`);
  b.type = "button";
  b.dataset.extra = u.id;
  b.setAttribute("aria-pressed", String(on));
  b.querySelector("b").textContent = u.title;
  b.querySelector("small").textContent = u.desc;
  b.addEventListener("click", onClick);
  return b;
}
function renderExtrasGrid() {
  extrasGrid.replaceChildren(
    ...UPSELL.map((u, i) => {
      const b = extraToggle(u, pending.has(u.id), () => {
        // переключаем на месте, без перерисовки — чтобы галочка «вставала» анимацией (css transition)
        const on = !pending.has(u.id);
        on ? pending.add(u.id) : pending.delete(u.id);
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
        syncExtrasAdd();
      }, "pc-extra");
      b.style.setProperty("--i", i);
      return b;
    }),
  );
  syncExtrasAdd();
}
function syncExtrasAdd() {
  extrasAdd.disabled = pending.size === 0;
  extrasAdd.textContent = pending.size ? `Добавить к сборке (${pending.size})` : "Отметьте, что добавить";
}
function openExtras() {
  if (extrasOffered || !isComplete() || extrasDlg.open || typeof extrasDlg.showModal !== "function") return;
  if (sceneDialog.open) {
    sceneDialog.addEventListener("close", openExtras, { once: true });
    return;
  }
  extrasOffered = true;
  pending = new Set(extras);
  renderExtrasGrid();
  extrasDlg.showModal();
  document.documentElement.classList.add("has-dialog");
}
extrasDlg.addEventListener("click", (e) => {
  if (e.target === extrasDlg) extrasDlg.close("skip"); // клик по затемнению вокруг окна
});
// применяем сразу по нажатию (событие close приходит позже — ссылка на Telegram должна обновиться до этого)
extrasAdd.addEventListener("click", () => {
  if (!pending.size) return;
  pending.forEach((id) => extras.add(id));
  renderSummary();
  toast(`Добавили в заявку: ${extraList("word")} — консультант подберёт варианты.`);
});
extrasDlg.addEventListener("close", () => document.documentElement.classList.remove("has-dialog"));
function syncUpsell() {
  document.querySelectorAll("#upsellGrid [data-extra]").forEach((b) => {
    const on = extras.has(b.dataset.extra);
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

sendBtn.addEventListener("click", async () => {
  const text = sendBtn.dataset.message || "";
  try {
    await navigator.clipboard.writeText(text);
    toast("Текст запроса скопирован — если он не появился в чате, просто вставьте его");
  } catch {
    /* буфер недоступен — ничего страшного, ссылка всё равно откроется */
  }
});

function clearBuild() {
  STEPS.forEach((s) => {
    sel[s.key] = null;
    delete touched[s.key];
    view[s.key] = { q: "", facets: {}, limit: PAGE };
    scene.set(s.key, null);
  });
  extras.clear();
  extrasOffered = false;
  wasComplete = false;
  openStep = STEPS[0].key;
}
$("#pcReset").addEventListener("click", () => {
  const before = encodeBuild();
  clearBuild();
  renderSteps();
  renderCompat();
  renderSummary();
  // сброс одним нажатием легко сделать случайно — даём вернуть
  if (before) toast("Сборка очищена", { label: "Вернуть", run: () => applyBuild(before) });
});

// ——— сохранение сборки: в адресе страницы (#b=…) — чтобы поделиться ссылкой, и в браузере — чтобы не потерять при перезагрузке ———
const STORE_KEY = "strela-pc-build-v2";
function encodeBuild() {
  const bits = [];
  STEPS.forEach((s) => {
    if (sel[s.key]) bits.push(`${s.key}.${sel[s.key]}`);
    else if (touched[s.key] && s.noneLabel) bits.push(`${s.key}.-`);
  });
  if (extras.size) bits.push(`x.${[...extras].join("-")}`);
  return bits.join("~");
}
function shareUrl() {
  const code = encodeBuild();
  return code && /^https?:/.test(location.protocol) ? `${location.origin}${location.pathname}#b=${code}` : "";
}
function saveBuild() {
  if (!catalogReady) return; // до загрузки каталога не затираем сохранённую сборку пустой
  const code = encodeBuild();
  try {
    code ? localStorage.setItem(STORE_KEY, code) : localStorage.removeItem(STORE_KEY);
  } catch {
    /* хранилище недоступно (приватный режим) — просто не сохраняем */
  }
  const url = `${location.pathname}${location.search}${code ? `#b=${code}` : ""}`;
  if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(null, "", url);
}
/** Восстанавливает сборку из кода; детали, которых больше нет в прайсе или которые не подходят, пропускаются. */
function applyBuild(code) {
  clearBuild();
  const parts = Object.fromEntries(
    String(code)
      .split("~")
      .map((b) => [b.slice(0, b.indexOf(".")), b.slice(b.indexOf(".") + 1)]),
  );
  let n = 0;
  for (const s of STEPS) {
    const v = parts[s.key];
    if (v === "-") {
      if (s.noneLabel && noPartAllowed(s.key, sel)) touched[s.key] = true;
      continue;
    }
    const part = findPart(s.key, v);
    if (!part || !partFits(s.key, part, sel)) continue;
    sel[s.key] = part.id;
    touched[s.key] = true;
    scene.set(s.key, part);
    n++;
  }
  (parts.x || "").split("-").forEach((id) => UPSELL.some((u) => u.id === id) && extras.add(id));
  wasComplete = isComplete();
  extrasOffered = wasComplete; // восстановленную готовую сборку окном допов не встречаем
  openStep = STEPS.find((s) => isRequired(s.key, sel) && !sel[s.key])?.key ?? null;
  renderSteps();
  renderCompat();
  renderSummary();
  return n;
}
function restoreBuild() {
  let fromLink = "";
  if (location.hash.startsWith("#b=")) {
    try {
      fromLink = decodeURIComponent(location.hash.slice(3));
    } catch {
      toast("Ссылка на сборку повреждена. Проверьте, что она скопирована целиком.");
    }
  }
  let code = fromLink;
  if (!code) {
    try {
      code = localStorage.getItem(STORE_KEY) || "";
    } catch {
      code = "";
    }
  }
  if (!code) return;
  const n = applyBuild(code);
  if (n) toast(fromLink ? "Открыли сборку по ссылке — можно менять детали и отправить консультанту" : "Вернули вашу прошлую сборку — продолжайте или начните заново");
}

const shareBtn = $("#pcShare");
shareBtn.addEventListener("click", async () => {
  const url = shareUrl();
  if (!url) return;
  if (navigator.share && matchMedia("(pointer:coarse)").matches) {
    try {
      await navigator.share({ title: "Моя сборка ПК — Strela", url });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast("Ссылка на сборку скопирована — по ней откроется ровно эта конфигурация");
  } catch {
    toast(url);
  }
});

// ——— Одна сцена для закреплённой витрины и увеличенного просмотра ———
const sceneEl = $("#scene");
const preview = $("#preview");
const stage = $(".preview-stage");
const sceneDialog = $("#sceneDialog");
const to3d = $("#to3d");
const anchor = $(".pc-anchor");
const fold = $("#sceneFold");
const narrow = matchMedia("(max-width: 899.98px)");
let folded = false;
const frame = $(".preview-frame");
const side = $(".pc-side");

// На телефоне витрина закрепляется до конца списка, на компьютере — над сводкой.
function placePreview() {
  if (narrow.matches) stepsEl.before(preview);
  else side.prepend(preview);
  syncPreview();
}

const unit = (x) => Math.min(1, Math.max(0, x));
const ease = (x) => x * x * (3 - 2 * x);
let previewFrame = 0;
let travelPosition = 0;
let lastFrame = 0;
function queuePreview() {
  if (previewFrame) return;
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    syncPreview();
  });
}
function syncPreview() {
  const box = anchor.getBoundingClientRect();
  if (!box.width) return;
  const mobile = narrow.matches;
  const slot = preview.getBoundingClientRect();
  const top = parseFloat(getComputedStyle(mobile ? preview : side).top);
  const full = mobile ? box.height + slot.height : box.height;
  const range = full - slot.height;
  const distance = top - box.top;
  const docked = distance >= range - 0.5;
  const searching = mobile && document.activeElement.matches(".pc-search input");
  const closed = docked && (folded || searching);
  // Начинаем до верхнего края. На компьютере сначала сжимаем кадр,
  // затем переносим его над сводкой и мягко останавливаем в правой колонке.
  const lead = mobile ? range * .28 : Math.min(150, range * .8);
  const t = docked ? 1 : motionOK ? unit((distance + lead) / (range + lead)) : 0;
  const moving = t > 0 && t < 1;
  const scale = mobile ? t ** 1.28 : ease(t);
  // Смягчаем отдельные щелчки колеса. При быстром переходе к шагу
  // сразу освобождаем список, без догоняющего движения над кнопками.
  const target = ease(unit((t - .2) / .8));
  const now = performance.now();
  if (moving && !mobile && t > .2) {
    const dt = Math.min(32, now - lastFrame);
    const delta = (travelPosition - target) * Math.exp(-dt / 52);
    const limit = .18 * Math.sin(Math.PI * target);
    travelPosition = target + Math.max(-limit, Math.min(limit, delta));
    if (Math.abs(delta) > .0005) queuePreview();
    else travelPosition = target;
  } else {
    travelPosition = target;
  }
  lastFrame = now;
  const height = full - range * scale;
  const width = box.width + (slot.width - box.width) * scale;
  const shift = mobile ? 0 : (box.right - slot.right) * (1 - travelPosition);
  // Оставляем место до начала горизонтального движения. Геометрия
  // левой колонки остаётся неизменной даже при развороте прокрутки.
  const intro = Math.max(1, scrollY - distance - lead + .2 * (range + lead));
  const space = motionOK ? (height + 12) * unit(scrollY / intro) : 0;
  preview.style.marginBottom = mobile || docked ? "" : `${space - slot.height - 12}px`;
  frame.style.setProperty("--progress", String(scale));
  // Без анимации большая сцена уезжает со своей колонкой, не закрывая первый шаг.
  const shiftY = !motionOK && !mobile && !docked ? box.top - slot.top : 0;
  frame.style.transform = shift || shiftY ? `translate3d(${shift}px, ${shiftY}px, 0)` : "";
  frame.style.width = docked ? "" : `${width}px`;
  frame.style.height = docked ? "" : `${height}px`;
  // Масштабируем готовый кадр. WebGL меняет разрешение только в конечных положениях.
  stage.style.width = moving ? `${box.width - 2}px` : "";
  stage.style.height = moving ? `${full - 2}px` : "";
  stage.style.transform = moving ? `translate(-50%, -50%) scale(${(height - 2) / (full - 2)})` : "";
  preview.classList.toggle("is-moving", moving);
  preview.classList.toggle("is-docked", docked);
  preview.classList.toggle("is-folded", closed);
  if (fold.getAttribute("aria-expanded") === String(!closed)) return;
  fold.setAttribute("aria-expanded", String(!closed));
  fold.title = closed ? "Показать модель" : "Свернуть модель";
  fold.setAttribute("aria-label", fold.title);
}
placePreview();
narrow.addEventListener("change", placePreview);
window.addEventListener("scroll", queuePreview, { passive: true });
window.addEventListener("resize", syncPreview);
new ResizeObserver(syncPreview).observe(anchor);
stepsEl.addEventListener("focusin", syncPreview);
stepsEl.addEventListener("focusout", queuePreview);
fold.addEventListener("click", () => {
  folded = !folded;
  syncPreview();
});

function openScene() {
  if (sceneDialog.open) return;
  // Переносим тот же canvas, чтобы не создавать второй WebGL-контекст и не терять ракурс.
  $("#sceneTitle").textContent = scene.impl?.showcase ? "Пример сборки в 3D" : "Ваша сборка в 3D";
  sceneEl.classList.add("was-opened");
  $(".scene-dialog__stage").append(sceneEl);
  sceneDialog.showModal();
  document.documentElement.classList.add("has-dialog");
}
$("#sceneZoom").addEventListener("click", openScene);
to3d.addEventListener("click", openScene);
stage.addEventListener("click", () => {
  if (narrow.matches && preview.classList.contains("is-docked")) openScene();
});
$("#sceneClose").addEventListener("click", () => sceneDialog.close());
sceneDialog.addEventListener("click", (e) => {
  if (e.target === sceneDialog) sceneDialog.close();
});
sceneDialog.addEventListener("close", () => {
  stage.append(sceneEl);
  document.documentElement.classList.remove("has-dialog");
  syncPreview();
});
$("#rotateLeft").addEventListener("click", () => scene.impl?.turn(-1));
$("#rotateRight").addEventListener("click", () => scene.impl?.turn(1));
sceneDialog.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    scene.impl?.turn(e.key === "ArrowLeft" ? -1 : 1);
  }
});

// ——— апсейл ———
// карточки-переключатели: отмеченное добавляется в сводку и в сообщение консультанту
$("#upsellGrid").replaceChildren(
  ...UPSELL.map((u) => {
    const c = extraToggle(u, false, () => {
      extras.has(u.id) ? extras.delete(u.id) : extras.add(u.id);
      renderSummary();
    }, "pc-upsell__card");
    sr(c, "card");
    return c;
  }),
);

// ——— тост (свой, независимый от главной страницы) ———
const toastEl = $("#toast");
let toastTimer;
function toast(text, action) {
  toastEl.replaceChildren(text);
  toastEl.classList.toggle("has-action", !!action);
  if (action) {
    const b = el("button", "toast__act", action.label);
    b.type = "button";
    b.addEventListener("click", () => {
      toastEl.classList.remove("is-on");
      action.run();
    });
    toastEl.append(b);
  }
  toastEl.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-on"), action ? 7000 : 5200);
}

// ——— вкладка «Подбор с ИИ» (заглушка Soon, пересылка живому консультанту) ———
const aiForm = $("#aiForm");
const aiInput = $("#aiInput");
const aiLog = $("#aiLog");
const aiPh = $("#aiPh");
const syncAiPh = () => aiPh.classList.toggle("is-hidden", aiInput.value.length > 0);
aiInput.addEventListener("input", syncAiPh);
// Enter — отправить, Shift+Enter — новая строка (как в чате на главной)
aiInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    aiForm.requestSubmit();
  }
});
// примеры запросов: подставляют текст в поле, дальше клиент может дописать
$("#aiIdeas").addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  aiInput.value = chip.textContent;
  syncAiPh();
  aiInput.focus();
});
aiForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = aiInput.value.trim();
  if (!text) return;
  aiInput.value = "";
  syncAiPh();
  $("#aiIdeas")?.remove();
  aiLog.appendChild(el("div", "msg msg--user", `<span class="bubble"></span>`)).querySelector(".bubble").textContent = text;
  aiLog.scrollTo({ top: aiLog.scrollHeight, behavior: "smooth" });
  await new Promise((r) => setTimeout(r, 500));
  const msg = `Здравствуйте! Описание ПК из подбора с ИИ (пока в разработке): ${text}`;
  const src = sourceLine();
  const full = src ? `${msg}\n${src}` : msg;
  const bot = el("div", "msg msg--bot", `<span class="avatar" aria-hidden="true"></span><span class="bubble"></span>`);
  aiLog.appendChild(bot);
  const link = el("a", "key key--tg", `<svg class="ico" aria-hidden="true"><use href="#i-tg"/></svg><span>Отправить консультанту в Telegram</span>`);
  link.href = telegramUrl(full);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.style.marginTop = "10px";
  bot.querySelector(".bubble").textContent = "Записал! Пока ИИ-подбор в разработке — передайте это сообщение консультанту вручную, он поможет с выбором.";
  bot.appendChild(link);
  aiLog.scrollTo({ top: aiLog.scrollHeight, behavior: "smooth" });
});

// ——— плавное появление блоков ———
if ("IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && (e.target.classList.add("in"), io.unobserve(e.target))), { threshold: 0.15 });
  document.querySelectorAll(".reveal").forEach((n) => io.observe(n));
} else {
  document.querySelectorAll(".reveal").forEach((n) => n.classList.add("in"));
}

// Закреплённая полоска прогресса (только телефон/планшет, см. css): видна, пока клиент листает шаги,
// и прячется, когда «Ваша сборка» уже на экране или открыта вкладка ИИ.
const summaryEl = $("#summary");
const showParts = $("#showParts");
const details = $("#summaryDetails");
showParts.addEventListener("click", () => {
  const top = details.scrollTop > 12 ? 0 : rowsEl.getBoundingClientRect().top - details.getBoundingClientRect().top + details.scrollTop;
  details.scrollTo({ top, behavior: motionOK ? "smooth" : "instant" });
});
details.addEventListener("scroll", () => {
  showParts.textContent = details.scrollTop > 12 ? "Обзор ↑" : "Состав ↓";
});
const barVis = { steps: false, summary: false };
function syncBar() {
  const on = barVis.steps && !barVis.summary && !panels.build.hidden && Object.values(sel).some(Boolean);
  bar.classList.toggle("is-on", on);
  document.body.classList.toggle("has-bar", on);
}
if ("IntersectionObserver" in window) {
  new IntersectionObserver((es) => {
    es.forEach((e) => (barVis.steps = e.isIntersecting));
    syncBar();
  }).observe(stepsEl);
  new IntersectionObserver((es) => {
    es.forEach((e) => (barVis.summary = e.isIntersecting));
    syncBar();
  }, { rootMargin: "0px 0px -35% 0px" }).observe(summaryEl);
}
$("#barGo").addEventListener("click", () => summaryEl.scrollIntoView({ behavior: motionOK ? "smooth" : "auto", block: "start" }));

renderSteps();
renderCompat();
renderSummary();
loadCatalog()
  .then(() => {
    catalogReady = true;
    renderSteps();
    restoreBuild();
    saveBuild();
  })
  .catch((e) => {
    console.warn("Каталог не загрузился:", e);
    stepsEl.prepend(el("p", "pc-empty", "Не удалось загрузить каталог — обновите страницу или напишите консультанту."));
  });
