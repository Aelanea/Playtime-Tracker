const MODULE_ID = "playtime-tracker";

const SETTINGS_KEY = "playtimes";

const COMMANDS = ["played", "playtime"];

// How often active sessions are committed to permanent storage.
const CHECKPOINT_INTERVAL = 60 * 1000; // 1 minute

// How often an open tracker window refreshes its running clocks.
const DISPLAY_INTERVAL = 30 * 1000; // 30 seconds

// A running session is checkpointed every minute, so a start time older than
// this belongs to a session whose end we never saw.
const STALE_SESSION_MS = 5 * 60 * 1000; // 5 minutes

let checkpointTimer = null;
let displayTimer = null;
let refreshTimeout = null;
let trackerDialog = null;

// Every write to the settings goes through this chain, one at a time.
let writeChain = Promise.resolve();

/* ==========================================================================
   UTILITY
   ========================================================================== */

function isPrimaryGM() {
  return Boolean(
    game.user?.isGM &&
    game.users.activeGM?.id === game.user.id
  );
}

function localize(key, fallback = key) {
  const translated = game.i18n.localize(key);
  return translated === key ? fallback : translated;
}

function getPlaytimes() {
  return foundry.utils.duplicate(
    game.settings.get(
      MODULE_ID,
      SETTINGS_KEY
    ) ?? {}
  );
}

function createEntry() {
  return {
    total: 0,
    startTime: null
  };
}

function getEntry(playtimes, userId) {
  if (!playtimes[userId]) {
    playtimes[userId] = createEntry();
  }

  const entry = playtimes[userId];

  // Protect against malformed/old data.
  if (!Number.isFinite(Number(entry.total))) {
    entry.total = 0;
  }

  if (
    entry.startTime !== null &&
    !Number.isFinite(Number(entry.startTime))
  ) {
    entry.startTime = null;
  }

  return entry;
}

/**
 * Returns the total playtime currently visible for a user.
 *
 * `total` = permanently saved playtime.
 *
 * `startTime` = only the current Foundry connection session.
 */
function getCurrentPlaytime(
  user,
  entry,
  now = Date.now()
) {
  const total =
    Math.max(
      0,
      Number(entry?.total) || 0
    );

  if (
    !user.active ||
    !entry?.startTime
  ) {
    return total;
  }

  return (
    total +
    Math.max(
      0,
      now - entry.startTime
    )
  );
}

/**
 * Safely modify the saved playtime data.
 *
 * Writes are queued and run one at a time. Each one re-reads the latest data
 * right before `mutator` changes it, so concurrent events (a disconnect during
 * a checkpoint, for example) can never overwrite each other or be dropped.
 *
 * `mutator(playtimes)` edits the data in place and returns `false` when
 * nothing changed, which skips the save entirely.
 */
function updatePlaytimes(mutator) {
  const run = async () => {
    if (!isPrimaryGM()) {
      return false;
    }

    const playtimes = getPlaytimes();

    if (mutator(playtimes) === false) {
      return false;
    }

    try {
      await game.settings.set(
        MODULE_ID,
        SETTINGS_KEY,
        playtimes
      );

      return true;
    } catch (error) {
      console.error(
        `${MODULE_ID} | Failed to save playtime data.`,
        error
      );

      ui.notifications?.error(
        localize(
          "PLAYTIME-TRACKER.error.save",
          "Unable to save playtime data."
        )
      );

      return false;
    }
  };

  const result = writeChain.then(run, run);

  writeChain = result.catch(() => false);

  return result;
}

/* ==========================================================================
   INIT
   ========================================================================== */

Hooks.once("init", () => {
  game.settings.register(
    MODULE_ID,
    SETTINGS_KEY,
    {
      name: "Playtime Data",
      hint: "Persistent playtime tracking data.",
      scope: "world",
      config: false,
      type: Object,
      default: {},

      // Keeps an open tracker window up to date on every client.
      onChange: () => scheduleRefresh()
    }
  );

  registerChatCommands();

  console.log(
    `${MODULE_ID} | Initialized.`
  );
});

