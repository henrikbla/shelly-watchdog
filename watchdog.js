// Shelly Power Strip 4 Gen4 — Raspberry Pi watchdog with Pushover alerts
// Polls each Pi over HTTP; after N consecutive failures it power-cycles that socket.
// Any HTTP response (even 401/404) counts as alive — only timeouts/connection errors count as failures.

let CONFIG = {
  interval_s: 60,        // check every minute
  fail_threshold: 15,    // 15 consecutive failures (~15 min) before acting — covers HA upgrades and short network outages
  off_s: 15,             // socket off time during a power cycle
  boot_grace_s: 600,     // wait 10 min after a cycle (or strip boot) before checking again
  max_cycles: 3,         // cycles in a row without recovery before backing off
  backoff_s: 3600,       // then pause that target for 1 h
  http_timeout_s: 10,
  debug: false,           // log every check (set false once it works)
  min_outage_notify_s: 300, // only send Pushover for Wi-Fi / network outages at least this long (shorter ones stay in the log)

  // Network sanity check: HA failures only count if this answers.
  // If the gateway/router is down (update, reboot), the strip can't reach HA across VLANs either,
  // so a failed HA check would be a false alarm. Any HTTP response counts.
  sanity_url: "http://connectivitycheck.gstatic.com/generate_204",


  // Pushover — fill in to enable (https://pushover.net/apps/build)
  pushover_token: "", // set on the device; not committed
  pushover_user: "",  // set on the device; not committed
  pushover_title: "Shelly watchdog",

  targets: [
    { name: "HA Pi", socket: 0, url: "http://192.168.1.3:8123/manifest.json" }
    // Other sockets (e.g. Yale Connect X) are watched by an HA automation instead
  ]
};

// Pushover priorities: -1 quiet, 0 normal, 1 high (bypasses quiet hours)
let PRIO = { INFO: -1, WARN: 0, ALERT: 1 };

let state = [];
for (let i = 0; i < CONFIG.targets.length; i++) {
  state.push({ fails: 0, cycles: 0, hold_until: CONFIG.boot_grace_s, down_since: 0, socket_was_on: true });
}
let wifi_was_ok = true;
let wifi_down_since = 0;
let net_was_ok = true;
let net_down_since = 0;

function uptime() {
  return Shelly.getComponentStatus("sys").uptime;
}

function mins(s) {
  return Math.round(s / 60);
}

function wifiOk() {
  let w = Shelly.getComponentStatus("wifi");
  return w && w.status === "got ip";
}

function socketOn(id) {
  let s = Shelly.getComponentStatus("switch:" + id);
  return s && s.output === true;
}

function notify(text, prio) {
  print("[" + prio + "] " + text);
  if (CONFIG.pushover_token === "" || !wifiOk()) return;
  Shelly.call("HTTP.POST", {
    url: "https://api.pushover.net/1/messages.json",
    content_type: "application/json",
    body: JSON.stringify({
      token: CONFIG.pushover_token,
      user: CONFIG.pushover_user,
      title: CONFIG.pushover_title,
      message: text,
      priority: prio
    }),
    timeout: 10
  }, function (res, err, msg) {
    if (err !== 0 || !res || res.code !== 200) print("Pushover failed: " + (msg || (res && res.code)));
  });
}

function powerCycle(i) {
  let t = CONFIG.targets[i];
  let st = state[i];
  st.fails = 0;

  if (st.cycles >= CONFIG.max_cycles) {
    st.cycles = 0;
    st.hold_until = uptime() + CONFIG.backoff_s;
    notify(t.name + ": still down after " + CONFIG.max_cycles + " power cycles. Pausing watchdog for " + mins(CONFIG.backoff_s) + " min — needs manual check.", PRIO.ALERT);
    return;
  }

  st.cycles++;
  st.hold_until = uptime() + CONFIG.off_s + CONFIG.boot_grace_s;
  notify(t.name + ": unreachable for " + mins(uptime() - st.down_since) + " min. Power-cycling socket " + t.socket + " (attempt " + st.cycles + "/" + CONFIG.max_cycles + ").", PRIO.ALERT);
  Shelly.call("Switch.Set", { id: t.socket, on: false, toggle_after: CONFIG.off_s });
}

