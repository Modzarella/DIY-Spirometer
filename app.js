// =========================================================================
// STATE & STORAGE
// =========================================================================
const STORAGE_KEY = "venturi_spirometer_db_v1";
const PALETTE = ["#2563eb", "#16a34a", "#ea580c", "#9333ea", "#0891b2", "#db2777", "#ca8a04"];

let db = loadDB();
let activeSubjectId = db.subjects[0]?.id || null;
let selectedTestId = null;

// Web Serial state
let port = null;
let reader = null;
let writer = null;
let keepReading = false;
let lineBuffer = "";
let deviceState = "STANDBY"; // STANDBY | CALIBRATING | ARMED | BLOWING

// Parser state untuk 1 manuver
let livePoints = [];
let inSummaryBlock = false;
let pendingSummary = {};
let lastStopReason = "Normal";
let chartTick = 0;

// Chart instances
let flowVolChart = null;
let volTimeChart = null;

// =========================================================================
// INITIALIZATION
// =========================================================================
document.addEventListener("DOMContentLoaded", () => {
  if (!("serial" in navigator)) {
    document.getElementById("browserWarning").classList.remove("hidden");
    document.getElementById("btnConnect").disabled = true;
  }

  initCharts();
  bindEvents();
  renderSidebar();
  renderWorkspace();
});

function loadDB() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.subjects)) return parsed;
    }
  } catch (e) {
    console.error("Gagal memuat localStorage:", e);
  }
  return { nextSeq: 1, subjects: [] };
}

function saveDB() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
  } catch (e) {
    alert("Penyimpanan browser penuh! Segera Backup JSON atau Export Excel.");
  }
}

function getActiveSubject() {
  return db.subjects.find((s) => s.id === activeSubjectId) || null;
}

// =========================================================================
// KALKULASI KLINIS (BMI, BRINKMAN, PACK-YEARS)
// =========================================================================
function calcClinical(heightCm, weightKg, smokeStatus, cigPerDay, smokeYears) {
  const h = parseFloat(heightCm) || 0;
  const w = parseFloat(weightKg) || 0;
  const bmi = h > 0 ? +(w / Math.pow(h / 100, 2)).toFixed(1) : 0;

  const isNonSmoker = smokeStatus === "Non-Perokok";
  const cig = isNonSmoker ? 0 : (parseFloat(cigPerDay) || 0);
  const yrs = isNonSmoker ? 0 : (parseFloat(smokeYears) || 0);

  const brinkman = Math.round(cig * yrs);
  const packYears = +((cig / 20) * yrs).toFixed(2);

  let brinkmanCat = "Non-Perokok";
  if (!isNonSmoker) {
    if (brinkman === 0) brinkmanCat = smokeStatus;
    else if (brinkman < 200) brinkmanCat = "Ringan";
    else if (brinkman < 600) brinkmanCat = "Sedang";
    else brinkmanCat = "Berat";
  }

  return { bmi, brinkman, brinkmanCat, packYears };
}

// =========================================================================
// EVENT BINDINGS
// =========================================================================
function bindEvents() {
  // Serial controls
  document.getElementById("btnConnect").addEventListener("click", toggleSerial);
  document.getElementById("btnArm").addEventListener("click", () => sendSerialCommand("s"));
  document.getElementById("btnStop").addEventListener("click", () => sendSerialCommand("x"));
  document.getElementById("btnSimulate").addEventListener("click", runSimulation);
  document.getElementById("btnClearLog").addEventListener("click", () => {
    document.getElementById("serialLog").textContent = "";
  });

  // Subject CRUD
  document.getElementById("btnNewSubject").addEventListener("click", () => openSubjectModal(null));
  document.getElementById("btnEmptyAdd").addEventListener("click", () => openSubjectModal(null));
  document.getElementById("btnEditSubject").addEventListener("click", () => {
    const s = getActiveSubject();
    if (s) openSubjectModal(s);
  });
  document.getElementById("btnDeleteSubject").addEventListener("click", deleteActiveSubject);
  document.getElementById("searchSubject").addEventListener("input", renderSidebar);

  // Modal
  document.getElementById("btnCloseModal").addEventListener("click", closeSubjectModal);
  document.getElementById("btnCancelModal").addEventListener("click", closeSubjectModal);
  document.querySelector(".modal-backdrop").addEventListener("click", closeSubjectModal);
  document.getElementById("subjectForm").addEventListener("submit", handleSaveSubject);

  ["inpHeight", "inpWeight", "inpSmokeStatus", "inpCigPerDay", "inpSmokeYears"].forEach((id) => {
    document.getElementById(id).addEventListener("input", updateModalPreview);
  });

  // Export & Backup
  document.getElementById("btnExportAllXlsx").addEventListener("click", exportAllExcel);
  document.getElementById("btnExportAllCsv").addEventListener("click", exportAllCsv);
  document.getElementById("btnExportSubjectXlsx").addEventListener("click", exportActiveSubjectExcel);
  document.getElementById("btnBackupJson").addEventListener("click", backupJson);
  document.getElementById("btnRestoreJson").addEventListener("click", () => {
    document.getElementById("inputRestoreJson").click();
  });
  document.getElementById("inputRestoreJson").addEventListener("change", restoreJson);
}