/* ==========================================================================
   READY
   ========================================================================== */

Hooks.once("ready", async () => {
  if (!game.user.isGM) {
    return;
  }

  if (isPrimaryGM()) {
    /*
     * IMPORTANT:
     *
     * We intentionally do NOT trust any old startTime.
     *
     * A startTime can belong to a session from a previous Foundry
     * instance. We don't know when that old session actually ended.
     *
     * The permanent `total` is kept intact.
     *
     * Any currently connected user starts a NEW session from now.
     */
    await initializeCurrentSessions();
  }

  /*
   * Every GM runs the timer, not only the one that is primary right now.
   * If the primary GM leaves, another GM becomes primary and must keep
   * checkpointing. The checkpoint itself only acts for the primary GM.
   */
  checkpointTimer = window.setInterval(
    checkpointActiveUsers,
    CHECKPOINT_INTERVAL
  );

  console.log(
    `${MODULE_ID} | Playtime tracker active.`
  );
});

/* ==========================================================================
   CHAT COMMANDS
   ========================================================================== */

function registerChatCommands() {
  const ChatLog =
    foundry.applications.sidebar.tabs.ChatLog;

  if (!ChatLog?.CHAT_COMMANDS) {
    console.error(
      `${MODULE_ID} | ChatLog.CHAT_COMMANDS is unavailable.`
    );

    return;
  }

  for (const command of COMMANDS) {
    ChatLog.CHAT_COMMANDS[command] = {
      rgx: new RegExp(
        `^\\/${command}(?:\\s*)$`,
        "i"
      ),

      fn: () => {
        openTracker();
        return false;
      }
    };
  }

  console.log(
    `${MODULE_ID} | Registered /played and /playtime.`
  );
}

/* ==========================================================================
   INITIAL SESSION SETUP
   ========================================================================== */

/**
 * Called once when the world becomes ready.
 *
 * Existing users are already connected, but we don't know when they
 * connected. Therefore:
 *
 * - preserve their permanent `total`
 * - discard any stale `startTime`
 * - start a new session NOW if they are currently active
 *
 * This prevents the old "3 days of phantom playtime" bug.
 */
async function initializeCurrentSessions() {
  await updatePlaytimes(playtimes => {
    const now = Date.now();

    for (const user of game.users.contents) {
      const entry = getEntry(playtimes, user.id);

      entry.startTime = user.active ? now : null;
    }
  });
}

/* ==========================================================================
   REAL CONNECTION EVENTS
   ========================================================================== */

Hooks.on(
  "userConnected",
  (user, connected) => {
    // Every client refreshes an open window so the online status is right.
    scheduleRefresh();

    // Only the primary GM writes the shared world setting.
    if (!isPrimaryGM()) {
      return;
    }

    updatePlaytimes(playtimes => {
      const entry = getEntry(playtimes, user.id);
      const now = Date.now();

      if (connected) {
        /*
         * Foundry can emit connection updates more than once. A fresh
         * running session is left alone. A stale one (its disconnect was
         * never seen) must NOT be continued, or the whole offline gap would
         * be counted as playtime.
         */
        if (
          entry.startTime &&
          now - entry.startTime < STALE_SESSION_MS
        ) {
          return false;
        }

        entry.startTime = now;
        return true;
      }

      if (!entry.startTime) {
        return false;
      }

      const sessionTime =
        Math.max(0, now - entry.startTime);

      // Permanently add this session to the user's total.
      entry.total =
        Math.max(0, Number(entry.total) || 0) + sessionTime;

      entry.startTime = null;

      console.log(
        `${MODULE_ID} | ${user.name} session ended: ${formatDuration(sessionTime)}.`
      );

      return true;
    });
  }
);

