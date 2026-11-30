"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const THEME_KEY = "harness-dashboard-theme";
const VIEW_TITLES = {
  overview: "harness 使用概览",
  projects: "项目",
  trends: "整体流程趋势",
  insights: "需要关注",
};
const PROJECT_STATE = {
  active: ["good", "有活动"],
  no_activity: ["warning", "窗口内无活动"],
  no_data: ["serious", "无账本"],
  read_failed: ["critical", "读取失败"],
};
// 提示分组：顺序即优先级，ranked 组按次数排序并显示与上一窗口的变化
const INSIGHT_GROUPS = [
  { code: "doctor_check_failed", title: "健康检查未通过", tone: "critical", label: "严重" },
  { code: "post_merge_pending", title: "合并后验收待办", tone: "warning", label: "待办" },
  { code: "verify_check_repeated", title: "反复失败的检查", tone: "warning", label: "注意", ranked: true, unit: "次失败", branchLabel: "最近失败于" },
  { code: "policy_denials_repeated", title: "反复触发的策略规则", tone: "serious", label: "复核", ranked: true, unit: "次拒绝" },
  { code: "automatic_checks_missing", title: "配置缺口", tone: "warning", label: "注意" },
];
const OTHER_GROUP = { code: null, title: "其他提示", tone: null, label: "提示" };
const insightGroup = (code) => INSIGHT_GROUPS.find((group) => group.code === code) ?? OTHER_GROUP;
const RATE_SERIES = [
  { label: "验证首过率", field: "verifyFirstPassRate", cls: "s1" },
  { label: "评审拒绝率", field: "reviewRejectRate", cls: "s2" },
];
const VOLUME_SERIES = [
  { label: "正式验证", field: "verifyRuns", cls: "s1" },
  { label: "正式评审", field: "reviews", cls: "s2" },
  { label: "本地合并", field: "merges", cls: "s3" },
];

const initialParams = new URLSearchParams(location.hash.slice(1));
const initialToken = initialParams.get("token");
if (initialToken) sessionStorage.setItem("harness-dashboard-token", initialToken);
const accessToken = initialToken ?? sessionStorage.getItem("harness-dashboard-token");
const state = { snapshot: null, days: 30, request: 0, filter: "" };

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("zh-CN");
const percent = (value) => value === null || value === undefined ? "暂无样本" : `${(value * 100).toFixed(1)}%`;
const compactPercent = (value) => value === null || value === undefined ? "无样本" : `${(value * 100).toFixed(1)}%`;
const seconds = (value) => value === null || value === undefined ? "未记录"
  : value >= 60000 ? `${(value / 60000).toFixed(1)} 分钟`
    : value >= 1000 ? `${(value / 1000).toFixed(1)} 秒`
      : `${Math.round(value)} 毫秒`;
const money = (value) => `$${Number(value ?? 0).toFixed(4)}`;
const costNote = (total) => {
  if ((total.reviewCostSamples ?? 0) === 0 && (total.reviewCostMissing ?? 0) === 0) return "没有评审事件";
  return total.reviewCostMissing ? `${total.reviewCostMissing} 次未记录成本` : "均有成本记录";
};
const dateTime = (value) => value
  ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value))
  : "无记录";
const day = (value) => value ? value.slice(0, 10) : "无记录";

// DOM 构造：只写文本节点与属性，不拼接 HTML 字符串
function el(tag, { text, className, attrs = {} } = {}, children = []) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) item.setAttribute(key, String(value));
  }
  item.append(...children);
  return item;
}

function node(tag, attrs = {}, children = []) {
  const item = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) item.setAttribute(key, String(value));
  }
  item.append(...children);
  return item;
}

function text(value) {
  return document.createTextNode(String(value));
}

function metricList(entries) {
  const list = el("dl", { className: "metric-list" });
  for (const [label, value] of entries) {
    list.append(el("dt", { text: label }), el("dd", { text: String(value) }));
  }
  return list;
}

function empty(message) {
  return el("p", { className: "empty", text: message });
}

function chip(tone, label) {
  const attrs = tone ? { "data-tone": tone } : {};
  return el("span", { className: "chip", attrs }, [el("span", { className: "dot", attrs: { "aria-hidden": "true" } }), el("span", { text: label })]);
}

function panel(title, sub, content, wide = false) {
  const heading = el("div", {}, [el("h2", { className: "panel-title", text: title })]);
  if (sub) heading.append(el("p", { className: "panel-sub", text: sub }));
  return el("section", { className: `panel${wide ? " detail-wide" : ""}` }, [el("div", { className: "panel-head" }, [heading]), content]);
}

// 浮层提示：悬停与键盘焦点共用
const tooltip = $("tooltip");
let tooltipOwner = null;

function positionTooltip(x, y) {
  const rect = tooltip.getBoundingClientRect();
  const width = rect.width || 180;
  const height = rect.height || 60;
  const left = Math.min(Math.max(8, x - width / 2), Math.max(8, window.innerWidth - width - 8));
  const top = y - height - 14 < 8 ? y + 20 : y - height - 14;
  tooltip.style.setProperty("--tx", `${Math.round(left)}px`);
  tooltip.style.setProperty("--ty", `${Math.round(top)}px`);
}

function showTooltip(title, rows, x, y, owner) {
  const content = [el("p", { className: "tooltip-title", text: title })];
  if (rows.length === 0) content.push(el("p", { className: "tooltip-empty", text: "该周没有样本" }));
  for (const row of rows) {
    content.push(el("div", { className: "tooltip-row" }, [
      el("span", { className: `tooltip-key ${row.cls}` }),
      el("span", { className: "tooltip-name", text: row.label }),
      el("span", { className: "tooltip-value", text: row.value }),
    ]));
  }
  tooltip.replaceChildren(...content);
  tooltip.hidden = false;
  tooltipOwner = owner ?? null;
  positionTooltip(x, y);
}

function hideTooltip(owner) {
  if (owner && tooltipOwner && tooltipOwner !== owner) return;
  tooltip.hidden = true;
  tooltipOwner = null;
}