// =========================================================================
// WEB SERIAL API (115200 BAUD)
// =========================================================================
async function toggleSerial() {
  if (port) {
    await disconnectSerial();
  } else {
    await connectSerial();
  }
}

async function connectSerial() {
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });

    const textEncoder = new TextEncoderStream();
    textEncoder.readable.pipeTo(port.writable);
    writer = textEncoder.writable.getWriter();

    keepReading = true;
    updateSerialUI(true);
    appendLog("[WEB] Terhubung ke ESP32-S3 (115200 baud).");
    readSerialLoop();
  } catch (err) {
    appendLog(`[WEB] Gagal terhubung: ${err.message}`);
    port = null;
    updateSerialUI(false);
  }
}

async function disconnectSerial() {
  keepReading = false;
  try {
    if (reader) {
      await reader.cancel();
      reader.releaseLock();
      reader = null;
    }
    if (writer) {
      await writer.close();
      writer = null;
    }
    if (port) {
      await port.close();
      port = null;
    }
  } catch (e) {
    console.warn("Disconnect warning:", e);
  }
  setDeviceState("STANDBY");
  updateSerialUI(false);
  appendLog("[WEB] Koneksi USB diputus.");
}

async function sendSerialCommand(cmd) {
  if (!writer) return;
  if (cmd === "s" && !getActiveSubject()) {
    alert("Pilih atau tambahkan subjek terlebih dahulu sebelum memulai tes.");
    return;
  }
  try {
    await writer.write(cmd + "\n");
    appendLog(`[WEB -> ESP32] Kirim '${cmd}'`);
  } catch (err) {
    appendLog(`[WEB] Gagal kirim perintah: ${err.message}`);
  }
}

async function readSerialLoop() {
  const decoder = new TextDecoderStream();
  const readableClosed = port.readable.pipeTo(decoder.writable);
  reader = decoder.readable.getReader();

  try {
    while (keepReading) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        lineBuffer += value;
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop();
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r/g, "").trim();
          if (line) processSerialLine(line);
        }
      }
    }
  } catch (err) {
    if (keepReading) appendLog(`[WEB] Koneksi terputus: ${err.message}`);
  } finally {
    try { reader.releaseLock(); } catch {}
    await readableClosed.catch(() => {});
  }
}

