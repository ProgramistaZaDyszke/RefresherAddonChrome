const RULES_KEY = "refreshRules";
const MIN_INTERVAL_SECONDS = 30;
const UNIT_SECONDS = {
  seconds: 1,
  minutes: 60,
  hours: 3600
};
const ICON_PATHS = {
  pause: "M8 6v12M16 6v12",
  play: "M8 5v14l11-7-11-7Z"
};

const elements = {
  form: document.querySelector("#ruleForm"),
  formTitle: document.querySelector("#formTitle"),
  domainInput: document.querySelector("#domainInput"),
  intervalInput: document.querySelector("#intervalInput"),
  unitInput: document.querySelector("#unitInput"),
  formError: document.querySelector("#formError"),
  submitButton: document.querySelector("#submitButton"),
  cancelButton: document.querySelector("#cancelButton"),
  rulesList: document.querySelector("#rulesList"),
  ruleTemplate: document.querySelector("#ruleTemplate"),
  emptyState: document.querySelector("#emptyState"),
  rulesSection: document.querySelector(".rules-section"),
  ruleCount: document.querySelector("#ruleCount"),
  nextRefresh: document.querySelector("#nextRefresh")
};

let rules = [];
let openTabs = [];
let editingRuleId = null;
let renderTimer = null;
let tabsTimer = null;

function hasChromeStorage() {
  return typeof chrome !== "undefined" && Boolean(chrome.storage?.local);
}

function hasChromeTabs() {
  return typeof chrome !== "undefined" && Boolean(chrome.tabs?.query);
}

async function storageGet(defaultValue = []) {
  if (!hasChromeStorage()) {
    return JSON.parse(localStorage.getItem(RULES_KEY) || "[]");
  }

  const result = await chrome.storage.local.get({ [RULES_KEY]: defaultValue });
  return Array.isArray(result[RULES_KEY]) ? result[RULES_KEY] : defaultValue;
}

async function storageSet(nextRules) {
  if (!hasChromeStorage()) {
    localStorage.setItem(RULES_KEY, JSON.stringify(nextRules));
    return;
  }

  await chrome.storage.local.set({ [RULES_KEY]: nextRules });

  try {
    await chrome.runtime.sendMessage({ type: "rulesChanged" });
  } catch {
    // Storage changes also wake the service worker; this is only a fast path.
  }
}

function createId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }

  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeDomain(input) {
  const trimmed = input.trim().toLowerCase();

  if (!trimmed) {
    throw new Error("Enter a domain or URL.");
  }

  const candidate = /^[a-z][a-z\d+\-.]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const url = new URL(candidate);
  const hostname = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");

  if (!hostname || hostname.includes("_")) {
    throw new Error("Enter a valid domain or URL.");
  }

  return hostname;
}