// 图表基础
function weekGrid(weeks) {
  if (weeks.length === 0) return [];
  const byKey = new Map(weeks.map((week) => [week.week, week]));
  const first = Date.parse(`${weeks[0].week}T00:00:00.000Z`);
  const last = Date.parse(`${weeks[weeks.length - 1].week}T00:00:00.000Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return weeks.map((week) => ({ key: week.week, bucket: week }));
  const out = [];
  for (let time = first; time <= last; time += 7 * 86400000) {
    const key = new Date(time).toISOString().slice(0, 10);
    out.push({ key, bucket: byKey.get(key) ?? null });
  }
  return out;
}

function niceStep(value) {
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(value, 1))));
  for (const candidate of [1, 2, 2.5, 5, 10]) {
    if (value <= candidate * pow) return candidate * pow;
  }
  return 10 * pow;
}

function niceScale(maxValue) {
  let step = niceStep(Math.max(1, maxValue) / 4);
  if (step < 1) step = 1;
  return { step, max: step * 4 };
}

function columnPath(x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height));
  return `M${x},${y + height} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + width - r},${y} Q${x + width},${y} ${x + width},${y + r} L${x + width},${y + height} Z`;
}

function labelIndices(length, stride) {
  const candidates = [];
  for (let index = 0; index < length; index += stride) candidates.push(index);
  if (candidates[candidates.length - 1] !== length - 1) candidates.push(length - 1);
  return candidates;
}

function svgHeight(svg) {
  return Number(svg.getAttribute("height")) || 0;
}

function bindPointInteractions(svg, points, { crosshair, dots = [], y, onShow, onHide } = {}) {
  if (points.length === 0) return;
  const layer = node("g", {});
  const height = svgHeight(svg);
  const band = points.length > 1 ? Math.abs(points[1].x - points[0].x) : 48;
  const deactivate = () => {
    if (crosshair) crosshair.classList.remove("active");
    for (const dot of dots) dot.node.classList.remove("active");
  };
  const activate = (point, x, yPos) => {
    if (crosshair) {
      crosshair.setAttribute("x1", String(point.x));
      crosshair.setAttribute("x2", String(point.x));
      crosshair.classList.add("active");
    }
    dots.forEach((dot, index) => {
      const value = point.values[index];
      if (value === null || value === undefined || !Number.isFinite(value)) {
        dot.node.classList.remove("active");
        return;
      }
      dot.node.setAttribute("cx", String(point.x));
      dot.node.setAttribute("cy", String(y(value)));
      dot.node.classList.add("active");
    });
    onShow?.(point);
    showTooltip(point.title, point.rows, x, yPos, layer);
  };
  const hide = () => {
    deactivate();
    onHide?.();
    hideTooltip(layer);
  };
  const left = points[0].x - band / 2;
  const overlay = node("rect", { x: left, y: 0, width: band * points.length, height, fill: "transparent" });
  layer.append(overlay);
  const nearest = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const scale = rect.width / (Number(svg.getAttribute("width")) || rect.width);
    const local = (clientX - rect.left) / (scale || 1);
    let best = points[0];
    for (const point of points) {
      if (Math.abs(point.x - local) < Math.abs(best.x - local)) best = point;
    }
    return best;
  };
  overlay.addEventListener("pointermove", (event) => activate(nearest(event.clientX), event.clientX, event.clientY));
  overlay.addEventListener("pointerleave", hide);
  for (const point of points) {
    const hit = node("rect", { x: point.x - band / 2, y: 0, width: band, height, tabindex: "0", "aria-label": point.label, fill: "transparent" });
    hit.style.pointerEvents = "none";
    hit.addEventListener("focus", () => {
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / (Number(svg.getAttribute("width")) || rect.width);
      activate(point, rect.left + point.x * scale, rect.top + 48);
    });
    hit.addEventListener("blur", hide);
    layer.append(hit);
  }
  svg.append(layer);
}

function drawRateChart(width, weeks) {
  const grid = weekGrid(weeks);
  const height = 250;
  const m = { top: 16, right: 64, bottom: 30, left: 44 };
  const plotW = Math.max(40, width - m.left - m.right);
  const plotH = height - m.top - m.bottom;
  const svg = node("svg", { class: "chart", width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": "每周验证首过率与评审拒绝率折线图，可逐周聚焦查看数值" });
  if (grid.length === 0) {
    svg.append(node("text", { x: width / 2, y: height / 2, "text-anchor": "middle" }, [text("当前时间范围内没有可形成趋势的事件")]));
    return svg;
  }
  const x = (index) => m.left + (grid.length === 1 ? plotW / 2 : (index / (grid.length - 1)) * plotW);
  const y = (value) => m.top + plotH * (1 - value);

  for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
    const ty = y(tick);
    svg.append(node("line", { class: "grid-line", x1: m.left, x2: m.left + plotW, y1: ty, y2: ty }));
    svg.append(node("text", { x: m.left - 8, y: ty + 4, "text-anchor": "end" }, [text(`${Math.round(tick * 100)}%`)]));
  }
  svg.append(node("line", { class: "axis-line", x1: m.left, x2: m.left + plotW, y1: m.top + plotH, y2: m.top + plotH }));

  const stride = Math.max(1, Math.ceil(grid.length / 12));
  const keep = [];
  for (const index of labelIndices(grid.length, stride).slice().reverse()) {
    const px = x(index);
    if (keep.length > 0 && keep[keep.length - 1] - px < 34) continue;
    keep.push(px);
  }
  for (const px of keep) {
    svg.append(node("text", { x: px, y: height - 8, "text-anchor": "middle" }, [text(grid[Math.round((px - m.left) / (plotW || 1) * (grid.length - 1))]?.key.slice(5) ?? "")]));
  }

  const endLabels = [];
  for (const item of RATE_SERIES) {
    let run = [];
    const flush = () => {
      if (run.length > 1) svg.append(node("polyline", { class: `line-${item.cls}`, points: run.map((point) => `${point.x},${point.y}`).join(" ") }));
      else if (run.length === 1) svg.append(node("circle", { class: `dot-${item.cls}`, cx: run[0].x, cy: run[0].y, r: 3.5 }));
      run = [];
    };
    grid.forEach((entry, index) => {
      const value = entry.bucket?.[item.field];
      if (value === null || value === undefined || !Number.isFinite(value)) {
        flush();
        return;
      }
      run.push({ x: x(index), y: y(value) });
    });
    flush();
    for (let index = grid.length - 1; index >= 0; index -= 1) {
      const value = grid[index].bucket?.[item.field];
      if (value === null || value === undefined || !Number.isFinite(value)) continue;
      svg.append(node("circle", { class: `dot-${item.cls}`, cx: x(index), cy: y(value), r: 4 }));
      endLabels.push({ x: x(index) + 9, y: Math.max(m.top + 10, Math.min(m.top + plotH - 4, y(value) + 4)), value: compactPercent(value) });
      break;
    }
  }
  endLabels.sort((left, right) => left.y - right.y);
  for (let index = 1; index < endLabels.length; index += 1) {
    if (endLabels[index].y - endLabels[index - 1].y < 14) endLabels[index].y = endLabels[index - 1].y + 14;
  }
  for (const label of endLabels) {
    svg.append(node("text", { class: "end-label", x: label.x, y: label.y }, [text(label.value)]));
  }

  const crosshair = node("line", { class: "crosshair", x1: m.left, x2: m.left, y1: m.top, y2: m.top + plotH });
  svg.append(crosshair);
  const dots = RATE_SERIES.map((item) => {
    const dot = node("circle", { class: `dot-${item.cls} focus-dot`, cx: 0, cy: 0, r: 4 });
    svg.append(dot);
    return dot;
  });
  const points = grid.map((entry, index) => {
    const rows = RATE_SERIES
      .filter((item) => Number.isFinite(entry.bucket?.[item.field]))
      .map((item) => ({ label: item.label, value: percent(entry.bucket[item.field]), cls: item.cls }));
    return {
      x: x(index),
      title: `${entry.key} 当周`,
      rows,
      values: RATE_SERIES.map((item) => (Number.isFinite(entry.bucket?.[item.field]) ? entry.bucket[item.field] : null)),
      label: rows.length ? `${entry.key} 当周，${rows.map((row) => `${row.label} ${row.value}`).join("，")}` : `${entry.key} 当周没有样本`,
    };
  });
  bindPointInteractions(svg, points, { crosshair, dots: RATE_SERIES.map((item, index) => ({ node: dots[index] })), y });
  return svg;
}

function drawVolumeChart(width, weeks) {
  const grid = weekGrid(weeks);
  const height = 250;
  const m = { top: 16, right: 18, bottom: 30, left: 40 };
  const plotW = Math.max(40, width - m.left - m.right);
  const plotH = height - m.top - m.bottom;
  const svg = node("svg", { class: "chart", width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": "每周流程量柱状图，可逐周聚焦查看数值" });
  if (grid.length === 0) {
    svg.append(node("text", { x: width / 2, y: height / 2, "text-anchor": "middle" }, [text("当前时间范围内没有可形成趋势的事件")]));
    return svg;
  }
  const maxValue = Math.max(1, ...grid.map((entry) => entry.bucket
    ? Math.max(entry.bucket.verifyRuns ?? 0, entry.bucket.reviews ?? 0, entry.bucket.merges ?? 0)
    : 0));
  const { step, max } = niceScale(maxValue);
  const y = (value) => m.top + plotH * (1 - value / max);

  for (let index = 0; index <= 4; index += 1) {
    const value = step * index;
    svg.append(node("line", { class: "grid-line", x1: m.left, x2: m.left + plotW, y1: y(value), y2: y(value) }));
    svg.append(node("text", { x: m.left - 8, y: y(value) + 4, "text-anchor": "end" }, [text(String(value))]));
  }
  svg.append(node("line", { class: "axis-line", x1: m.left, x2: m.left + plotW, y1: m.top + plotH, y2: m.top + plotH }));

  const band = plotW / grid.length;
  const gap = 2;
  const barWidth = Math.max(3, Math.min(24, (band * 0.66 - gap * (VOLUME_SERIES.length - 1)) / VOLUME_SERIES.length));
  const groupWidth = barWidth * VOLUME_SERIES.length + gap * (VOLUME_SERIES.length - 1);
  const groupLeft = (index) => m.left + band * index + (band - groupWidth) / 2;

  const highlights = [];
  const bars = node("g", {});
  grid.forEach((entry, index) => {
    const highlight = node("rect", { class: "band-hover", x: m.left + band * index + 2, y: m.top, width: Math.max(4, band - 4), height: plotH, rx: 6 });
    svg.append(highlight);
    highlights.push(highlight);
    VOLUME_SERIES.forEach((item, seriesIndex) => {
      const value = entry.bucket?.[item.field] ?? 0;
      if (!Number.isFinite(value) || value <= 0) return;
      const barHeight = Math.max(2, plotH * (value / max));
      bars.append(node("path", {
        class: `bar-${item.cls}`,
        d: columnPath(groupLeft(index) + seriesIndex * (barWidth + gap), m.top + plotH - barHeight, barWidth, barHeight, 4),
      }));
    });
  });
  svg.append(bars);

  const stride = Math.max(1, Math.ceil(grid.length / 12));
  for (const index of labelIndices(grid.length, stride)) {
    const px = m.left + band * index + band / 2;
    svg.append(node("text", { x: px, y: height - 8, "text-anchor": "middle" }, [text(grid[index].key.slice(5))]));
  }

  const points = grid.map((entry, index) => {
    const rows = VOLUME_SERIES.map((item) => ({ label: item.label, value: String(entry.bucket?.[item.field] ?? 0), cls: item.cls }));
    return {
      x: m.left + band * index + band / 2,
      title: `${entry.key} 当周`,
      rows,
      values: VOLUME_SERIES.map((item) => entry.bucket?.[item.field] ?? 0),
      label: `${entry.key} 当周，${rows.map((row) => `${row.label} ${row.value}`).join("，")}`,
    };
  });
  bindPointInteractions(svg, points, {
    y: (value) => m.top + plotH * (1 - value / max),
    onShow: (point) => {
      highlights.forEach((highlight, index) => highlight.classList.toggle("active", points[index] === point));
    },
    onHide: () => {
      for (const highlight of highlights) highlight.classList.remove("active");
    },
  });
  return svg;
}

function sparkline(values, { domain = "count", width = 88, height = 24 } = {}) {
  const finite = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value));
  if (finite.length < 2) return null;
  const max = domain === "rate" ? 1 : Math.max(...finite, 1);
  const scale = (value) => height - 3 - (Math.min(value, max) / (max || 1)) * (height - 6);
  const step = width / Math.max(1, values.length - 1);
  const svg = node("svg", { class: "sparkline", width, height, viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true", focusable: "false" });
  let run = [];
  const flush = () => {
    if (run.length > 1) {
      const line = run.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`);
      svg.append(node("path", { class: "spark-area", d: `M${run[0].x.toFixed(1)},${height} L${line.join(" L")} L${run[run.length - 1].x.toFixed(1)},${height} Z` }));
      svg.append(node("polyline", { class: "spark-line", points: line.join(" ") }));
    }
    run = [];
  };
  let last = null;
  values.forEach((value, index) => {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      flush();
      return;
    }
    last = { x: 1 + index * step, y: scale(value) };
    run.push(last);
  });
  flush();
  if (last) svg.append(node("circle", { class: "spark-dot", cx: last.x, cy: last.y, r: 2.2 }));
  return svg;
}