function processSerialLine(line) {
  // Jangan banjiri serial log dengan 50 baris CSV per detik
  const isCsvRow = /^\d+\.\d+,-?\d+\.\d+,-?\d+\.\d+,-?\d+\.\d+,\d+\.\d+,\d+\.\d+$/.test(line);
  if (!isCsvRow) appendLog(line);

  if (line.includes("[KALIBRASI]")) {
    setDeviceState("CALIBRATING");
    return;
  }
  if (line.includes("[ARMED]")) {
    setDeviceState("ARMED");
    livePoints = [];
    lastStopReason = "Normal";
    updateCharts();
    return;
  }
  if (line.startsWith("Time_s,")) {
    setDeviceState("BLOWING");
    livePoints = [];
    chartTick = 0;
    return;
  }
  if (isCsvRow && deviceState === "BLOWING") {
    const parts = line.split(",");
    const t = parseFloat(parts[0]);
    const flow = parseFloat(parts[4]);
    const vol = parseFloat(parts[5]);
    livePoints.push({ t, f: flow, v: vol });

    chartTick++;
    if (chartTick % 2 === 0) updateLiveTraceOnly();
    return;
  }

  if (line.startsWith("[AUTO-STOP]") || line.startsWith("[STOP MANUAL]")) {
    lastStopReason = line.replace(/^\[(AUTO-STOP|STOP MANUAL)\]\s*/, "") || "Stop Manual";
    return;
  }

  if (line.includes("HASIL SPIROMETRI")) {
    inSummaryBlock = true;
    pendingSummary = {};
    return;
  }

  if (inSummaryBlock) {
    let m;
    if ((m = line.match(/^FVC\s*:\s*([\d.]+)/i))) pendingSummary.fvc = parseFloat(m[1]);
    else if ((m = line.match(/^FEV1\s*:\s*([\d.]+)/i))) pendingSummary.fev1 = parseFloat(m[1]);
    else if ((m = line.match(/^FEV1\s*\/\s*FVC\s*:\s*([\d.]+)/i))) pendingSummary.ratio = parseFloat(m[1]);
    else if ((m = line.match(/^PEF\s*:\s*([\d.]+)/i))) pendingSummary.pef = parseFloat(m[1]);
    else if ((m = line.match(/^FEF\s*25-75%\s*:\s*([\d.]+)/i))) pendingSummary.fef2575 = parseFloat(m[1]);
    else if ((m = line.match(/^FET\s*:\s*([\d.]+)/i))) pendingSummary.fet = parseFloat(m[1]);
    else if (line.startsWith("=====") && pendingSummary.fvc !== undefined) {
      inSummaryBlock = false;
      commitRecordedTest(pendingSummary, livePoints, lastStopReason);
      livePoints = [];
      setDeviceState("STANDBY");
    }
    return;
  }

  if (line.includes("[STANDBY]") || line.includes("[BATAL]")) {
    inSummaryBlock = false;
    setDeviceState("STANDBY");
  }
}

function commitRecordedTest(summary, points, stopReason) {
  let subject = getActiveSubject();
  if (!subject) {
    // Pengaman agar data tiupan dari tombol BOOT tidak pernah hilang
    const id = `SUB-${String(db.nextSeq++).padStart(3, "0")}`;
    subject = {
      id,
      name: `Subjek ${id}`,
      gender: "Laki-laki",
      age: 20,
      height: 170,
      weight: 65,
      smokeStatus: "Non-Perokok",
      cigPerDay: 0,
      smokeYears: 0,
      respHistory: "Tidak ada",
      exercise: "Tidak",
      notes: "Dibuat otomatis saat perekaman",
      tests: []
    };
    db.subjects.unshift(subject);
    activeSubjectId = subject.id;
  }

  // Potong titik kurva agar sesuai FET hasil akhir
  const trimmed = points
    .filter((p) => p.t <= (summary.fet || 99) + 0.03)
    .map((p) => ({
      t: +p.t.toFixed(3),
      f: +p.f.toFixed(3),
      v: +p.v.toFixed(3)
    }));

  const testRecord = {
    testId: "T-" + Date.now(),
    timestamp: new Date().toISOString(),
    fvc: summary.fvc ?? 0,
    fev1: summary.fev1 ?? 0,
    ratio: summary.ratio ?? 0,
    pef: summary.pef ?? 0,
    fef2575: summary.fef2575 ?? 0,
    fet: summary.fet ?? 0,
    stopReason: stopReason || "Normal",
    points: trimmed
  };

  subject.tests.push(testRecord);
  selectedTestId = testRecord.testId;
  saveDB();
  renderSidebar();
  renderWorkspace();
}

function updateSerialUI(connected) {
  const badge = document.getElementById("serialStatusBadge");
  const btnConnect = document.getElementById("btnConnect");
  badge.textContent = connected ? "USB Terhubung" : "USB Terputus";
  badge.className = "badge " + (connected ? "badge-connected" : "badge-muted");
  btnConnect.textContent = connected ? "Putuskan USB" : "Hubungkan USB";
  document.getElementById("btnArm").disabled = !connected;
  document.getElementById("btnStop").disabled = !connected;
}

function setDeviceState(state) {
  deviceState = state;
  const badge = document.getElementById("deviceStateBadge");
  badge.textContent = state;
  const cls =
    state === "BLOWING" ? "badge-blowing" :
    state === "ARMED" || state === "CALIBRATING" ? "badge-armed" :
    "badge-idle";
  badge.className = "badge " + cls;
}