function check(i) {
  if (i >= CONFIG.targets.length) return;
  let t = CONFIG.targets[i];
  let st = state[i];

  // Report manual socket changes
  let on = socketOn(t.socket);
  if (on !== st.socket_was_on && uptime() >= st.hold_until) {
    notify(t.name + ": socket " + t.socket + " switched " + (on ? "ON" : "OFF") + " (not by watchdog)." + (on ? "" : " Watchdog paused for this socket."), PRIO.WARN);
  }
  st.socket_was_on = on;

  // Skip while in grace/backoff, or if the socket was switched off manually
  if (uptime() < st.hold_until || !on) {
    dbg(t.name + " skipped: " + (!on ? "socket " + t.socket + " is OFF" : "grace/backoff " + (st.hold_until - uptime()) + "s left"));
    check(i + 1);
    return;
  }

  Shelly.call("HTTP.GET", { url: t.url, timeout: CONFIG.http_timeout_s }, function (res, err, msg) {
    dbg(t.name + " check -> err=" + err + " code=" + (res ? res.code : "none") + " " + (msg || "") + " fails=" + st.fails);
    if (err === 0 && res) {
      if (st.cycles > 0) {
        notify(t.name + ": back online after power cycle (" + mins(uptime() - st.down_since) + " min total).", PRIO.WARN);
      } else if (st.fails > 0) {
        notify(t.name + ": recovered on its own after " + st.fails + " failed check(s).", PRIO.INFO);
      }
      st.fails = 0;
      st.cycles = 0;
    } else {
      st.fails++;
      if (st.fails === 1 && st.cycles === 0) {
        st.down_since = uptime();
        notify(t.name + ": not responding (" + msg + "). Will power-cycle after " + CONFIG.fail_threshold + " min.", PRIO.INFO);
      }
      print(t.name + " check failed (" + st.fails + "/" + CONFIG.fail_threshold + "): " + msg);
      if (st.fails >= CONFIG.fail_threshold) powerCycle(i);
    }
    check(i + 1);
  });
}

function dbg(text) {
  if (CONFIG.debug) print("DBG " + text);
}

function tick() {
  let ok = wifiOk();
  dbg("tick: uptime=" + uptime() + "s wifi=" + ok);

  // Strip lost Wi-Fi: a failed check says nothing about the Pis — don't act.
  // Pushover can't be reached now, so report when Wi-Fi returns.
  if (!ok) {
    if (wifi_was_ok) {
      wifi_down_since = uptime();
      print("Strip Wi-Fi down, skipping checks");
    }
    wifi_was_ok = false;
    for (let i = 0; i < state.length; i++) state[i].fails = 0;
    return;
  }
  if (!wifi_was_ok) {
    let down = uptime() - wifi_down_since;
    if (down >= CONFIG.min_outage_notify_s) {
      notify("Strip Wi-Fi was down for " + mins(down) + " min (checks paused meanwhile).", PRIO.INFO);
    } else {
      print("Strip Wi-Fi blip: " + down + " s (not notified)");
    }
  }
  wifi_was_ok = true;

  // Router/gateway/WAN sanity check before judging HA
  Shelly.call("HTTP.GET", { url: CONFIG.sanity_url, timeout: CONFIG.http_timeout_s }, function (res, err, msg) {
    dbg("sanity " + CONFIG.sanity_url + " -> err=" + err + " code=" + (res ? res.code : "none") + " " + (msg || ""));
    if (err === 0 && res) {
      if (!net_was_ok) {
        let down = uptime() - net_down_since;
        if (down >= CONFIG.min_outage_notify_s) {
          notify("Network was unreachable for " + mins(down) + " min (router/WAN). HA checks paused meanwhile.", PRIO.INFO);
        } else {
          print("Network blip: " + down + " s (not notified)");
        }
      }
      net_was_ok = true;
      check(0);
    } else {
      if (net_was_ok) {
        net_down_since = uptime();
        print("Network sanity check failed (err=" + err + " " + (msg || "") + "), skipping HA checks");
      }
      net_was_ok = false;
      for (let i = 0; i < state.length; i++) state[i].fails = 0;
    }
  });
}

Timer.set(CONFIG.interval_s * 1000, true, tick);
// Delay the start message so Wi-Fi is up after a strip reboot
Timer.set(30000, false, function () {
  let wait = state[0].hold_until - uptime();
  notify("Watchdog started (strip uptime " + mins(uptime()) + " min). First check in " + (wait > 0 ? mins(wait) : 0) + " min.", PRIO.INFO);
});