/* ==========================================================================
   CHECKPOINT ACTIVE USERS
   ========================================================================== */

/**
 * Periodically converts the currently-running session into permanent
 * accumulated time, so `total` survives crashes and restarts.
 *
 * Example:
 *
 * 20:00  startTime
 * 20:01  checkpoint -> +1 minute
 * 20:02  checkpoint -> +1 minute
 */
async function checkpointActiveUsers() {
  if (!isPrimaryGM()) {
    return;
  }

  await updatePlaytimes(playtimes => {
    const now = Date.now();

    let changed = false;

    for (const user of game.users.contents) {
      const entry = playtimes[user.id];

      // No running session.
      if (!entry?.startTime) {
        continue;
      }

      if (!user.active) {
        /*
         * A recent session is left alone: the disconnect event is about to
         * credit it. Only a session that is old enough that its end was
         * clearly missed is discarded, rather than counting time we can't
         * vouch for.
         */
        if (now - entry.startTime >= STALE_SESSION_MS) {
          entry.startTime = null;
          changed = true;
        }

        continue;
      }

      const elapsed =
        Math.max(0, now - entry.startTime);

      if (elapsed <= 0) {
        continue;
      }

      entry.total =
        Math.max(0, Number(entry.total) || 0) + elapsed;

      entry.startTime = now;

      changed = true;
    }

    return changed;
  });
}

/* ==========================================================================
   RESET
   ========================================================================== */

async function resetPlaytimes() {
  if (!game.user.isGM) {
    ui.notifications.warn(
      localize(
        "PLAYTIME-TRACKER.resetGMOnly",
        "Only a GM can reset playtime."
      )
    );

    return false;
  }

  if (!isPrimaryGM()) {
    ui.notifications.warn(
      localize(
        "PLAYTIME-TRACKER.resetPrimaryGMOnly",
        "Only the active GM can reset playtime."
      )
    );

    return false;
  }

  const DialogV2 =
    foundry.applications.api.DialogV2;

  if (!DialogV2) {
    ui.notifications.error(
      localize(
        "PLAYTIME-TRACKER.error.dialog",
        "Unable to open the Playtime Tracker."
      )
    );

    return false;
  }

  const confirmed =
    await DialogV2.confirm({
      classes: [
        "playtime-tracker-window",
        "playtime-tracker-window--confirm"
      ],

      window: {
        title: localize(
          "PLAYTIME-TRACKER.resetTitle",
          "Reset Playtime"
        ),

        icon:
          "fa-solid fa-rotate-left"
      },

      content: `
        <div class="playtime-reset-confirmation">

          <div class="playtime-reset-confirmation__icon">
            <i class="fa-solid fa-triangle-exclamation"></i>
          </div>

          <h3>
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.resetQuestion",
                "Reset all recorded playtime?"
              )
            )}
          </h3>

          <p>
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.resetWarning",
                "This will permanently reset every user's accumulated playtime to zero."
              )
            )}
          </p>

        </div>
      `,

      yes: {
        action: "yes",
        label: localize("PLAYTIME-TRACKER.confirmReset", "Confirm Reset"),
        icon: "fa-solid fa-rotate-left",
        type: "button"
      },

      no: {
        action: "no",
        label: localize("PLAYTIME-TRACKER.cancel", "Cancel"),
        icon: "fa-solid fa-xmark",
        default: true,
        type: "button"
      }
    });

  if (confirmed !== true) {
    return false;
  }

  /*
   * One single write: every total goes to zero and users who are connected
   * right now begin counting from this exact moment. Doing it in one step
   * means a checkpoint can never slip in between and count time from before
   * the reset.
   */
  const saved =
    await updatePlaytimes(playtimes => {
      const now = Date.now();

      for (const key of Object.keys(playtimes)) {
        delete playtimes[key];
      }

      for (const user of game.users.contents) {
        playtimes[user.id] = {
          total: 0,
          startTime: user.active ? now : null
        };
      }
    });

  if (!saved) {
    return false;
  }

  ui.notifications.info(
    localize(
      "PLAYTIME-TRACKER.resetComplete",
      "All playtime has been reset."
    )
  );

  await refreshTracker();

  return true;
}