function appendLog(msg) {
  const el = document.getElementById("serialLog");
  const time = new Date().toLocaleTimeString("id-ID", { hour12: false });
  el.textContent += `[${time}] ${msg}\n`;
  if (el.textContent.length > 15000) {
    el.textContent = el.textContent.slice(-10000);
  }
  el.scrollTop = el.scrollHeight;
}

// =========================================================================
// SIMULASI TES (UNTUK UJI COBA TANPA HARDWARE)
// =========================================================================
function runSimulation() {
  if (!getActiveSubject()) {
    alert("Tambahkan subjek terlebih dahulu untuk mencoba simulasi.");
    return;
  }
  const pefTarget = +(3.8 + Math.random() * 1.4).toFixed(2);
  const fetTarget = +(2.2 + Math.random() * 1.1).toFixed(2);
  const pts = [];
  let vol = 0;
  let fev1 = 0;
  let prevFlow = 0;

  for (let t = 0; t <= fetTarget; t += 0.02) {
    const flow = t < 0.18
      ? pefTarget * (t / 0.18)
      : pefTarget * Math.exp(-1.15 * (t - 0.18));
    const clampedFlow = flow > 0.35 ? flow : 0;
    vol += 0.5 * (prevFlow + clampedFlow) * 0.02;
    prevFlow = clampedFlow;
    if (t <= 1.0) fev1 = vol;
    pts.push({ t: +t.toFixed(3), f: +clampedFlow.toFixed(3), v: +vol.toFixed(3) });
  }

  const fvc = +vol.toFixed(2);
  fev1 = +fev1.toFixed(2);
  const ratio = fvc > 0 ? +((fev1 / fvc) * 100).toFixed(1) : 0;
  const fef2575 = +(pefTarget * 0.65).toFixed(2);

  commitRecordedTest(
    { fvc, fev1, ratio, pef: pefTarget, fef2575, fet: fetTarget },
    pts,
    "Simulasi"
  );
  appendLog(`[SIMULASI] Tersimpan FVC=${fvc} L, FEV1=${fev1} L, PEF=${pefTarget} L/s.`);
}