function tabMatchesDomain(tab, domain) {
  if (!tab.url || !domain) {
    return false;
  }

  try {
    const { hostname } = new URL(tab.url);
    const tabDomain = hostname.toLowerCase().replace(/^www\./, "");
    return tabDomain === domain || tabDomain.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

async function refreshOpenTabs() {
  if (!hasChromeTabs()) {
    openTabs = [];
    return;
  }

  try {
    openTabs = await chrome.tabs.query({});
  } catch {
    openTabs = [];
  }
}

function isDomainOpen(domain) {
  return openTabs.some((tab) => tabMatchesDomain(tab, domain));
}

function readIntervalSeconds() {
  const rawValue = Number(elements.intervalInput.value);
  const unit = elements.unitInput.value;
  const seconds = Math.round(rawValue * UNIT_SECONDS[unit]);

  if (!Number.isFinite(rawValue) || rawValue <= 0) {
    throw new Error("Enter a positive refresh interval.");
  }

  if (seconds < MIN_INTERVAL_SECONDS) {
    throw new Error("Use a refresh interval of at least 30 seconds.");
  }

  return seconds;
}

function formatInterval(seconds) {
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }

  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }

  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

function formatRemaining(nextRun) {
  const remaining = Math.max(0, Math.ceil((Number(nextRun) - Date.now()) / 1000));

  if (remaining < 60) {
    return `${remaining}s`;
  }

  const minutes = Math.ceil(remaining / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.ceil(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }

  return `${Math.ceil(hours / 24)}d`;
}

function inferUnit(seconds) {
  if (seconds % 3600 === 0) {
    return ["hours", seconds / 3600];
  }

  if (seconds % 60 === 0) {
    return ["minutes", seconds / 60];
  }

  return ["seconds", seconds];
}

function getRuleStatus(rule) {
  if (rule.paused) {
    return {
      key: "paused",
      label: "Paused"
    };
  }

  if (!isDomainOpen(rule.domain)) {
    return {
      key: "missing",
      label: "Page not active"
    };
  }

  return {
    key: "active",
    label: "Active"
  };
}

function getRuleMeta(rule, status) {
  const intervalLabel = `Every ${formatInterval(rule.intervalSeconds)}`;

  if (status.key === "paused") {
    return `${intervalLabel} - paused`;
  }

  if (status.key === "missing") {
    return `${intervalLabel} - page not active`;
  }

  return `${intervalLabel} - next in ${formatRemaining(rule.nextRun)}`;
}

function setError(message = "") {
  elements.formError.textContent = message;
}

function setEditingState(rule = null) {
  editingRuleId = rule?.id || null;
  elements.formTitle.textContent = rule ? "Edit rule" : "New rule";
  elements.submitButton.querySelector("span").textContent = rule ? "Save rule" : "Add rule";
  elements.cancelButton.hidden = !rule;

  const iconPath = elements.submitButton.querySelector("path");
  iconPath.setAttribute("d", rule ? "M5 13l4 4L19 7" : "M12 5v14M5 12h14");
}

function resetForm() {
  elements.form.reset();
  elements.intervalInput.value = "5";
  elements.unitInput.value = "minutes";
  setError();
  setEditingState();
  elements.domainInput.focus();
}

function renderRules() {
  const sortedRules = [...rules].sort((a, b) => a.domain.localeCompare(b.domain));
  elements.rulesList.textContent = "";
  elements.rulesSection.classList.toggle("is-empty", sortedRules.length === 0);
  elements.ruleCount.textContent =
    sortedRules.length === 0
      ? "No rules"
      : `${sortedRules.length} ${sortedRules.length === 1 ? "rule" : "rules"}`;

  const nextRule = sortedRules
    .filter((rule) => !rule.paused && isDomainOpen(rule.domain))
    .reduce((nearest, rule) => {
      if (!nearest || Number(rule.nextRun) < Number(nearest.nextRun)) {
        return rule;
      }

      return nearest;
    }, null);

  elements.nextRefresh.textContent = nextRule ? `Next ${formatRemaining(nextRule.nextRun)}` : "";

  for (const rule of sortedRules) {
    const status = getRuleStatus(rule);
    const fragment = elements.ruleTemplate.content.cloneNode(true);
    const row = fragment.querySelector(".rule-row");
    const dot = fragment.querySelector(".status-dot");
    const pauseButton = fragment.querySelector('[data-action="toggle-pause"]');
    row.dataset.ruleId = rule.id;
    row.dataset.status = status.key;
    dot.classList.add(`is-${status.key}`);
    dot.title = status.label;
    dot.setAttribute("aria-label", status.label);
    pauseButton.classList.toggle("is-paused", Boolean(rule.paused));
    pauseButton.title = rule.paused ? "Resume rule" : "Pause rule";
    pauseButton.setAttribute("aria-label", rule.paused ? "Resume rule" : "Pause rule");
    pauseButton.querySelector("path").setAttribute(
      "d",
      rule.paused ? ICON_PATHS.play : ICON_PATHS.pause
    );
    fragment.querySelector(".rule-domain").textContent = rule.domain;
    fragment.querySelector(".rule-meta").textContent = getRuleMeta(rule, status);
    elements.rulesList.append(fragment);
  }
}

async function loadRules() {
  const [savedRules] = await Promise.all([storageGet(), refreshOpenTabs()]);
  rules = savedRules;
  renderRules();
}

async function saveRules(nextRules) {
  rules = nextRules;
  await storageSet(nextRules);
  renderRules();
}

async function handleSubmit(event) {
  event.preventDefault();
  setError();

  try {
    const domain = normalizeDomain(elements.domainInput.value);
    const intervalSeconds = readIntervalSeconds();
    const duplicate = rules.find((rule) => rule.domain === domain && rule.id !== editingRuleId);

    if (duplicate) {
      throw new Error("A rule for this domain already exists.");
    }

    const now = Date.now();
    const existingRule = rules.find((rule) => rule.id === editingRuleId);
    const nextRule = {
      id: existingRule?.id || createId(),
      domain,
      intervalSeconds,
      paused: Boolean(existingRule?.paused),
      createdAt: existingRule?.createdAt || now,
      updatedAt: now,
      nextRun: now + intervalSeconds * 1000
    };

    const nextRules = existingRule
      ? rules.map((rule) => (rule.id === existingRule.id ? nextRule : rule))
      : [...rules, nextRule];

    await saveRules(nextRules);
    resetForm();
  } catch (error) {
    setError(error.message || "Could not save this rule.");
  }
}

async function handleRuleAction(event) {
  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) {
    return;
  }

  const row = actionButton.closest("[data-rule-id]");
  const rule = rules.find((item) => item.id === row?.dataset.ruleId);

  if (!rule) {
    return;
  }

  if (actionButton.dataset.action === "edit") {
    const [unit, value] = inferUnit(rule.intervalSeconds);
    elements.domainInput.value = rule.domain;
    elements.intervalInput.value = String(value);
    elements.unitInput.value = unit;
    setError();
    setEditingState(rule);
    elements.domainInput.focus();
  }

  if (actionButton.dataset.action === "toggle-pause") {
    const now = Date.now();
    const shouldResume = Boolean(rule.paused);

    await saveRules(
      rules.map((item) =>
        item.id === rule.id
          ? {
              ...item,
              paused: !item.paused,
              nextRun: shouldResume ? now + item.intervalSeconds * 1000 : item.nextRun,
              updatedAt: now
            }
          : item
      )
    );
  }

  if (actionButton.dataset.action === "remove") {
    await saveRules(rules.filter((item) => item.id !== rule.id));

    if (editingRuleId === rule.id) {
      resetForm();
    }
  }
}

function startRenderTicker() {
  if (renderTimer) {
    clearInterval(renderTimer);
  }

  if (tabsTimer) {
    clearInterval(tabsTimer);
  }

  renderTimer = setInterval(renderRules, 1000);
  tabsTimer = setInterval(async () => {
    await refreshOpenTabs();
    renderRules();
  }, 3000);
}

elements.form.addEventListener("submit", handleSubmit);
elements.cancelButton.addEventListener("click", resetForm);
elements.rulesList.addEventListener("click", handleRuleAction);

if (hasChromeStorage()) {
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName === "local" && changes[RULES_KEY]) {
      rules = Array.isArray(changes[RULES_KEY].newValue) ? changes[RULES_KEY].newValue : [];
      await refreshOpenTabs();
      renderRules();
    }
  });
}

loadRules();
startRenderTicker();