function statCard({ label, value, note, spark }) {
  const foot = el("div", { className: "stat-foot" }, [el("small", { className: "stat-note", text: note })]);
  if (spark) {
    const chart = sparkline(spark.values, { domain: spark.domain });
    if (chart) foot.append(el("span", { className: "stat-spark" }, [chart]));
  }
  return el("dl", { className: "stat" }, [el("dt", { text: label }), el("dd", { text: value }), foot]);
}

function renderLegend(host, items, type) {
  host.replaceChildren(el("ul", { className: "legend" }, items.map((item) => el("li", {}, [
    el("span", { className: `legend-key ${type} ${item.cls}`, attrs: { "aria-hidden": "true" } }),
    el("span", { text: item.label }),
  ]))));
}

// 图表挂载：容器宽度变化时按真实像素重绘，避免文字随 viewBox 缩放
const chartJobs = new Map();
let resizeObserver = null;

function redrawChart(host) {
  const job = chartJobs.get(host);
  if (!job || !host.isConnected) return;
  const width = Math.max(300, Math.floor(host.clientWidth || 300));
  host.dataset.chartWidth = String(width);
  host.replaceChildren(job.draw(width, job.data));
}

function mountChart(host, data, draw) {
  chartJobs.set(host, { data, draw });
  if (!resizeObserver && typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = Math.floor(entry.contentRect.width);
        if (width < 180) continue;
        if (Math.abs(Number(entry.target.dataset.chartWidth ?? 0) - width) < 8) continue;
        redrawChart(entry.target);
      }
    });
  }
  resizeObserver?.observe(host);
  redrawChart(host);
}

// 总览
function renderSummary(snapshot) {
  const total = snapshot.metrics?.total ?? {};
  const weeks = snapshot.metrics?.weeks ?? [];
  const coverage = snapshot.coverage ?? {};
  const events = snapshot.projects.reduce((sum, project) => sum + (project.activityCount ?? 0), 0);
  const activeProjects = snapshot.projects.filter((project) => project.activeDays > 0).length;
  const tiles = [
    { label: "已登记项目", value: number.format(coverage.registeredProjects ?? 0), note: `${activeProjects} 个窗口内活跃` },
    { label: "流程事件", value: number.format(events), note: "验证、评审、交付与策略等", spark: { values: weeks.map((week) => (week.verifyRuns ?? 0) + (week.reviews ?? 0) + (week.merges ?? 0) + (week.submits ?? 0)) } },
    { label: "正式验证", value: number.format(total.verifyRuns ?? 0), note: `首过 ${total.verifyFirstPass ?? 0}/${total.verifyTrees ?? 0}`, spark: { values: weeks.map((week) => week.verifyRuns ?? 0) } },
    {
      label: "验证首过率",
      value: compactPercent(total.verifyFirstPassRate),
      note: total.verifyFirstPassRate === null || total.verifyFirstPassRate === undefined ? "窗口内没有正式验证" : `${total.verifyFirstPass ?? 0} 次首过 / ${total.verifyTrees ?? 0} 个验证树`,
      spark: { values: weeks.map((week) => week.verifyFirstPassRate ?? null), domain: "rate" },
    },
    { label: "正式评审", value: number.format(total.reviews ?? 0), note: `探索性 ${total.exploratoryReviews ?? 0} 次不计入`, spark: { values: weeks.map((week) => week.reviews ?? 0) } },
    {
      label: "评审拒绝率",
      value: compactPercent(total.reviewRejectRate),
      note: total.reviewRejectRate === null || total.reviewRejectRate === undefined ? "窗口内没有正式评审" : `${total.reviewRejected ?? 0} 次拒绝 / ${total.reviews ?? 0} 次评审`,
      spark: { values: weeks.map((week) => week.reviewRejectRate ?? null), domain: "rate" },
    },
    { label: "本地合并", value: number.format(total.merges ?? 0), note: `PR 就绪 ${total.submits ?? 0} · 同步 ${total.syncs ?? 0}` },
    { label: "策略拒绝", value: number.format(total.policyDenials ?? 0), note: "没有全部调用分母" },
    { label: "验证耗时", value: seconds(total.verifyDurationMedianMs), note: total.verifyDurationAverageMs === null || total.verifyDurationAverageMs === undefined ? "窗口内没有耗时记录" : `累计 ${seconds(total.verifyDurationMs)}` },
    { label: "评审成本", value: money(total.reviewCostUsd), note: costNote(total) },
  ];
  $("summary-cards").replaceChildren(...tiles.map((tile) => statCard(tile)));

  renderLegend($("overview-legend"), RATE_SERIES, "line");
  mountChart($("overview-chart"), weeks, drawRateChart);
  renderAttention(snapshot);
  renderCoverage(snapshot);
  renderActivity(snapshot);
}

