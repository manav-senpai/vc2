/**
 * Smart Voice-Controlled Wheelchair — Production Web Controller
 * Web Bluetooth (Nordic UART) + Web Speech API + Hold-to-Move D-Pad
 */

const BLE_CONFIG = {
  serviceUUID: "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
  rxCharUUID: "6e400002-b5a3-f393-e0a9-e50e24dcca9e",
  txCharUUID: "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
};

const btnConnect = document.getElementById("btnConnect");
const btnConnectText = document.getElementById("btnConnectText");
const statusDot = document.getElementById("statusDot");
const statusLabel = document.getElementById("statusLabel");
const btnToggleVoice = document.getElementById("btnToggleVoice");
const btnVoiceText = document.getElementById("btnVoiceText");
const listeningTag = document.getElementById("listeningTag");
const liveTranscript = document.getElementById("liveTranscript");
const lastCommandToken = document.getElementById("lastCommandToken");
const chkWakeWord = document.getElementById("chkWakeWord");
const chkContinuous = document.getElementById("chkContinuous");

const dispMode = document.getElementById("dispMode");
const dispDist = document.getElementById("dispDist");
const dispUsCell = document.getElementById("dispUsCell");
const dispLights = document.getElementById("dispLights");
const dispLgtCell = document.getElementById("dispLgtCell");
const dispSafe = document.getElementById("dispSafe");
const dispSafeCell = document.getElementById("dispSafeCell");

const btnHonk = document.getElementById("btnHonk");
const btnUTurn = document.getElementById("btnUTurn");
const btnToggleLights = document.getElementById("btnToggleLights");
const btnStop = document.getElementById("btnStop");
const btnSOS = document.getElementById("btnSOS");
const logContainer = document.getElementById("logContainer");
const btnClearLog = document.getElementById("btnClearLog");

let bleDevice = null;
let rxCharacteristic = null;
let txCharacteristic = null;
let isConnected = false;

let speechRecognition = null;
let isListening = false;
let shouldKeepListening = true;
let lastProcessedTime = 0;
let lastCommandText = "";
let lightsManualOn = false;
let sosActive = false;

// ==========================================================================
// 1. Logging
// ==========================================================================
function addLog(msg, type = "") {
  const line = document.createElement("div");
  line.className = `log-line ${type}`;
  const t = new Date().toLocaleTimeString("en-US", { hour12: false });
  line.textContent = `[${t}] ${msg}`;
  logContainer.appendChild(line);
  logContainer.scrollTop = logContainer.scrollHeight;
  while (logContainer.children.length > 40) {
    logContainer.removeChild(logContainer.firstChild);
  }
}

btnClearLog.addEventListener("click", () => {
  logContainer.innerHTML = "";
});

// ==========================================================================
// 2. Web Bluetooth (BLE UART)
// ==========================================================================
btnConnect.addEventListener("click", () => {
  if (isConnected) disconnectBLE();
  else connectBLE();
});

async function connectBLE() {
  if (!navigator.bluetooth) {
    alert("Use Chrome on Android or PC for Web Bluetooth!");
    return;
  }
  try {
    btnConnect.disabled = true;
    btnConnectText.textContent = "Scanning...";
    bleDevice = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: "Wheelchair" }, { namePrefix: "ESP32" }],
      optionalServices: [BLE_CONFIG.serviceUUID]
    });
    bleDevice.addEventListener("gattserverdisconnected", onDisconnected);

    const server = await bleDevice.gatt.connect();
    const service = await server.getPrimaryService(BLE_CONFIG.serviceUUID);
    rxCharacteristic = await service.getCharacteristic(BLE_CONFIG.rxCharUUID);
    txCharacteristic = await service.getCharacteristic(BLE_CONFIG.txCharUUID);

    await txCharacteristic.startNotifications();
    txCharacteristic.addEventListener("characteristicvaluechanged", handleTelemetry);

    isConnected = true;
    statusDot.classList.add("connected");
    statusLabel.textContent = "CONNECTED";
    btnConnectText.textContent = "Disconnect BLE";
    btnConnect.disabled = false;
    addLog(`Connected to ${bleDevice.name}`, "rx");

    if (!isListening && chkContinuous.checked) {
      startSpeechRecognition();
    }
  } catch (err) {
    addLog(`BLE Error: ${err.message || err}`, "danger");
    resetBLEUI();
  }
}

function disconnectBLE() {
  if (bleDevice && bleDevice.gatt.connected) bleDevice.gatt.disconnect();
  resetBLEUI();
}

function onDisconnected() {
  addLog("Bluetooth disconnected.", "danger");
  resetBLEUI();
}