/* ==========================================================================
   OPEN TRACKER
   ========================================================================== */

async function openTracker() {
  if (
    trackerDialog &&
    trackerDialog.rendered
  ) {
    trackerDialog.bringToFront();

    await refreshTracker();

    return;
  }

  const DialogV2 =
    foundry.applications.api.DialogV2;

  if (!DialogV2) {
    ui.notifications.error(
      localize(
        "PLAYTIME-TRACKER.error.dialog",
        "Unable to open the Playtime Tracker."
      )
    );

    return;
  }

  const buttons = [];

  if (isPrimaryGM()) {
    buttons.push({
      action: "reset",
      label: localize("PLAYTIME-TRACKER.reset", "Reset"),
      icon: "fa-solid fa-rotate-left",
      callback: async () => {
        await resetPlaytimes();
      }
    });
  }

  buttons.push({
    action: "refresh",
    label: localize("PLAYTIME-TRACKER.refresh", "Refresh"),
    icon: "fa-solid fa-arrows-rotate",
    callback: async () => {
      await refreshTracker();
    }
  });

  buttons.push({
    action: "close",
    label: localize("PLAYTIME-TRACKER.close", "Close"),
    icon: "fa-solid fa-xmark",
    callback: (event, button, dialog) => dialog.close()
  });

  trackerDialog =
    new DialogV2({
      window: {
        title: localize(
          "PLAYTIME-TRACKER.title",
          "Aplopean Playtime Tracker"
        ),

        icon:
          "fa-solid fa-hourglass-half"
      },

      classes: [
        "playtime-tracker-window"
      ],

      position: {
        width: 590
      },

      content:
        buildTrackerContent(),

      buttons,

      // Refresh and Reset keep the window open; Close closes it explicitly.
      form: {
        closeOnSubmit: false
      }
    });

  await trackerDialog.render({
    force: true
  });

  startDisplayTimer();
}

/* ==========================================================================
   LIVE REFRESH
   ========================================================================== */

/**
 * Re-draws an open window every so often so the running clocks keep moving.
 * The timer stops by itself as soon as the window is closed.
 */
function startDisplayTimer() {
  window.clearInterval(displayTimer);

  displayTimer = window.setInterval(() => {
    if (!trackerDialog?.rendered) {
      window.clearInterval(displayTimer);
      displayTimer = null;
      return;
    }

    refreshTracker();
  }, DISPLAY_INTERVAL);
}

/**
 * Coalesces bursts of events (several users connecting at once, a save
 * arriving on every client) into a single redraw.
 */
function scheduleRefresh() {
  if (!trackerDialog?.rendered) {
    return;
  }

  window.clearTimeout(refreshTimeout);

  refreshTimeout = window.setTimeout(
    refreshTracker,
    250
  );
}

/* ==========================================================================
   TRACKER CONTENT
   ========================================================================== */

function buildStat(icon, label, value, modifier = "") {
  return `
    <div class="playtime-stat">
      <div class="playtime-stat__icon ${modifier}">
        <i class="fa-solid ${icon}"></i>
      </div>
      <div>
        <span class="playtime-stat__label">${escapeHTML(label)}</span>
        <strong>${value}</strong>
      </div>
    </div>
  `;
}