// 与上一同等窗口比较；账本没覆盖上一窗口时明确说明，不当作「新出现」
function insightDelta(insight) {
  if (!Number.isFinite(insight.count)) return null;
  if (insight.previousCount === null || insight.previousCount === undefined) return { text: "上一窗口无完整数据", diff: null };
  const diff = insight.count - insight.previousCount;
  if (insight.previousCount === 0) return { text: "上一窗口未出现", diff };
  if (diff === 0) return { text: "与上一窗口持平", diff };
  return { text: `${diff > 0 ? "↑" : "↓"} 比上一窗口${diff > 0 ? "多" : "少"} ${Math.abs(diff)}`, diff };
}

function attentionOrder(left, right) {
  const rank = (insight) => {
    const index = INSIGHT_GROUPS.findIndex((group) => group.code === insight.code);
    return index < 0 ? INSIGHT_GROUPS.length : index;
  };
  const increase = (insight) => insightDelta(insight)?.diff ?? -Infinity;
  return rank(left) - rank(right) || increase(right) - increase(left) || (right.count ?? 0) - (left.count ?? 0);
}

function renderAttention(snapshot) {
  const insights = [...(snapshot.insights ?? [])].sort(attentionOrder);
  $("attention-count").textContent = String(insights.length);
  if (insights.length === 0) {
    $("attention").replaceChildren(empty("所选时间范围内没有由确定性规则产生的改进提示。"));
    return;
  }
  const items = insights.slice(0, 6).map((insight) => {
    const group = insightGroup(insight.code);
    const delta = insightDelta(insight);
    const body = el("span", { className: "attention-body" }, [el("span", { text: insight.summary })]);
    if (delta) body.append(el("span", { className: "attention-delta", text: delta.text }));
    return el("li", {}, [
      el("a", { attrs: { href: `#project=${insight.projectId}` } }, [chip(group.tone, group.label), body]),
    ]);
  });
  const list = el("ul", { className: "attention-list" }, items);
  if (insights.length <= items.length) {
    $("attention").replaceChildren(list);
    return;
  }
  $("attention").replaceChildren(list, el("p", { className: "panel-sub" }, [
    text(`另有 ${insights.length - items.length} 条，`),
    el("a", { text: "查看全部", attrs: { href: "#insights" } }),
  ]));
}

function renderCoverage(snapshot) {
  const coverage = snapshot.coverage ?? {};
  $("coverage").replaceChildren(metricList([
    ["成功读取", coverage.readSucceededProjects ?? 0],
    ["读取失败", coverage.readFailedProjects ?? 0],
    ["无账本", coverage.noDataProjects ?? 0],
    ["窗口内无活动", coverage.noActivityProjects ?? 0],
    ["失联 / 不可读 / 无效", `${coverage.missingProjects ?? 0} / ${coverage.unreadableProjects ?? 0} / ${coverage.invalidProjects ?? 0}`],
    ["旧事件（无法可靠去重）", coverage.legacyEvents ?? 0],
    ["重复 / 坏行 / 未知事件", `${coverage.duplicateEvents ?? 0} / ${coverage.invalidLines ?? 0} / ${coverage.unknownEvents ?? 0}`],
    ["事件时间范围", `${day(coverage.firstEventAt)} 至 ${day(coverage.lastEventAt)}`],
  ]));
}

function renderActivity(snapshot) {
  const active = snapshot.projects
    .filter((project) => (project.activityCount ?? 0) > 0)
    .sort((left, right) => right.activityCount - left.activityCount);
  if (active.length === 0) {
    $("activity").replaceChildren(empty("窗口内没有记录到流程事件。数据缺失不等于零，先确认账本是否在写入。"));
    return;
  }
  const max = Math.max(...active.map((project) => project.activityCount), 1);
  const shown = active.slice(0, 8);
  const rest = active.slice(8);
  const rows = shown.map((project) => {
    const fill = el("span", { className: "bar-fill" });
    fill.style.setProperty("--value", `${Math.max(2, (project.activityCount / max) * 100)}%`);
    return el("li", {}, [
      el("a", { className: "bar-row", attrs: { href: `#project=${project.projectId}` } }, [
        el("span", { className: "bar-label", text: project.displayName }),
        el("span", { className: "bar-track", attrs: { "aria-hidden": "true" } }, [fill]),
        el("span", { className: "bar-value", text: number.format(project.activityCount) }),
      ]),
    ]);
  });
  if (rest.length > 0) {
    const restTotal = rest.reduce((sum, project) => sum + project.activityCount, 0);
    const fill = el("span", { className: "bar-fill" });
    fill.style.setProperty("--value", `${Math.max(2, (restTotal / max) * 100)}%`);
    rows.push(el("li", {}, [
      el("span", { className: "bar-row" }, [
        el("span", { className: "bar-label", text: `其他 ${rest.length} 个项目` }),
        el("span", { className: "bar-track", attrs: { "aria-hidden": "true" } }, [fill]),
        el("span", { className: "bar-value", text: number.format(restTotal) }),
      ]),
    ]));
  }
  $("activity").replaceChildren(el("ul", { className: "bar-list" }, rows));
}

// 项目列表
function cell(value, label, raw, className = "") {
  return el("td", { text: String(value), className, attrs: { "data-label": label, "data-value": raw ?? (typeof value === "number" ? value : "") } });
}

function projectRow(project) {
  const row = el("tr");
  const stateChip = PROJECT_STATE[project.state] ?? [null, project.status];
  row.append(
    el("th", { attrs: { scope: "row", "data-value": project.displayName } }, [
      el("a", { text: project.displayName, attrs: { href: `#project=${project.projectId}` } }),
    ]),
    el("td", { attrs: { "data-label": "登记状态", "data-value": project.state } }, [chip(stateChip[0], stateChip[1])]),
    cell(project.activeDays, "活跃天数", project.activeDays, "num"),
    cell(project.activityCount, "流程事件", project.activityCount, "num"),
    cell(project.taskRates.verifyPerDeliveredTask === null ? "暂无交付" : project.taskRates.verifyPerDeliveredTask.toFixed(2), "验证/交付任务", project.taskRates.verifyPerDeliveredTask ?? "", "num"),
    cell(percent(project.metrics.total.verifyFirstPassRate), "验证首过率", project.metrics.total.verifyFirstPassRate ?? "", "num"),
    cell(percent(project.metrics.total.reviewRejectRate), "评审拒绝率", project.metrics.total.reviewRejectRate ?? "", "num"),
    cell(project.metrics.total.policyDenials, "策略拒绝", project.metrics.total.policyDenials, "num"),
    cell(project.lastHarnessVersion ?? project.latestEventHarnessVersion ?? "未记录", "harness 版本", project.lastHarnessVersion ?? ""),
    cell(project.config?.delivery.mode ?? "未知", "交付模式", project.config?.delivery.mode ?? ""),
  );
  return row;
}