function resetBLEUI() {
  isConnected = false;
  rxCharacteristic = null;
  txCharacteristic = null;
  statusDot.classList.remove("connected");
  statusLabel.textContent = "DISCONNECTED";
  btnConnectText.textContent = "⚡ Connect Bluetooth";
  btnConnect.disabled = false;
}

// Parse live ESP32 telemetry: STAT:mode=STOPPED,us=84,blk=0,w=0,sos=0,cliff=0
function handleTelemetry(event) {
  const raw = new TextDecoder().decode(event.target.value).trim();
  if (!raw.startsWith("STAT:")) {
    addLog(`RX <- ${raw}`, "rx");
    return;
  }
  const map = {};
  raw.slice(5).split(",").forEach(kv => {
    const [k, v] = kv.split("=");
    if (k && v !== undefined) map[k] = v;
  });

  if (map.mode) dispMode.textContent = map.mode;
  if (map.us !== undefined) {
    const usVal = parseFloat(map.us);
    const blocked = map.blk === "1";
    dispDist.textContent = (usVal < 0 ? "CLEAR" : `${usVal} cm`) + (blocked ? " [STOP]" : "");
    dispUsCell.className = "disp-cell" + (blocked ? " warn" : "");
  }
  if (map.w !== undefined) {
    const wOn = map.w === "1";
    dispLights.textContent = `W:${wOn ? "ON" : "OFF"} | R:ON`;
    dispLgtCell.className = "disp-cell" + (wOn ? " lit" : "");
  }
  if (map.sos !== undefined && map.cliff !== undefined) {
    sosActive = map.sos === "1";
    const cliff = map.cliff === "1";
    btnSOS.classList.toggle("active", sosActive);
    if (sosActive) {
      dispSafe.textContent = "SOS ACTIVE!";
      dispSafeCell.className = "disp-cell warn";
    } else if (cliff) {
      dispSafe.textContent = "CLIFF DETECTED!";
      dispSafeCell.className = "disp-cell warn";
    } else {
      dispSafe.textContent = "OK";
      dispSafeCell.className = "disp-cell";
    }
  }
}

const bleQueue = [];
let bleWriting = false;

async function sendCommand(token) {
  addLog(`TX -> ${token}`, "tx");
  if (!rxCharacteristic || !isConnected) return;

  // If STOP/ESTOP arrives, drop any queued move commands so STOP always wins
  if (token === "CMD:STP" || token === "CMD:ESTOP") {
    for (let i = bleQueue.length - 1; i >= 0; i--) {
      if (bleQueue[i].endsWith("_HOLD")) bleQueue.splice(i, 1);
    }
  }

  bleQueue.push(token);
  if (bleWriting) return;

  bleWriting = true;
  const encoder = new TextEncoder();
  while (bleQueue.length > 0 && rxCharacteristic && isConnected) {
    const next = bleQueue.shift();
    try {
      await rxCharacteristic.writeValue(encoder.encode(next + "\n"));
    } catch (err) {
      addLog(`TX Fail: ${err.message}`, "danger");
    }
  }
  bleWriting = false;
}

// ==========================================================================
// 3. Web Speech API (Voice Control with Optional "Chair" Wake Word)
// ==========================================================================
let lastHandledResultIdx = -1;

function initSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    liveTranscript.textContent = "Speech API unavailable (Use Chrome).";
    btnToggleVoice.disabled = true;
    return;
  }

  speechRecognition = new SR();
  speechRecognition.continuous = true;
  speechRecognition.interimResults = true;
  speechRecognition.lang = "en-IN";

  speechRecognition.onstart = () => {
    isListening = true;
    lastHandledResultIdx = -1;
    listeningTag.textContent = "LISTENING";
    listeningTag.classList.add("active");
    btnVoiceText.textContent = "🎙️ Stop Voice";
    btnToggleVoice.classList.add("listening");
  };

  speechRecognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const text = event.results[i][0].transcript.trim();
      if (!text) continue;

      liveTranscript.textContent = `"${text}"`;

      // Fire at most ONCE per speech result index (prevents interim + final double-trigger!)
      if (i > lastHandledResultIdx) {
        if (parseVoice(text.toLowerCase())) {
          lastHandledResultIdx = i;
        }
      }
    }
  };

  speechRecognition.onerror = (e) => {
    if (e.error !== "no-speech") addLog(`Mic: ${e.error}`, "danger");
  };

  speechRecognition.onend = () => {
    isListening = false;
    if (shouldKeepListening && chkContinuous.checked) {
      setTimeout(() => {
        try { speechRecognition.start(); } catch (_) { }
      }, 220);
    } else {
      listeningTag.textContent = "MIC IDLE";
      listeningTag.classList.remove("active");
      btnVoiceText.textContent = "🎙️ Start Voice";
      btnToggleVoice.classList.remove("listening");
    }
  };
}

