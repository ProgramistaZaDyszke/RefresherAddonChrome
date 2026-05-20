const RULES_KEY = "refreshRules";
const REFRESH_ALARM = "domainRefreshRules:refresh";
const BADGE_ALARM = "domainRefreshRules:badge";
const BADGE_TICK_MINUTES = 0.5;
const MIN_INTERVAL_SECONDS = 30;

async function getRules() {
  const result = await chrome.storage.local.get({ [RULES_KEY]: [] });
  return Array.isArray(result[RULES_KEY]) ? result[RULES_KEY] : [];
}

async function saveRules(rules) {
  await chrome.storage.local.set({ [RULES_KEY]: rules });
}

function nowMs() {
  return Date.now();
}

function normalizeStoredRule(rule, now = nowMs()) {
  const intervalSeconds = Math.max(
    MIN_INTERVAL_SECONDS,
    Number(rule.intervalSeconds) || MIN_INTERVAL_SECONDS
  );
  const storedNextRun = Number(rule.nextRun);

  return {
    id: rule.id || crypto.randomUUID(),
    domain: String(rule.domain || "").toLowerCase(),
    intervalSeconds,
    paused: Boolean(rule.paused),
    createdAt: rule.createdAt || now,
    updatedAt: rule.updatedAt || now,
    nextRun:
      Number.isFinite(storedNextRun) && storedNextRun > 0
        ? storedNextRun
        : now + intervalSeconds * 1000
  };
}

function isRuleRefreshable(rule) {
  return rule.domain && rule.nextRun && !rule.paused;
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

async function getRefreshableRulesWithTabs(rules) {
  const refreshableRules = rules.filter(isRuleRefreshable);

  if (!refreshableRules.length) {
    return [];
  }

  const tabs = await chrome.tabs.query({});
  return refreshableRules.filter((rule) =>
    tabs.some((tab) => tabMatchesDomain(tab, rule.domain))
  );
}

function formatBadgeTime(remainingMs) {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));

  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.ceil(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }

  return `${Math.ceil(hours / 24)}d`;
}

async function updateBadge(rules = null) {
  const savedRules = rules || (await getRules());
  const activeRules = await getRefreshableRulesWithTabs(savedRules);

  if (!activeRules.length) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }

  const nextRun = Math.min(...activeRules.map((rule) => Number(rule.nextRun)));
  const label = formatBadgeTime(nextRun - nowMs());

  await chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
  }
  await chrome.action.setBadgeText({ text: label });
}

async function scheduleRefreshAlarm(rules = null) {
  const savedRules = rules || (await getRules());
  const activeRules = await getRefreshableRulesWithTabs(savedRules);

  if (!activeRules.length) {
    await chrome.alarms.clear(REFRESH_ALARM);
    return;
  }

  const nextRun = Math.min(...activeRules.map((rule) => Number(rule.nextRun)));
  await chrome.alarms.create(REFRESH_ALARM, { when: Math.max(nowMs() + 1000, nextRun) });
}

async function scheduleBadgeAlarm(rules = null) {
  const savedRules = rules || (await getRules());
  const activeRules = await getRefreshableRulesWithTabs(savedRules);

  if (!activeRules.length) {
    await chrome.alarms.clear(BADGE_ALARM);
    return;
  }

  await chrome.alarms.create(BADGE_ALARM, { periodInMinutes: BADGE_TICK_MINUTES });
}

async function normalizeRulesState() {
  const rules = await getRules();
  const normalized = rules
    .map((rule) => normalizeStoredRule(rule))
    .filter((rule) => rule.domain);

  if (JSON.stringify(rules) !== JSON.stringify(normalized)) {
    await saveRules(normalized);
  }

  await scheduleRefreshAlarm(normalized);
  await scheduleBadgeAlarm(normalized);
  await updateBadge(normalized);
}

async function refreshDueRules() {
  const now = nowMs();
  const rules = (await getRules()).map((rule) => normalizeStoredRule(rule, now));
  const dueRules = rules.filter(
    (rule) => isRuleRefreshable(rule) && Number(rule.nextRun) <= now
  );

  if (!dueRules.length) {
    await scheduleRefreshAlarm(rules);
    await updateBadge(rules);
    return;
  }

  const tabs = await chrome.tabs.query({});
  const tabsToReload = new Set();
  const matchedRuleIds = new Set();

  for (const rule of dueRules) {
    for (const tab of tabs) {
      if (tab.id !== undefined && tabMatchesDomain(tab, rule.domain)) {
        tabsToReload.add(tab.id);
        matchedRuleIds.add(rule.id);
      }
    }
  }

  await Promise.allSettled(
    [...tabsToReload].map((tabId) => chrome.tabs.reload(tabId))
  );

  for (const rule of rules) {
    if (matchedRuleIds.has(rule.id)) {
      const intervalMs = rule.intervalSeconds * 1000;
      do {
        rule.nextRun += intervalMs;
      } while (rule.nextRun <= now);
      rule.updatedAt = now;
    }
  }

  await saveRules(rules);
  await scheduleRefreshAlarm(rules);
  await scheduleBadgeAlarm(rules);
  await updateBadge(rules);
}

function resyncForTabChange() {
  normalizeRulesState();
}

chrome.runtime.onInstalled.addListener(() => {
  normalizeRulesState();
});

chrome.runtime.onStartup.addListener(() => {
  normalizeRulesState();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[RULES_KEY]) {
    normalizeRulesState();
  }
});

chrome.tabs.onCreated.addListener(resyncForTabChange);
chrome.tabs.onRemoved.addListener(resyncForTabChange);
chrome.tabs.onReplaced.addListener(resyncForTabChange);
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    resyncForTabChange();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REFRESH_ALARM) {
    refreshDueRules();
  }

  if (alarm.name === BADGE_ALARM) {
    updateBadge();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "rulesChanged") {
    return false;
  }

  normalizeRulesState()
    .then(() => sendResponse({ ok: true }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