function makeSortable(table) {
  const sort = (button) => {
    const header = button.closest("th");
    const direction = header.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
    for (const item of table.tHead.rows[0].cells) item.removeAttribute("aria-sort");
    header.setAttribute("aria-sort", direction);
    const index = header.cellIndex;
    const type = header.dataset.type;
    const factor = direction === "ascending" ? 1 : -1;
    const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
    const value = (row) => row.cells[index].dataset.value ?? row.cells[index].textContent.trim();
    const rows = [...table.tBodies[0].rows].sort((left, right) => {
      const a = value(left);
      const b = value(right);
      if (a === "" && b !== "") return 1;
      if (b === "" && a !== "") return -1;
      return factor * (type === "number" ? Number(a) - Number(b) : collator.compare(a, b));
    });
    for (const row of rows) table.tBodies[0].append(row);
    $("status").textContent = `已按${button.textContent.trim()}${direction === "ascending" ? "升序" : "降序"}排列，共 ${rows.length} 个项目`;
  };
  table.addEventListener("command", (event) => {
    if (event.command === "--sort") sort(event.source);
  });
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    for (const button of table.tHead.querySelectorAll("button[command='--sort']")) {
      button.addEventListener("click", () => sort(button));
    }
  }
}

function applyProjectFilter() {
  const table = document.querySelector("#project-table table");
  if (!table) return;
  const rows = [...table.tBodies[0].rows];
  let visible = 0;
  for (const row of rows) {
    const match = !state.filter || row.textContent.toLowerCase().includes(state.filter);
    row.hidden = !match;
    if (match) visible += 1;
  }
  table.caption.textContent = state.filter
    ? `匹配 ${visible} / ${rows.length} 个项目（筛选词 ${state.filter}）`
    : `${rows.length} 个已登记项目，可逐列排序`;
  $("status").textContent = `当前显示 ${visible} 个登记项目`;
}

function renderProjects(snapshot) {
  if (snapshot.projects.length === 0) {
    $("project-table").replaceChildren(empty("还没有登记项目。先在项目目录运行 harness projects add <路径>。"));
    return;
  }
  const columns = [
    ["项目", "text"], ["登记状态", "text"], ["活跃天数", "number"], ["流程事件", "number"], ["验证/交付任务", "number"], ["验证首过率", "number"],
    ["评审拒绝率", "number"], ["策略拒绝", "number"], ["harness 版本", "text"], ["交付模式", "text"],
  ];
  const table = el("table", { className: "data", attrs: { id: "projects-data" } });
  table.append(el("caption", { attrs: { id: "projects-caption" }, text: `${snapshot.projects.length} 个已登记项目，可逐列排序` }));
  const head = el("tr");
  for (const [label, type] of columns) {
    head.append(el("th", { attrs: { scope: "col", "data-type": type } }, [
      el("button", { text: label, attrs: { type: "button", commandfor: "projects-data", command: "--sort" } }),
    ]));
  }
  table.append(el("thead", {}, [head]), el("tbody", {}, snapshot.projects.map(projectRow)));
  const wrapper = el("div", { className: "table-wrap", attrs: { tabindex: "0", role: "region", "aria-labelledby": "projects-caption" } }, [table]);
  $("project-table").replaceChildren(wrapper);
  makeSortable(table);
  applyProjectFilter();
}

// 每日热力图
const HEAT_LABELS = { verify: "正式验证", review: "正式评审", merge: "本地合并", "submit.ready": "PR 就绪", "policy.deny": "策略拒绝", "escalate.open": "上报" };

function heatLevel(count, max) {
  if (count === null || count === undefined) return "none";
  if (count <= 0 || max <= 0) return "0";
  const ratio = count / max;
  return ratio <= 0.25 ? "1" : ratio <= 0.5 ? "2" : ratio <= 0.75 ? "3" : "4";
}