function buildTrackerContent() {
  const playtimes = getPlaytimes();
  const now = Date.now();

  const users =
    game.users.contents
      .map(user => {
        const entry =
          playtimes[user.id] ??
          createEntry();

        return {
          user,
          milliseconds:
            getCurrentPlaytime(
              user,
              entry,
              now
            )
        };
      })
      .sort(
        (a, b) =>
          b.milliseconds -
          a.milliseconds
      );

  const totalTime =
    users.reduce(
      (sum, entry) =>
        sum + entry.milliseconds,
      0
    );

  const activeUsers =
    users.filter(
      entry =>
        entry.user.active &&
        playtimes[entry.user.id]?.startTime
    ).length;

  const leader = users[0];
  const topTime = leader?.milliseconds ?? 0;

  const rows =
    users
      .map(
        ({ user, milliseconds }, index) =>
          buildUserRow(
            user,
            milliseconds,
            index,
            topTime
          )
      )
      .join("");

  const leaderBlock = leader
    ? `
      <div class="playtime-tracker__leader">
        <div class="playtime-tracker__leader-mark">
          <i class="fa-solid fa-crown"></i>
        </div>

        <div class="playtime-tracker__leader-avatar">
          <img
            src="${escapeHTML(
              leader.user.avatar ||
              "icons/svg/mystery-man.svg"
            )}"
            alt=""
          />
        </div>

        <div class="playtime-tracker__leader-info">
          <span>
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.currentLeader",
                "Current Leader"
              )
            )}
          </span>
          <strong>${escapeHTML(leader.user.name)}</strong>
        </div>

        <div class="playtime-tracker__leader-time">
          ${formatDuration(leader.milliseconds)}
        </div>
      </div>
    `
    : "";

  return `
    <section class="playtime-tracker">

      <header class="playtime-tracker__hero">
        <span class="playtime-tracker__corner is-tl"></span>
        <span class="playtime-tracker__corner is-tr"></span>
        <div class="playtime-tracker__hero-orbit orbit-one"></div>
        <div class="playtime-tracker__hero-orbit orbit-two"></div>

        <div class="playtime-tracker__hero-symbol">
          <i class="fa-solid fa-hourglass-half"></i>
        </div>

        <div class="playtime-tracker__hero-text">
          <span class="playtime-tracker__eyebrow">
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.eyebrow",
                "Campaign Chronicle"
              )
            )}
          </span>

          <h2>
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.heading",
                "Chronicle of Time"
              )
            )}
          </h2>

          <p>
            ${escapeHTML(
              localize(
                "PLAYTIME-TRACKER.subtitle",
                "A record of time spent within this world."
              )
            )}
          </p>
        </div>
      </header>

      <div class="playtime-tracker__stats">
        ${buildStat(
          "fa-users",
          localize("PLAYTIME-TRACKER.players", "Players"),
          users.length
        )}
        ${buildStat(
          "fa-signal",
          localize("PLAYTIME-TRACKER.active", "Active Now"),
          activeUsers,
          "online"
        )}
        ${buildStat(
          "fa-clock",
          localize("PLAYTIME-TRACKER.total", "Total Time"),
          formatCompactDuration(totalTime)
        )}
      </div>

      ${leaderBlock}

      <div class="playtime-tracker__list-header">
        <span>
          <i class="fa-solid fa-diamond"></i>
          ${escapeHTML(
            localize(
              "PLAYTIME-TRACKER.leaderboard",
              "Time Rankings"
            )
          )}
          <i class="fa-solid fa-diamond"></i>
        </span>
      </div>

      <div class="playtime-tracker__players">
        ${
          rows ||
          `
            <div class="playtime-tracker__empty">
              ${escapeHTML(
                localize(
                  "PLAYTIME-TRACKER.empty",
                  "No users found."
                )
              )}
            </div>
          `
        }
      </div>

    </section>
  `;
}

/* ==========================================================================
   PLAYER ROW
   ========================================================================== */