function startSpeechRecognition() {
  if (!speechRecognition) return;
  shouldKeepListening = true;
  try { speechRecognition.start(); } catch (_) { }
}

function stopSpeechRecognition() {
  shouldKeepListening = false;
  if (speechRecognition && isListening) speechRecognition.stop();
}

btnToggleVoice.addEventListener("click", () => {
  if (isListening) stopSpeechRecognition();
  else startSpeechRecognition();
});

function parseVoice(raw) {
  let phrase = raw;
  if (chkWakeWord.checked) {
    if (!/\b(chair|wheelchair|robot)\b/.test(raw)) return false;
    phrase = raw.replace(/\b(chair|wheelchair|robot)\b/g, "").trim();
  }

  let token = null;
  if (/\b(stop|thamb|thumb|tamb|thambh|ruko|halt|pause|brake|break)\b/.test(phrase)) {
    token = "CMD:STP";
  } else if (/\b(emergency|sos|help|bachao)\b/.test(phrase)) {
    token = "CMD:SOS";
  } else if (/\b(turn around|u-turn|u turn|uturn|around|ghoom|palat|fir)\b/.test(phrase)) {
    token = "CMD:UTURN";
  } else if (/\b(forward|aage|age|aagay|front|straight|ahead|chalo)\b/.test(phrase)) {
    token = "CMD:FWD";
  } else if (/\b(back|backward|peeche|piche|peach|reverse)\b/.test(phrase)) {
    token = "CMD:REV";
  } else if (/\b(left|baaye|baye|bayen|dabya)\b/.test(phrase)) {
    token = "CMD:LFT";
  } else if (/\b(right|daaye|daye|dayen|ujavya)\b/.test(phrase)) {
    token = "CMD:RGT";
  } else if (/\b(lights?|headlights?)\s+(on|chalu)\b/.test(phrase)) {
    token = "CMD:LGT_ON";
  } else if (/\b(lights?|headlights?)\s+(off|of|band|bandh)\b/.test(phrase)) {
    token = "CMD:LGT_OFF";
  } else if (/\b(horn|honk|beep)\b/.test(phrase)) {
    sendCommand("CMD:HORN_ON");
    setTimeout(() => sendCommand("CMD:HORN_OFF"), 350);
    lastCommandToken.textContent = "HORN";
    return true;
  }

  if (token) {
    lastCommandToken.textContent = token.replace("CMD:", "");
    sendCommand(token);
    return true;
  }
  return false;
}

// ==========================================================================
// 4. Hold-to-Move D-Pad & Center Honk + Utility Buttons
// ==========================================================================
let activeHoldBtn = null;

function releaseActiveHold() {
  if (!activeHoldBtn) return;
  activeHoldBtn.classList.remove("pressed");
  activeHoldBtn = null;
  sendCommand("CMD:STP");
}

document.querySelectorAll("[data-hold]").forEach(btn => {
  const holdCmd = btn.getAttribute("data-hold");

  const startHold = (e) => {
    e.preventDefault();
    if (activeHoldBtn === btn) return;
    activeHoldBtn = btn;
    btn.classList.add("pressed");
    sendCommand(holdCmd);
  };

  btn.addEventListener("pointerdown", startHold);
  btn.addEventListener("pointerup", releaseActiveHold);
  btn.addEventListener("pointerleave", releaseActiveHold);
  btn.addEventListener("pointercancel", releaseActiveHold);
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
});

// Global safety net if finger lifts outside the button
window.addEventListener("pointerup", releaseActiveHold);
window.addEventListener("touchend", releaseActiveHold);
window.addEventListener("pointercancel", releaseActiveHold);

// Center Honk Button (Hold to Honk)
let honkActive = false;
btnHonk.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  if (honkActive) return;
  honkActive = true;
  btnHonk.classList.add("pressed");
  sendCommand("CMD:HORN_ON");
});
const stopHonk = (e) => {
  if (!honkActive) return;
  e.preventDefault();
  honkActive = false;
  btnHonk.classList.remove("pressed");
  sendCommand("CMD:HORN_OFF");
};
btnHonk.addEventListener("pointerup", stopHonk);
btnHonk.addEventListener("pointerleave", stopHonk);
btnHonk.addEventListener("pointercancel", stopHonk);

btnUTurn.addEventListener("click", () => sendCommand("CMD:UTURN"));
btnStop.addEventListener("click", () => sendCommand("CMD:STP"));
btnSOS.addEventListener("click", () => sendCommand("CMD:SOS"));
btnToggleLights.addEventListener("click", () => {
  lightsManualOn = !lightsManualOn;
  sendCommand(lightsManualOn ? "CMD:LGT_ON" : "CMD:LGT_OFF");
});

window.addEventListener("DOMContentLoaded", initSpeechRecognition);