// =========================================================================
// RENDER UI (SIDEBAR, WORKSPACE, TABEL, CHARTS)
// =========================================================================
function renderSidebar() {
  const listEl = document.getElementById("subjectList");
  const q = document.getElementById("searchSubject").value.trim().toLowerCase();
  listEl.innerHTML = "";

  const filtered = db.subjects.filter(
    (s) => s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="color:#64748b;font-size:12px;text-align:center;padding:16px;">Belum ada subjek.</div>`;
    return;
  }

  filtered.forEach((s) => {
    const div = document.createElement("div");
    div.className = "subject-item" + (s.id === activeSubjectId ? " active" : "");
    div.innerHTML = `
      <div class="subject-item-top">
        <span>${escapeHtml(s.name)}</span>
        <span class="badge badge-muted">${s.tests.length} tes</span>
      </div>
      <div class="subject-item-sub">
        <span>${s.id} • ${s.age} th • ${s.gender === "Laki-laki" ? "L" : "P"}</span>
        <span>${escapeHtml(s.smokeStatus)}</span>
      </div>
    `;
    div.addEventListener("click", () => {
      activeSubjectId = s.id;
      selectedTestId = s.tests[s.tests.length - 1]?.testId || null;
      renderSidebar();
      renderWorkspace();
    });
    listEl.appendChild(div);
  });
}

function renderWorkspace() {
  const subject = getActiveSubject();
  const emptyEl = document.getElementById("emptyState");
  const workEl = document.getElementById("workspaceContent");

  if (!subject) {
    emptyEl.classList.remove("hidden");
    workEl.classList.add("hidden");
    return;
  }

  emptyEl.classList.add("hidden");
  workEl.classList.remove("hidden");

  const calc = calcClinical(subject.height, subject.weight, subject.smokeStatus, subject.cigPerDay, subject.smokeYears);

  document.getElementById("activeSubjectName").textContent = subject.name;
  document.getElementById("activeSubjectId").textContent = subject.id;

  const smokeBadge = document.getElementById("activeSmokeBadge");
  smokeBadge.textContent = subject.smokeStatus;
  smokeBadge.className = "badge " + (subject.smokeStatus === "Non-Perokok" ? "badge-nonsmoker" : "badge-smoker");

  document.getElementById("activeSubjectMeta").innerHTML = `
    <span>JK: <b>${subject.gender}</b></span>
    <span>Umur: <b>${subject.age} th</b></span>
    <span>TB/BB: <b>${subject.height} cm / ${subject.weight} kg</b> (BMI <b>${calc.bmi}</b>)</span>
    <span>Brinkman: <b>${calc.brinkman}</b> (${calc.brinkmanCat})</span>
    <span>Pack-Years: <b>${calc.packYears}</b></span>
    <span>Riwayat: <b>${escapeHtml(subject.respHistory)}</b></span>
    <span>Olahraga: <b>${subject.exercise}</b></span>
    ${subject.notes ? `<span>Catatan: <b>${escapeHtml(subject.notes)}</b></span>` : ""}
  `;

  // Pilih tes yang ditampilkan di kartu metrik
  const activeTest =
    subject.tests.find((t) => t.testId === selectedTestId) ||
    subject.tests[subject.tests.length - 1] ||
    null;

  document.getElementById("valFvc").textContent = activeTest ? activeTest.fvc.toFixed(2) : "-";
  document.getElementById("valFev1").textContent = activeTest ? activeTest.fev1.toFixed(2) : "-";
  document.getElementById("valRatio").textContent = activeTest ? activeTest.ratio.toFixed(1) : "-";
  document.getElementById("valPef").textContent = activeTest ? activeTest.pef.toFixed(2) : "-";
  document.getElementById("valFef").textContent = activeTest ? activeTest.fef2575.toFixed(2) : "-";
  document.getElementById("valFet").textContent = activeTest ? activeTest.fet.toFixed(2) : "-";

  // Tabel tes
  document.getElementById("testCountLabel").textContent = subject.tests.length;
  const tbody = document.getElementById("testsTableBody");
  tbody.innerHTML = "";

  if (subject.tests.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;color:#64748b;padding:18px;">Belum ada rekaman tes untuk subjek ini.</td></tr>`;
  } else {
    subject.tests.forEach((t, idx) => {
      const tr = document.createElement("tr");
      if (activeTest && t.testId === activeTest.testId) tr.className = "selected-row";
      const timeStr = new Date(t.timestamp).toLocaleString("id-ID", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
      });
      tr.innerHTML = `
        <td><b>Tes ${idx + 1}</b></td>
        <td>${timeStr}</td>
        <td><b>${t.fvc.toFixed(2)}</b></td>
        <td>${t.fev1.toFixed(2)}</td>
        <td>${t.ratio.toFixed(1)}%</td>
        <td>${t.pef.toFixed(2)}</td>
        <td>${t.fef2575.toFixed(2)}</td>
        <td>${t.fet.toFixed(2)}</td>
        <td>${escapeHtml(t.stopReason)}</td>
        <td><button class="btn btn-danger-outline btn-sm btn-del-test" data-id="${t.testId}">Hapus</button></td>
      `;
      tr.addEventListener("click", (e) => {
        if (e.target.classList.contains("btn-del-test")) return;
        selectedTestId = t.testId;
        renderWorkspace();
      });
      tr.querySelector(".btn-del-test").addEventListener("click", () => {
        if (confirm(`Hapus Tes ${idx + 1} milik ${subject.name}?`)) {
          subject.tests = subject.tests.filter((x) => x.testId !== t.testId);
          if (selectedTestId === t.testId) selectedTestId = null;
          saveDB();
          renderSidebar();
          renderWorkspace();
        }
      });
      tbody.appendChild(tr);
    });
  }

  updateCharts();
}

// =========================================================================
// CHARTS (CHART.JS)
// =========================================================================
function initCharts() {
  const commonOpts = (xLabel, yLabel) => ({
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    elements: { point: { radius: 0 } },
    scales: {
      x: { type: "linear", min: 0, title: { display: true, text: xLabel } },
      y: { type: "linear", min: 0, title: { display: true, text: yLabel } }
    },
    plugins: { legend: { position: "bottom", labels: { boxWidth: 12, font: { size: 11 } } } }
  });

  flowVolChart = new Chart(document.getElementById("flowVolChart"), {
    type: "line",
    data: { datasets: [] },
    options: commonOpts("Volume (L)", "Flow (L/s)")
  });

  volTimeChart = new Chart(document.getElementById("volTimeChart"), {
    type: "line",
    data: { datasets: [] },
    options: commonOpts("Waktu (detik)", "Volume (L)")
  });
}