function drawHeatmap(width, data) {
  const allDays = data?.days ?? [];
  const types = data?.types ?? [];
  const m = { top: 4, left: width < 520 ? 64 : 76, right: 8, bottom: 26 };
  const rowH = 20;
  const rowGap = 3;
  const height = m.top + types.length * (rowH + rowGap) + m.bottom;
  const svg = node("svg", { class: "chart", width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": "每日流程事件热力图，可用方向键在格子间移动，完整数据见下方表格" });
  const plotW = Math.max(40, width - m.left - m.right);
  // 每格至少 7px，窄屏放不下时只画最近的日期，完整数据留给下方表格
  const days = allDays.slice(-Math.max(1, Math.floor(plotW / 7)));
  const note = $("heatmap-note");
  note.hidden = days.length === allDays.length;
  note.textContent = `当前宽度只显示最近 ${days.length} 天，共 ${allDays.length} 天，完整数据见下方表格。`;
  const step = Math.min(plotW / Math.max(1, days.length), 38);
  const cellW = Math.max(2, step - 2);
  const owner = {};
  const cells = [];
  let current = null;
  const release = () => {
    current?.classList.remove("active");
    current = null;
    hideTooltip(owner);
  };
  const reveal = (cell, entry, x, y) => {
    if (current !== cell) current?.classList.remove("active");
    current = cell;
    cell.classList.add("active");
    const rows = entry.counts
      ? types.map((type) => ({ label: HEAT_LABELS[type] ?? type, value: `${entry.counts[type]} 次`, cls: "s1" }))
      : [{ label: "当日没有任何记录", value: "无数据", cls: "" }];
    showTooltip(`${entry.date}（UTC）`, rows, x, y, owner);
  };
  types.forEach((type, row) => {
    const y = m.top + row * (rowH + rowGap);
    const name = HEAT_LABELS[type] ?? type;
    const max = Math.max(0, ...days.map((entry) => entry.counts?.[type] ?? 0));
    svg.append(node("text", { x: m.left - 10, y: y + rowH / 2 + 4, "text-anchor": "end" }, [text(name)]));
    days.forEach((entry, col) => {
      const count = entry.counts ? entry.counts[type] : null;
      const cell = node("rect", {
        class: `heat-cell heat-${heatLevel(count, max)}`,
        x: m.left + col * step,
        y,
        width: cellW,
        height: rowH,
        rx: Math.min(4, cellW / 2),
        tabindex: row === 0 && col === days.length - 1 ? "0" : "-1",
        "aria-label": count === null ? `${entry.date} ${name} 当日没有任何记录` : `${entry.date} ${name} ${count} 次`,
      });
      cell.addEventListener("pointermove", (event) => reveal(cell, entry, event.clientX, event.clientY));
      cell.addEventListener("pointerleave", release);
      cell.addEventListener("focus", () => {
        const box = cell.getBoundingClientRect();
        reveal(cell, entry, box.left + box.width / 2, box.top);
      });
      cell.addEventListener("blur", release);
      cell.addEventListener("keydown", (event) => {
        const delta = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[event.key];
        if (!delta) return;
        event.preventDefault();
        const nextRow = Math.min(types.length - 1, Math.max(0, row + delta[0]));
        const nextCol = Math.min(days.length - 1, Math.max(0, col + delta[1]));
        const next = cells[nextRow * days.length + nextCol];
        cell.setAttribute("tabindex", "-1");
        next.setAttribute("tabindex", "0");
        next.focus();
      });
      cells.push(cell);
      svg.append(cell);
    });
  });
  const labelStride = Math.max(1, Math.ceil(44 / step));
  days.forEach((entry, col) => {
    if ((days.length - 1 - col) % labelStride !== 0) return;
    svg.append(node("text", { x: m.left + col * step + cellW / 2, y: height - 8, "text-anchor": "middle" }, [text(entry.date.slice(5))]));
  });
  return svg;
}

function renderHeatLegend(host) {
  const swatch = (level) => el("span", { className: `heat-swatch heat-${level}`, attrs: { "aria-hidden": "true" } });
  host.replaceChildren(el("div", { className: "heat-scale" }, [
    el("span", { text: "少" }), swatch("1"), swatch("2"), swatch("3"), swatch("4"), el("span", { text: "多" }),
    swatch("0"), el("span", { text: "当日 0 次" }),
    swatch("none"), el("span", { text: "当日无记录" }),
  ]));
}

function renderHeatmap(snapshot) {
  const data = snapshot.dailyActivity;
  const host = $("heatmap");
  const days = data?.days ?? [];
  renderHeatLegend($("heatmap-legend"));
  if (days.every((entry) => !entry.counts)) {
    chartJobs.delete(host);
    $("heatmap-note").hidden = true;
    host.replaceChildren(empty("窗口内没有记录到流程事件。数据缺失不等于零，先确认账本是否在写入。"));
    $("heatmap-table").replaceChildren();
    return;
  }
  mountChart(host, data, drawHeatmap);
  const types = data.types;
  const table = el("table", { className: "data" });
  table.append(el("caption", { attrs: { id: "heatmap-caption" }, text: "每日事件次数（UTC 日，最近的日期在前）" }));
  table.append(el("thead", {}, [el("tr", {}, ["日期", ...types.map((type) => HEAT_LABELS[type] ?? type)].map((label, index) => el("th", { text: label, className: index === 0 ? "" : "num", attrs: { scope: "col" } })))]));
  table.append(el("tbody", {}, [...days].reverse().map((entry) => el("tr", {}, [
    el("th", { text: entry.date, attrs: { scope: "row" } }),
    ...types.map((type) => (entry.counts
      ? cell(entry.counts[type], HEAT_LABELS[type] ?? type, entry.counts[type], "num")
      : cell("无记录", HEAT_LABELS[type] ?? type, "", "num"))),
  ]))));
  $("heatmap-table").replaceChildren(el("div", { className: "table-wrap", attrs: { tabindex: "0", role: "region", "aria-labelledby": "heatmap-caption" } }, [table]));
}

// 趋势
function renderTrends(snapshot) {
  const weeks = snapshot.metrics?.weeks ?? [];
  renderHeatmap(snapshot);
  renderLegend($("volume-legend"), VOLUME_SERIES, "rect");
  renderLegend($("rate-legend"), RATE_SERIES, "line");
  mountChart($("chart-volume"), weeks, drawVolumeChart);
  mountChart($("chart-rates"), weeks, drawRateChart);

  const funnel = snapshot.taskFunnel ?? { tasks: [], unlinkedEvents: 0 };
  const delivered = funnel.tasks.filter((task) => task.delivery).length;
  const summary = metricList([
    ["可关联任务", funnel.tasks.length],
    ["已交付任务", delivered],
    ["无法关联事件", funnel.unlinkedEvents],
  ]);
  const content = [summary];
  if (funnel.tasks.length > 0) {
    content.push(el("ul", { className: "check-list" }, funnel.tasks.slice(0, 8).map((task) => el("li", {}, [
      el("span", { className: "check-id", text: task.branch }),
      el("span", { className: "check-text", text: [
        `验证 ${task.verifyRuns} 次`,
        `评审 ${task.reviewRuns} 次`,
        task.delivery ? `${task.delivery.kind} ${dateTime(task.delivery.at)}` : "未交付",
        task.syncAt ? `同步 ${dateTime(task.syncAt)}` : "未关联同步",
      ].join(" · ") }),
    ]))));
    if (funnel.tasks.length > 8) content.push(el("p", { className: "panel-sub", text: `另有 ${funnel.tasks.length - 8} 个任务未在此展开。` }));
  } else {
    content.push(empty("没有带稳定 taskId 的任务记录。"));
  }
  if (funnel.unlinkedEvents > 0) content.push(el("p", { className: "panel-sub", text: `${funnel.unlinkedEvents} 条事件无法可靠关联，未纳入任务漏斗。` }));
  $("funnel").replaceChildren(el("div", { className: "stack" }, content));

  if (weeks.length === 0) {
    $("trend-table").replaceChildren(empty("当前时间范围内没有可统计的周。"));
    return;
  }
  const table = el("table", { className: "data" });
  table.append(el("caption", { attrs: { id: "trend-caption" }, text: "每周核心指标" }));
  table.append(el("thead", {}, [el("tr", {}, ["周起始", "验证", "首过率", "评审", "拒绝率", "本地合并", "PR 就绪", "策略拒绝"].map((label, index) => el("th", { text: label, className: index === 0 ? "" : "num", attrs: { scope: "col" } })))]));
  table.append(el("tbody", {}, weeks.map((week) => el("tr", {}, [
    el("th", { text: week.week, attrs: { scope: "row" } }),
    cell(week.verifyRuns, "验证", week.verifyRuns, "num"),
    cell(percent(week.verifyFirstPassRate), "首过率", week.verifyFirstPassRate ?? "", "num"),
    cell(week.reviews, "评审", week.reviews, "num"),
    cell(percent(week.reviewRejectRate), "拒绝率", week.reviewRejectRate ?? "", "num"),
    cell(week.merges, "本地合并", week.merges, "num"),
    cell(week.submits, "PR 就绪", week.submits, "num"),
    cell(week.policyDenials, "策略拒绝", week.policyDenials, "num"),
  ]))));
  $("trend-table").replaceChildren(el("div", { className: "table-wrap", attrs: { tabindex: "0", role: "region", "aria-labelledby": "trend-caption" } }, [table]));
}

// 需要关注
async function copyCommand(button, command) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
    await navigator.clipboard.writeText(command);
    button.textContent = "已复制";
    $("status").textContent = "命令已复制到剪贴板";
  } catch {
    button.textContent = "复制失败";
    $("status").textContent = "复制失败，请手动选择命令文本";
  }
  setTimeout(() => { button.textContent = "复制"; }, 1800);
}

function copyRow(command) {
  const copy = el("button", { className: "copy-button", text: "复制", attrs: { type: "button", "aria-label": `复制命令 ${command}` } });
  copy.addEventListener("click", () => copyCommand(copy, command));
  return el("div", { className: "command-row" }, [el("code", { className: "command", text: command }), copy]);
}

// 行内建议：命令用途在组头说明一次；没有可运行的命令时说明原因，不给出会报错的命令
function insightAction(insight) {
  if (insight.command) return el("div", { className: "rank-action" }, [copyRow(insight.command)]);
  return el("div", { className: "rank-action" }, [el("span", { className: "rank-note", text: insight.commandNote ?? "没有可直接运行的建议命令" })]);
}

function insightRow(insight, group, { max, showProject, showCommand, projectName }) {
  const subject = el("div", { className: "rank-subject" }, [
    el("a", { text: group.ranked ? String(insight.subject ?? insight.summary) : insight.summary, attrs: { href: `#project=${insight.projectId}` } }),
  ]);
  if (showProject) subject.append(el("span", { className: "rank-project", text: projectName }));
  if (group.branchLabel && insight.lastBranch) subject.append(el("span", { className: "rank-project", text: `${group.branchLabel} ${insight.lastBranch}` }));
  if (!group.ranked) {
    subject.append(el("span", { className: "rank-evidence", text: insight.evidence }));
    const row = el("li", { className: "rank-row plain" }, [subject]);
    if (showCommand) row.append(insightAction(insight));
    return row;
  }
  const fill = el("span", { className: "bar-fill" });
  fill.style.setProperty("--value", `${Math.max(3, (insight.count / max) * 100)}%`);
  const delta = insightDelta(insight);
  const row = el("li", { className: "rank-row" }, [
    subject,
    el("span", { className: "bar-track rank-bar", attrs: { "aria-hidden": "true" } }, [fill]),
    el("span", { className: "rank-count", text: `${number.format(insight.count)} ${group.unit}` }),
    el("span", { className: "rank-delta", text: delta?.text ?? "" }),
    el("time", { className: "rank-time", text: insight.lastAt ? `最近 ${dateTime(insight.lastAt)}` : "", attrs: { datetime: insight.lastAt ?? null } }),
  ]);
  if (showCommand) row.append(insightAction(insight));
  return row;
}

