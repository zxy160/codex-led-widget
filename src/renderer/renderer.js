"use strict";

const api = window.codexQuota;
const element = id => document.getElementById(id);
const words = {
  zh: { brandName: "Codex 额度", remainingLabel: "剩余", primaryLabel: "5 小时窗口", secondaryLabel: "7 天窗口", planLabel: "计划",
    ok: "额度充足", warn: "额度偏低", empty: "额度用尽", loading: "读取中", unknown: "暂无额度数据", error: "读取失败",
    updated: "更新于", reset: "重置", refreshBtn: "刷新", minimizeBtn: "隐藏", closeBtn: "退出", pin: "置顶", unpin: "取消置顶" },
  en: { brandName: "Codex quota", remainingLabel: "remaining", primaryLabel: "5-hour window", secondaryLabel: "7-day window", planLabel: "Plan",
    ok: "Available", warn: "Low quota", empty: "Exhausted", loading: "Loading", unknown: "Quota unavailable", error: "Refresh failed",
    updated: "Updated", reset: "resets", refreshBtn: "Refresh", minimizeBtn: "Hide", closeBtn: "Quit", pin: "Pin", unpin: "Unpin" }
};
let lang = localStorage.getItem("widgetLanguage") === "en" ? "en" : "zh";
let pinned = true;
let ballOnly = new URLSearchParams(location.search).get("view") === "ball";
let quota;
let problem = "";
let busy = false;
let timer;

function formatWindow(data) {
  if (!Number.isFinite(data?.remainingPercent)) return "—";
  const date = new Date(data.resetsAt);
  const locale = lang === "zh" ? "zh-CN" : "en-GB";
  const stamp = data.resetsAt && Number.isFinite(date.getTime())
    ? date.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "";
  return data.remainingPercent + "%" + (stamp ? " · " + stamp + " " + words[lang].reset : "");
}

function render() {
  const t = words[lang];
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  for (const id of ["brandName","remainingLabel","primaryLabel","secondaryLabel","planLabel"]) element(id).textContent = t[id];
  const windows = [quota?.primary, quota?.secondary];
  const fiveHour = windows.find(w => w?.windowDurationMins === 300);
  const percent = ballOnly ? (problem ? null : fiveHour?.remainingPercent) : quota?.remainingPercent;
  document.body.classList.toggle("ball-only", ballOnly);
  let state = "loading";
  if (problem) state = "error";
  else if (Number.isFinite(percent)) state = percent <= 0 ? "empty" : percent < 10 ? "warn" : "ok";
  else if (quota) state = "unknown";
  document.body.dataset.state = state;
  element("stateText").textContent = t[state];
  element("remaining").textContent = Number.isFinite(percent) ? percent + "%" : "—";
  element("liquidFill").style.height = (percent ?? 0) + "%";
  element("primaryText").textContent = formatWindow(fiveHour);
  element("secondaryText").textContent = formatWindow(windows.find(w => w?.windowDurationMins === 10080));
  element("planText").textContent = quota?.planType?.toUpperCase() || "—";
  const last = quota ? t.updated + " " + new Date(quota.fetchedAt).toLocaleTimeString(lang === "zh" ? "zh-CN" : "en-GB", {hour12:false}) : "";
  const status = problem ? [t.error, problem, last].filter(Boolean).join(" · ") : last || t.loading;
  element("statusText").textContent = status;
  element("statusText").title = status;
  element("langBtn").textContent = lang === "zh" ? "EN" : "中文";
  element("pinBtn").classList.toggle("active", pinned);
  for (const id of ["pinBtn","refreshBtn","minimizeBtn","closeBtn"]) {
    const label = id === "pinBtn" ? (pinned ? t.unpin : t.pin) : t[id];
    element(id).title = label;
    element(id).setAttribute("aria-label", label);
  }
}

async function refresh() {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  try {
    quota = await api.getQuota();
    problem = "";
  } catch (error) {
    problem = error.message || String(error);
  } finally {
    busy = false;
    render();
    timer = setTimeout(refresh, 60000);
  }
}

element("langBtn").onclick = () => {
  lang = lang === "zh" ? "en" : "zh";
  localStorage.setItem("widgetLanguage", lang);
  render();
};
element("refreshBtn").onclick = refresh;
element("minimizeBtn").onclick = () => api.minimize();
element("closeBtn").onclick = () => api.close();
element("pinBtn").onclick = () => api.setAlwaysOnTop(!pinned);
api.onAlwaysOnTopChanged(value => { pinned = value; render(); });
api.onRefresh(refresh);
api.onBallOnlyChanged(value => { ballOnly = value; render(); });
api.getAlwaysOnTop().then(value => { pinned = value; render(); });
render();
refresh();