function updateCharts() {
  const subject = getActiveSubject();
  const fvDatasets = [];
  const vtDatasets = [];

  if (subject) {
    subject.tests.forEach((t, idx) => {
      const color = PALETTE[idx % PALETTE.length];
      const isSel = t.testId === selectedTestId;
      fvDatasets.push({
        label: `Tes ${idx + 1}`,
        data: (t.points || []).map((p) => ({ x: p.v, y: p.f })),
        borderColor: color,
        borderWidth: isSel ? 2.6 : 1.5,
        fill: false,
        tension: 0.15
      });
      vtDatasets.push({
        label: `Tes ${idx + 1}`,
        data: (t.points || []).map((p) => ({ x: p.t, y: p.v })),
        borderColor: color,
        borderWidth: isSel ? 2.6 : 1.5,
        fill: false,
        tension: 0.15
      });
    });
  }

  // Dataset khusus live streaming
  fvDatasets.push({
    label: "Live",
    data: livePoints.map((p) => ({ x: p.v, y: p.f })),
    borderColor: "#dc2626",
    borderWidth: 2.5,
    borderDash: [4, 3],
    fill: false
  });
  vtDatasets.push({
    label: "Live",
    data: livePoints.map((p) => ({ x: p.t, y: p.v })),
    borderColor: "#dc2626",
    borderWidth: 2.5,
    borderDash: [4, 3],
    fill: false
  });

  flowVolChart.data.datasets = fvDatasets;
  volTimeChart.data.datasets = vtDatasets;
  flowVolChart.update("none");
  volTimeChart.update("none");
}

function updateLiveTraceOnly() {
  const fvLast = flowVolChart.data.datasets[flowVolChart.data.datasets.length - 1];
  const vtLast = volTimeChart.data.datasets[volTimeChart.data.datasets.length - 1];
  if (!fvLast || !vtLast) return;

  fvLast.data = livePoints.map((p) => ({ x: p.v, y: p.f }));
  vtLast.data = livePoints.map((p) => ({ x: p.t, y: p.v }));
  flowVolChart.update("none");
  volTimeChart.update("none");
}

// =========================================================================
// MODAL SUBJEK CRUD
// =========================================================================
function openSubjectModal(subject) {
  document.getElementById("modalTitle").textContent = subject ? "Edit Biodata Subjek" : "Tambah Subjek Baru";
  document.getElementById("inpId").value = subject ? subject.id : "";
  document.getElementById("inpName").value = subject ? subject.name : "";
  document.getElementById("inpGender").value = subject ? subject.gender : "Laki-laki";
  document.getElementById("inpAge").value = subject ? subject.age : "";
  document.getElementById("inpHeight").value = subject ? subject.height : "";
  document.getElementById("inpWeight").value = subject ? subject.weight : "";
  document.getElementById("inpSmokeStatus").value = subject ? subject.smokeStatus : "Non-Perokok";
  document.getElementById("inpCigPerDay").value = subject ? subject.cigPerDay : 0;
  document.getElementById("inpSmokeYears").value = subject ? subject.smokeYears : 0;
  document.getElementById("inpRespHistory").value = subject ? subject.respHistory : "Tidak ada";
  document.getElementById("inpExercise").value = subject ? subject.exercise : "Tidak";
  document.getElementById("inpNotes").value = subject ? subject.notes : "";

  updateModalPreview();
  document.getElementById("subjectModal").classList.remove("hidden");
  document.getElementById("inpName").focus();
}

function closeSubjectModal() {
  document.getElementById("subjectModal").classList.add("hidden");
}

function updateModalPreview() {
  const status = document.getElementById("inpSmokeStatus").value;
  const isNon = status === "Non-Perokok";
  document.getElementById("inpCigPerDay").disabled = isNon;
  document.getElementById("inpSmokeYears").disabled = isNon;

  const calc = calcClinical(
    document.getElementById("inpHeight").value,
    document.getElementById("inpWeight").value,
    status,
    document.getElementById("inpCigPerDay").value,
    document.getElementById("inpSmokeYears").value
  );

  document.getElementById("prevBmi").textContent = calc.bmi || "-";
  document.getElementById("prevBrinkman").textContent = `${calc.brinkman} (${calc.brinkmanCat})`;
  document.getElementById("prevPackYears").textContent = calc.packYears;
}