function renderInsights(snapshot) {
  const insights = snapshot.insights ?? [];
  const overflow = snapshot.insightOverflow ?? {};
  $("insight-count").textContent = String(insights.length);
  $("insight-hint").textContent = `统计最近 ${snapshot.timeRange?.days ?? state.days} 天，并与上一同等时长的窗口比较。建议只由本机记录推导，命令仅供查看，不会在页面中执行。`;
  if (insights.length === 0) {
    $("insight-list").replaceChildren(empty("所选时间范围内没有改进提示。无提示不代表数据完整或项目已达到稳定状态。"));
    return;
  }
  const names = new Map(snapshot.projects.map((project) => [project.projectId, project.displayName]));
  const showProject = new Set(insights.map((insight) => insight.projectId)).size > 1 || snapshot.projects.length > 1;
  const groups = [...INSIGHT_GROUPS, OTHER_GROUP]
    .map((group) => ({ group, items: insights.filter((insight) => insightGroup(insight.code) === group) }))
    .filter(({ items }) => items.length > 0);
  const panels = groups.map(({ group, items }) => {
    const sorted = group.ranked ? [...items].sort((left, right) => right.count - left.count) : items;
    const sharedCommand = new Set(sorted.map((insight) => insight.command)).size === 1 ? sorted[0].command : null;
    const uncertainty = [...new Set(sorted.map((insight) => insight.uncertainty))];
    const max = Math.max(1, ...sorted.map((insight) => insight.count ?? 0));
    const titleId = `insight-group-${group.code ?? "other"}`;
    const head = el("div", { className: "panel-head" }, [
      el("div", {}, [
        el("div", { className: "group-title" }, [chip(group.tone, group.label), el("h2", { className: "panel-title", text: group.title, attrs: { id: titleId } })]),
        ...uncertainty.map((line) => el("p", { className: "panel-sub", text: line })),
      ]),
      el("span", { className: "count", text: String(sorted.length + (overflow[group.code] ?? 0)) }),
    ]);
    const content = [head];
    if (sharedCommand) content.push(el("div", { className: "group-command" }, [el("span", { className: "group-command-label", text: "建议命令" }), copyRow(sharedCommand)]));
    content.push(el("ul", { className: "rank-list" }, sorted.map((insight) => insightRow(insight, group, {
      max,
      showProject,
      showCommand: !sharedCommand,
      projectName: names.get(insight.projectId) ?? insight.projectId,
    }))));
    if (overflow[group.code]) content.push(el("p", { className: "panel-sub", text: `另有 ${overflow[group.code]} 项次数较少，未在此列出。` }));
    return el("section", { className: "panel", attrs: { "aria-labelledby": titleId } }, content);
  });
  $("insight-list").replaceChildren(...panels);
}

// 项目详情
function healthHistoryContent(project) {
  const history = project.healthHistory ?? [];
  if (history.length === 0) return empty("还没有健康历史。运行 harness metrics --all --capture-health，或启动 Dashboard 时加 --capture-health，显式记录一次采样。");
  const recent = [...history].reverse().slice(0, 8);
  const list = el("ul", { className: "check-list" }, recent.map((sample) => el("li", {}, [
    chip(sample.doctorOk ? "good" : "critical", sample.doctorOk ? "doctor 通过" : "doctor 未通过"),
    el("span", { className: "check-text", text: `${dateTime(sample.capturedAt)} · 配置 ${sample.config?.sourceCommit?.slice(0, 12) ?? "未知"} · 交付 ${sample.config?.delivery?.mode ?? "未知"}` }),
  ])));
  if (history.length <= recent.length) return list;
  return el("div", { className: "stack" }, [list, el("p", { className: "panel-sub", text: `仅显示最近 ${recent.length} 次采样，共 ${history.length} 次。` })]);
}

function healthContent(project) {
  const health = project.health;
  if (!health) return empty("当前没有健康读取结果。启动 Dashboard 时加 --capture-health 后刷新，可采集一次快照。");
  const doctor = health.doctor;
  const conformance = health.conformance;
  const passed = conformance.checks.filter((check) => check.ok).length;
  const failingDoctor = doctor.checks.filter((check) => !check.ok);
  const failingConformance = conformance.checks.filter((check) => !check.ok && !check.pending);
  const content = el("div", { className: "stack" }, [
    el("div", { className: "chip-row" }, [
      chip(doctor.ok ? "good" : "critical", doctor.ok ? "doctor 全部通过" : `doctor ${failingDoctor.length} 项未通过`),
      chip(conformance.ok ? "good" : failingConformance.length ? "critical" : "warning", `一致性 ${passed}/${conformance.checks.length} 通过`),
    ]),
  ]);
  const failing = [...failingDoctor, ...failingConformance];
  if (failing.length > 0) {
    content.append(el("ul", { className: "check-list" }, failing.slice(0, 8).map((check) => el("li", {}, [
      chip("critical", "未通过"),
      el("span", { className: "check-text" }, [el("span", { className: "check-id", text: check.id }), text(check.detail ? ` ${check.detail}` : "")]),
    ]))));
  }
  if (conformance.pendingCount > 0) content.append(el("p", { className: "panel-sub", text: `${conformance.pendingCount} 项一致性检查处于待定状态。` }));
  return content;
}

function taskFunnelContent(project) {
  const funnel = project.taskFunnel ?? { tasks: [], unlinkedEvents: 0 };
  if (funnel.tasks.length === 0) return empty("没有带稳定 taskId 的任务记录。");
  const shown = funnel.tasks.slice(0, 12);
  const list = el("ul", { className: "check-list" }, shown.map((task) => el("li", {}, [
    el("span", { className: "check-id", text: task.branch }),
    el("span", { className: "check-text", text: [
      `验证 ${task.verifyRuns} 次`,
      `评审 ${task.reviewRuns} 次`,
      task.delivery ? `${task.delivery.kind} ${dateTime(task.delivery.at)}` : "尚未交付",
      task.syncAt ? `同步 ${dateTime(task.syncAt)}` : "未关联同步",
    ].join(" · ") }),
  ])));
  const notes = [];
  if (funnel.tasks.length > shown.length) notes.push(`仅显示前 ${shown.length} 个任务，共 ${funnel.tasks.length} 个。`);
  if (funnel.unlinkedEvents > 0) notes.push(`${funnel.unlinkedEvents} 条事件无法可靠关联，未纳入任务漏斗。`);
  return el("div", { className: "stack" }, [
    list,
    ...notes.map((note) => el("p", { className: "panel-sub", text: note })),
  ]);
}

function obligationsContent(project) {
  const pending = project.postMerge?.pending ?? [];
  if (pending.length === 0) return empty("没有已读取到的待办。");
  const shown = pending.slice(0, 10);
  const list = el("ul", { className: "check-list" }, shown.map((item) => el("li", {}, [
    el("span", { className: "check-id", text: item.branch }),
    el("span", { className: "check-text", text: `${item.checkId} · ${item.howToVerify}` }),
  ])));
  if (pending.length <= shown.length) return list;
  return el("div", { className: "stack" }, [list, el("p", { className: "panel-sub", text: `仅显示前 ${shown.length} 项，共 ${pending.length} 项待办。` })]);
}

function failedSummary(failed) {
  return Array.isArray(failed) ? failed.join("、") : "";
}

function timelineContent(project) {
  const events = project.recentEvents ?? [];
  if (events.length === 0) return empty("当前没有流程事件。");
  return el("ol", { className: "timeline" }, events.map((event) => el("li", {}, [
    el("time", { text: dateTime(event.at), attrs: { datetime: event.at } }),
    el("span", { className: "event-name", text: event.event }),
    el("span", { className: "event-meta", text: [event.outcome, event.branch, event.checkId, failedSummary(event.failed)].filter(Boolean).join(" · ") || "未记录结果" }),
  ])));
}