function buildUserRow(
  user,
  milliseconds,
  index,
  topTime = 0
) {
  const avatar =
    escapeHTML(
      user.avatar ||
      "icons/svg/mystery-man.svg"
    );

  const name = escapeHTML(user.name);

  const medalClass =
    ["gold", "silver", "bronze"][index] ?? "";

  const rank =
    index < 3
      ? `<span class="playtime-rank__medal ${medalClass}">${index + 1}</span>`
      : `<span class="playtime-rank__number">${index + 1}</span>`;

  const gmBadge =
    user.isGM
      ? `
        <span class="playtime-player__gm">
          <i class="fa-solid fa-shield-halved"></i>
          GM
        </span>
      `
      : "";

  const status =
    user.active
      ? "is-online"
      : "is-offline";

  const statusLabel =
    user.active
      ? localize("PLAYTIME-TRACKER.online", "Online")
      : localize("PLAYTIME-TRACKER.offline", "Offline");

  const percent =
    topTime > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round((milliseconds / topTime) * 100)
          )
        )
      : 0;

  return `
    <div class="playtime-player ${index < 3 ? "is-top" : ""} ${user.isGM ? "is-gm" : ""}">

      <div class="playtime-player__rank">
        ${rank}
      </div>

      <div class="playtime-player__avatar">
        <img src="${avatar}" alt="${name}" />
        <span
          class="playtime-player__status ${status}"
          title="${escapeHTML(statusLabel)}"
        ></span>
      </div>

      <div class="playtime-player__identity">
        <div class="playtime-player__name">${name}</div>

        <div class="playtime-player__badges">
          ${gmBadge}
          <span class="playtime-player__online-label ${status}">
            ${escapeHTML(statusLabel)}
          </span>
        </div>

        <div class="playtime-player__bar">
          <span style="width: ${percent}%"></span>
        </div>
      </div>

      <div class="playtime-player__time">
        ${formatDuration(milliseconds)}
      </div>

    </div>
  `;
}

/* ==========================================================================
   REFRESH
   ========================================================================== */

async function refreshTracker() {
  if (
    !trackerDialog ||
    !trackerDialog.rendered
  ) {
    return;
  }

  const content =
    trackerDialog.element?.querySelector(
      ".dialog-content"
    );

  // Fallback: let the dialog draw itself again with fresh content.
  if (!content) {
    trackerDialog.options.content =
      buildTrackerContent();

    await trackerDialog.render({
      force: true
    });

    return;
  }

  // Keep the list scrolled where the user left it.
  const scrollTop =
    content.querySelector(
      ".playtime-tracker__players"
    )?.scrollTop ?? 0;

  content.innerHTML =
    buildTrackerContent();

  const list =
    content.querySelector(
      ".playtime-tracker__players"
    );

  if (list) {
    list.scrollTop = scrollTop;
  }
}

/* ==========================================================================
   FORMATTING
   ========================================================================== */

function formatDuration(
  milliseconds
) {
  let totalMinutes =
    Math.floor(
      Math.max(
        0,
        milliseconds
      ) / 60000
    );

  const days =
    Math.floor(
      totalMinutes / 1440
    );

  totalMinutes %= 1440;

  const hours =
    Math.floor(
      totalMinutes / 60
    );

  const minutes =
    totalMinutes % 60;

  const parts = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }

  if (
    hours > 0 ||
    days > 0
  ) {
    parts.push(`${hours}h`);
  }

  parts.push(`${minutes}m`);

  return parts.join(" ");
}

function formatCompactDuration(
  milliseconds
) {
  const totalHours =
    Math.floor(
      Math.max(
        0,
        milliseconds
      ) / 3600000
    );

  if (totalHours < 1000) {
    return `${totalHours}h`;
  }

  return `${
    Math.floor(
      totalHours / 100
    ) / 10
  }k h`;
}

/* ==========================================================================
   HTML ESCAPING
   ========================================================================== */

function escapeHTML(value) {
  return String(
    value ?? ""
  )
    .replaceAll(
      "&",
      "&amp;"
    )
    .replaceAll(
      "<",
      "&lt;"
    )
    .replaceAll(
      ">",
      "&gt;"
    )
    .replaceAll(
      '"',
      "&quot;"
    )
    .replaceAll(
      "'",
      "&#039;"
    );
}