function handleSaveSubject(e) {
  e.preventDefault();
  const existingId = document.getElementById("inpId").value;
  const status = document.getElementById("inpSmokeStatus").value;
  const payload = {
    name: document.getElementById("inpName").value.trim(),
    gender: document.getElementById("inpGender").value,
    age: parseInt(document.getElementById("inpAge").value, 10),
    height: parseFloat(document.getElementById("inpHeight").value),
    weight: parseFloat(document.getElementById("inpWeight").value),
    smokeStatus: status,
    cigPerDay: status === "Non-Perokok" ? 0 : (parseFloat(document.getElementById("inpCigPerDay").value) || 0),
    smokeYears: status === "Non-Perokok" ? 0 : (parseFloat(document.getElementById("inpSmokeYears").value) || 0),
    respHistory: document.getElementById("inpRespHistory").value,
    exercise: document.getElementById("inpExercise").value,
    notes: document.getElementById("inpNotes").value.trim()
  };

  if (existingId) {
    const target = db.subjects.find((s) => s.id === existingId);
    if (target) Object.assign(target, payload);
  } else {
    const newId = `SUB-${String(db.nextSeq++).padStart(3, "0")}`;
    db.subjects.unshift({ id: newId, ...payload, tests: [] });
    activeSubjectId = newId;
    selectedTestId = null;
  }

  saveDB();
  closeSubjectModal();
  renderSidebar();
  renderWorkspace();
}

function deleteActiveSubject() {
  const s = getActiveSubject();
  if (!s) return;
  if (!confirm(`Hapus subjek "${s.name}" beserta seluruh ${s.tests.length} data tesnya?`)) return;

  db.subjects = db.subjects.filter((x) => x.id !== s.id);
  activeSubjectId = db.subjects[0]?.id || null;
  selectedTestId = null;
  saveDB();
  renderSidebar();
  renderWorkspace();
}

// =========================================================================
// EXPORT EXCEL (.XLSX), CSV, & BACKUP JSON
// =========================================================================
function buildLongTableRows(subjects) {
  const rows = [];
  subjects.forEach((s) => {
    const calc = calcClinical(s.height, s.weight, s.smokeStatus, s.cigPerDay, s.smokeYears);
    if (s.tests.length === 0) {
      rows.push({
        Subject_ID: s.id,
        Nama: s.name,
        Jenis_Kelamin: s.gender,
        Umur_th: s.age,
        TB_cm: s.height,
        BB_kg: s.weight,
        BMI: calc.bmi,
        Status_Merokok: s.smokeStatus,
        Batang_per_Hari: s.cigPerDay,
        Lama_Merokok_th: s.smokeYears,
        Indeks_Brinkman: calc.brinkman,
        Kategori_Brinkman: calc.brinkmanCat,
        Pack_Years: calc.packYears,
        Riwayat_Pernapasan: s.respHistory,
        Olahraga_Rutin: s.exercise,
        Catatan: s.notes,
        Tes_Ke: "",
        Waktu_Tes: "",
        FVC_L: "",
        FEV1_L: "",
        FEV1_FVC_pct: "",
        PEF_Ls: "",
        FEF25_75_Ls: "",
        FET_s: "",
        Status_Stop: ""
      });
    } else {
      s.tests.forEach((t, idx) => {
        rows.push({
          Subject_ID: s.id,
          Nama: s.name,
          Jenis_Kelamin: s.gender,
          Umur_th: s.age,
          TB_cm: s.height,
          BB_kg: s.weight,
          BMI: calc.bmi,
          Status_Merokok: s.smokeStatus,
          Batang_per_Hari: s.cigPerDay,
          Lama_Merokok_th: s.smokeYears,
          Indeks_Brinkman: calc.brinkman,
          Kategori_Brinkman: calc.brinkmanCat,
          Pack_Years: calc.packYears,
          Riwayat_Pernapasan: s.respHistory,
          Olahraga_Rutin: s.exercise,
          Catatan: s.notes,
          Tes_Ke: idx + 1,
          Waktu_Tes: new Date(t.timestamp).toLocaleString("id-ID"),
          FVC_L: t.fvc,
          FEV1_L: t.fev1,
          FEV1_FVC_pct: t.ratio,
          PEF_Ls: t.pef,
          FEF25_75_Ls: t.fef2575,
          FET_s: t.fet,
          Status_Stop: t.stopReason
        });
      });
    }
  });
  return rows;
}