function warningsContent(project) {
  const warnings = project.warnings ?? [];
  if (warnings.length === 0) return empty("没有发现账本解析或读取警告。");
  const shown = warnings.slice(0, 10);
  const list = el("ul", { className: "check-list" }, shown.map((warning) => el("li", {}, [
    chip("warning", warning.code),
    el("span", { className: "check-text", text: [warning.line ? `第 ${warning.line} 行` : null, warning.detail].filter(Boolean).join(" · ") || "未记录细节" }),
  ])));
  if (warnings.length <= shown.length) return list;
  return el("div", { className: "stack" }, [list, el("p", { className: "panel-sub", text: `仅显示前 ${shown.length} 条，共 ${warnings.length} 条警告。` })]);
}

function renderDetail(snapshot, projectId) {
  const project = snapshot.projects.find((item) => item.projectId === projectId);
  if (!project) {
    $("detail-content").replaceChildren(empty("该项目不在当前登记范围或快照中。"));
    return null;
  }
  const total = project.metrics.total;
  const stateChip = PROJECT_STATE[project.state] ?? [null, project.status];
  const chips = [chip(stateChip[0], stateChip[1])];
  if (project.config) chips.push(chip(null, `交付模式 ${project.config.delivery.mode}`));
  if (project.config) chips.push(chip(null, `规则 ${project.config.rules} · 检查 ${project.config.checks}`));
  const version = project.lastHarnessVersion ?? project.latestEventHarnessVersion;
  if (version) chips.push(chip(null, `harness ${version}`));

  const tiles = el("div", { className: "stat-grid" }, [
    statCard({ label: "验证首过率", value: compactPercent(total.verifyFirstPassRate), note: `首过 ${total.verifyFirstPass}/${total.verifyTrees}` }),
    statCard({ label: "评审拒绝率", value: compactPercent(total.reviewRejectRate), note: `${total.reviewRejected} 次拒绝 / ${total.reviews} 次评审` }),
    statCard({ label: "正式验证", value: number.format(total.verifyRuns), note: `定向 ${total.targetedVerifyRuns} · 复用检查 ${total.verifyReused}` }),
    statCard({ label: "正式评审", value: number.format(total.reviews), note: `探索性 ${total.exploratoryReviews} 次` }),
    statCard({ label: "本地合并", value: number.format(total.merges), note: `PR 就绪 ${total.submits} · 同步 ${total.syncs}` }),
    statCard({ label: "评审成本", value: money(total.reviewCostUsd), note: costNote(total) }),
  ]);

  const sections = [
    panel("项目与配置", null, metricList([
      ["主 Worktree", project.mainWorktree],
      ["登记状态", project.status],
      ["配置来源", project.config ? `${project.config.sourceRef}@${project.config.sourceCommit?.slice(0, 12) ?? "未知"}` : "无法读取"],
      ["主分支", project.config?.mainBranch ?? "未知"],
      ["自动检查 / 扩展检查", project.config ? `${project.config.automaticChecks} / ${project.config.extendedChecks}` : "未知"],
      ["要求评审 / 证据", project.config ? `${project.config.requireReview ? "是" : "否"} / ${project.config.requireEvidence ? "是" : "否"}` : "未知"],
      ["活跃天数 / 流程事件", `${project.activeDays} / ${project.activityCount}`],
      ["最近活动", dateTime(project.lastActivityAt)],
    ])),
    panel("采集时点健康", "doctor 与一致性检查", healthContent(project)),
    panel("健康与配置演进", "本机显式采样的历史", healthHistoryContent(project)),
    panel("任务流程漏斗", null, taskFunnelContent(project)),
    panel("合并后验收待办", null, obligationsContent(project)),
    panel("最近流程事件", null, timelineContent(project), true),
    panel("数据质量", "账本解析与读取警告", warningsContent(project), true),
  ];

  $("detail-content").replaceChildren(
    el("div", { className: "detail-head" }, chips),
    tiles,
    el("div", { className: "detail-grid" }, sections),
  );
  return project.displayName;
}

// 导航与数据加载
function navigate() {
  const hash = location.hash.slice(1);
  const detail = hash.startsWith("project=") ? hash.slice(8) : null;
  const view = detail ? "project-detail" : ["overview", "projects", "trends", "insights"].includes(hash) ? hash : "overview";
  for (const section of document.querySelectorAll(".view")) section.hidden = section.id !== view;
  const active = view === "project-detail" ? "projects" : view;
  for (const link of document.querySelectorAll("[data-view]")) {
    if (link.dataset.view === active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  let title = VIEW_TITLES[view] ?? VIEW_TITLES.overview;
  if (state.snapshot) {
    if (detail) title = renderDetail(state.snapshot, detail) ?? "项目详情";
    else if (view === "overview") renderSummary(state.snapshot);
  }
  $("view-title").textContent = title;
  document.title = `${title} | harness`;
  window.scrollTo({ top: 0, behavior: "auto" });
}

function updateRangeButtons() {
  for (const button of document.querySelectorAll("[data-days]")) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.days) === state.days));
  }
}

async function loadSnapshot() {
  const request = ++state.request;
  const hasData = Boolean(state.snapshot);
  $("loading").hidden = false;
  $("refresh").disabled = true;
  $("refresh").setAttribute("aria-busy", "true");
  $("error").hidden = true;
  if (hasData) $("content").classList.add("is-refetch");
  try {
    const response = await fetch(`/api/v1/snapshot?days=${state.days}`, { headers: { "X-Harness-Token": accessToken ?? "" }, cache: "no-store" });
    if (!response.ok) throw new Error(response.status === 401 ? "访问令牌无效，请使用启动命令输出的完整地址重新打开。" : `读取快照失败（HTTP ${response.status}）`);
    const snapshot = await response.json();
    if (request !== state.request) return;
    state.snapshot = snapshot;
    $("generated").textContent = `采集于 ${dateTime(snapshot.generatedAt)} · ${day(snapshot.timeRange.since)} 至 ${day(snapshot.timeRange.until)}`;
    renderSummary(snapshot);
    renderProjects(snapshot);
    renderTrends(snapshot);
    renderInsights(snapshot);
    navigate();
    $("status").textContent = `快照已更新，共 ${snapshot.projects.length} 个登记项目`;
  } catch (error) {
    if (request === state.request) {
      $("error").textContent = error.message;
      $("error").hidden = false;
    }
  } finally {
    if (request === state.request) {
      $("loading").hidden = true;
      $("refresh").disabled = false;
      $("refresh").removeAttribute("aria-busy");
      $("content").classList.remove("is-refetch");
    }
  }
}

// 外观
function storedTheme() {
  try {
    return localStorage.getItem(THEME_KEY) ?? "system";
  } catch {
    return "system";
  }
}

function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
  for (const button of document.querySelectorAll("[data-theme-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeMode === mode));
  }
}

function setTheme(mode) {
  applyTheme(mode);
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    /* 私有模式下忽略持久化失败 */
  }
  $("status").textContent = mode === "system" ? "外观已改为跟随系统" : mode === "light" ? "外观已改为浅色" : "外观已改为深色";
}

for (const button of document.querySelectorAll("[data-days]")) {
  button.addEventListener("click", () => {
    const days = Number(button.dataset.days);
    if (days === state.days) return;
    state.days = days;
    updateRangeButtons();
    loadSnapshot();
  });
}
for (const button of document.querySelectorAll("[data-theme-mode]")) {
  button.addEventListener("click", () => setTheme(button.dataset.themeMode));
}
$("refresh").addEventListener("click", loadSnapshot);
$("project-filter").addEventListener("input", (event) => {
  state.filter = event.target.value.trim().toLowerCase();
  applyProjectFilter();
});
window.addEventListener("hashchange", navigate);

applyTheme(storedTheme());
updateRangeButtons();
if (!accessToken) {
  $("error").textContent = "缺少访问令牌，请使用 harness dashboard 启动命令输出的完整地址。";
  $("error").hidden = false;
} else {
  history.replaceState(null, "", "#overview");
  loadSnapshot();
}
navigate();