function buildSummaryRows(subjects) {
  const avg = (arr) => (arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) : "");
  const max = (arr) => (arr.length ? +Math.max(...arr).toFixed(2) : "");

  return subjects.map((s) => {
    const calc = calcClinical(s.height, s.weight, s.smokeStatus, s.cigPerDay, s.smokeYears);
    const fvcs = s.tests.map((t) => t.fvc);
    const fev1s = s.tests.map((t) => t.fev1);
    const ratios = s.tests.map((t) => t.ratio);
    const pefs = s.tests.map((t) => t.pef);
    const fefs = s.tests.map((t) => t.fef2575);

    return {
      Subject_ID: s.id,
      Nama: s.name,
      Jenis_Kelamin: s.gender,
      Umur_th: s.age,
      TB_cm: s.height,
      BB_kg: s.weight,
      BMI: calc.bmi,
      Status_Merokok: s.smokeStatus,
      Indeks_Brinkman: calc.brinkman,
      Kategori_Brinkman: calc.brinkmanCat,
      Pack_Years: calc.packYears,
      Riwayat_Pernapasan: s.respHistory,
      Olahraga_Rutin: s.exercise,
      Jumlah_Tes: s.tests.length,
      Best_FVC_L: max(fvcs),
      Best_FEV1_L: max(fev1s),
      Best_PEF_Ls: max(pefs),
      Mean_FVC_L: avg(fvcs),
      Mean_FEV1_L: avg(fev1s),
      Mean_FEV1_FVC_pct: avg(ratios),
      Mean_PEF_Ls: avg(pefs),
      Mean_FEF25_75_Ls: avg(fefs)
    };
  });
}

function exportAllExcel() {
  if (db.subjects.length === 0) return alert("Belum ada data untuk di-export.");
  const wb = XLSX.utils.book_new();
  const wsAll = XLSX.utils.json_to_sheet(buildLongTableRows(db.subjects));
  const wsSum = XLSX.utils.json_to_sheet(buildSummaryRows(db.subjects));
  XLSX.utils.book_append_sheet(wb, wsAll, "Semua_Tes");
  XLSX.utils.book_append_sheet(wb, wsSum, "Ringkasan_Subjek");

  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `Data_Spirometri_Semua_${stamp}.xlsx`);
}

function exportAllCsv() {
  if (db.subjects.length === 0) return alert("Belum ada data untuk di-export.");
  const ws = XLSX.utils.json_to_sheet(buildLongTableRows(db.subjects));
  const csv = XLSX.utils.sheet_to_csv(ws);
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob(csv, `Data_Spirometri_Semua_${stamp}.csv`, "text/csv;charset=utf-8;");
}

function exportActiveSubjectExcel() {
  const s = getActiveSubject();
  if (!s) return;

  const wb = XLSX.utils.book_new();
  const wsTests = XLSX.utils.json_to_sheet(buildLongTableRows([s]));
  XLSX.utils.book_append_sheet(wb, wsTests, "Biodata_dan_Tes");

  // Sheet 2: Data kurva mentah 50 Hz untuk plotting di Python/MATLAB
  const curveRows = [];
  s.tests.forEach((t, idx) => {
    (t.points || []).forEach((p) => {
      curveRows.push({
        Subject_ID: s.id,
        Nama: s.name,
        Tes_Ke: idx + 1,
        Time_s: p.t,
        Flow_Ls: p.f,
        Volume_L: p.v
      });
    });
  });
  if (curveRows.length > 0) {
    const wsCurve = XLSX.utils.json_to_sheet(curveRows);
    XLSX.utils.book_append_sheet(wb, wsCurve, "Kurva_50Hz");
  }

  const safeName = s.name.replace(/[^a-z0-9]/gi, "_");
  XLSX.writeFile(wb, `Spirometri_${s.id}_${safeName}.xlsx`);
}

function backupJson() {
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob(JSON.stringify(db, null, 2), `Backup_Spirometer_${stamp}.json`, "application/json");
}

function restoreJson(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const parsed = JSON.parse(ev.target.result);
      if (!Array.isArray(parsed.subjects)) throw new Error("Format tidak valid");
      if (!confirm(`Timpa data saat ini dengan ${parsed.subjects.length} subjek dari file backup?`)) return;
      db = parsed;
      activeSubjectId = db.subjects[0]?.id || null;
      selectedTestId = null;
      saveDB();
      renderSidebar();
      renderWorkspace();
      alert("Data berhasil dipulihkan.");
    } catch (err) {
      alert("Gagal membaca file backup JSON: " + err.message);
    }
  };
  reader.readAsText(file);
  e.target.value = "";
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
