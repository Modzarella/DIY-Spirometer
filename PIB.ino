#include <Wire.h>
#include <Adafruit_BMP280.h>

// --- Konfigurasi Pin ESP32-S3 ---
#define I2C_SDA   8
#define I2C_SCL   9
#define BTN_START 0 // Tombol BOOT bawaan ESP32-S3 (aktif LOW)

Adafruit_BMP280 bmp1; // P1 (Hulu / Pipa 3/4")  -> SDO ke GND (0x76)
Adafruit_BMP280 bmp2; // P2 (Leher / Pipa 1/2") -> SDO ke 3.3V (0x77)

// =========================================================================
// 1. KONSTANTA GEOMETRI VENTURI & KALIBRASI KOMPARATIF
// =========================================================================
const float D1_MM = 23.0; // Diameter dalam pipa PVC 3/4"
const float D2_MM = 18.0; // Diameter dalam pipa PVC 1/2"

// Parameter kalibrasi (total koreksi efektif = 1.365x terhadap RHO 1.204)
const float RHO = 1.024; // Densitas udara ekspirasi BTPS (~37 C, ~93.5 kPa)
float Cd        = 0.95;  // Koefisien discharge Venturi (tetap realistis <= 1.0)
float CAL_GAIN  = 1.259; // Faktor koreksi empiris hasil kalibrasi komparatif (FVC)

const float D1     = D1_MM / 1000.0;
const float D2     = D2_MM / 1000.0;
const float AREA_2 = 3.14159265 * (D2 * D2) / 4.0;
const float BETA4  = pow(D2 / D1, 4);
const float K_FLOW = 1000.0 * AREA_2 * sqrt(2.0 / (RHO * (1.0 - BETA4))); // Konversi ke L/s

// =========================================================================
// 2. PARAMETER SAMPLING 50 Hz, FILTER & AUTO-STOP (HYSTERESIS + ANTI-DRIFT)
// =========================================================================
const unsigned long SAMPLE_INTERVAL_US = 20000; // 20 ms = 50 Hz
unsigned long lastSampleTime = 0;

// Moving average 2 sampel (40 ms) agar puncak PEF tetap tajam
const int MA_WINDOW = 2;
float dpBuffer[MA_WINDOW] = {0};
int maIndex = 0;

// Ambang batas tekanan normal (Pa)
const float DP_START_THRESHOLD = 6.0; // Mulai rekam saat dP >= 6.0 Pa
const float DP_STOP_THRESHOLD  = 3.0; // Berhenti normal jika dP < 3.0 Pa selama 500 ms
const float DP_NOISE_FLOOR     = 2.2; // Flow dinolkan jika dP < 2.2 Pa
const int   STOP_HOLD_SAMPLES  = 25;  // 25 sampel x 20 ms = 500 ms

// Deteksi anti-thermal-drift (flat-line di ekor tiupan)
const float DRIFT_MIN_TIME_S   = 1.5; // Baru aktif setelah 1.5 detik (FEV1 & PEF aman)
const float DRIFT_MAX_DP       = 5.5; // Hanya cek flat-line jika dP < 5.5 Pa
const float DRIFT_BAND_PA      = 2.0; // Rentang max-min dP <= 2.0 Pa (toleransi noise BMP280)
const int   DRIFT_HOLD_SAMPLES = 30;  // 30 sampel x 20 ms = 600 ms datar -> auto-stop & potong ekor

// Offset & nilai relatif terpisah untuk diagnostik P1 vs P2
float offset_P1   = 0.0;
float offset_P2   = 0.0;
float offset_dP   = 0.0;
float last_P1_rel = 0.0;
float last_P2_rel = 0.0;

// Buffer penyimpanan 1 manuver penuh (maksimal 10 detik @ 50 Hz)
const int MAX_SAMPLES = 500;
float tArr[MAX_SAMPLES];
float dpArr[MAX_SAMPLES];
float flowArr[MAX_SAMPLES];
float volArr[MAX_SAMPLES];

bool isArmed = false;
bool isBlowing = false;
int sampleCount = 0;
int lowFlowCounter = 0;
int tailTrim = 0;
float currentVol = 0.0;
float prevFlow = 0.0;
float pef_Ls = 0.0;

void clearSerialBuffer() {
  while (Serial.available()) Serial.read();
}

void setupSensor(Adafruit_BMP280 &sensor, uint8_t addr, const char* label) {
  if (!sensor.begin(addr)) {
    Serial.printf("[ERROR] %s (0x%X) tidak terdeteksi! Periksa kabel.\n", label, addr);
    while (1) delay(100);
  }
  // 50 Hz Balanced Mode: Oversampling X4 + Filter IIR X4
  sensor.setSampling(Adafruit_BMP280::MODE_NORMAL,
                     Adafruit_BMP280::SAMPLING_X1,   // Suhu
                     Adafruit_BMP280::SAMPLING_X4,   // Tekanan
                     Adafruit_BMP280::FILTER_X4,     // Filter IIR
                     Adafruit_BMP280::STANDBY_MS_1); // Standby minimal
}

void calibrateZero() {
  Serial.println("\n[KALIBRASI] Auto-zeroing 1 detik... Jangan ditiup!");

  // Buang 10 sampel awal agar filter IIR internal stabil
  for (int i = 0; i < 10; i++) {
    bmp1.readPressure();
    bmp2.readPressure();
    delay(20);
  }

  float sum1 = 0.0, sum2 = 0.0;
  const int N = 50; // 50 sampel x 20 ms = 1 detik
  for (int i = 0; i < N; i++) {
    sum1 += bmp1.readPressure();
    sum2 += bmp2.readPressure();
    delay(20);
  }
  offset_P1 = sum1 / N;
  offset_P2 = sum2 / N;
  offset_dP = offset_P1 - offset_P2;

  for (int i = 0; i < MA_WINDOW; i++) dpBuffer[i] = 0.0;
  maIndex = 0;

  Serial.printf("[OK] Base P1 = %.1f Pa | Base P2 = %.1f Pa | Offset dP = %.2f Pa.\n",
                offset_P1, offset_P2, offset_dP);
}

void armSystem() {
  clearSerialBuffer();
  calibrateZero();
  lastSampleTime = micros();
  isArmed = true;
  Serial.println(">>> [ARMED] Tarik napas penuh, lalu tiup eksplosif! (Ketik 'x' untuk batal/stop) <<<\n");
}

float getFilteredDP() {
  last_P1_rel = bmp1.readPressure() - offset_P1;
  last_P2_rel = bmp2.readPressure() - offset_P2;
  float rawDP = last_P1_rel - last_P2_rel;

  dpBuffer[maIndex] = rawDP;
  maIndex = (maIndex + 1) % MA_WINDOW;

  float sum = 0.0;
  for (int i = 0; i < MA_WINDOW; i++) sum += dpBuffer[i];
  float avg = sum / MA_WINDOW;
  return (avg > 0.0) ? avg : 0.0;
}

bool isThermalDriftFlatline(float elapsed_s) {
  if (elapsed_s < DRIFT_MIN_TIME_S || sampleCount < DRIFT_HOLD_SAMPLES) {
    return false;
  }

  float winMin = dpArr[sampleCount - DRIFT_HOLD_SAMPLES];
  float winMax = winMin;

  for (int i = sampleCount - DRIFT_HOLD_SAMPLES + 1; i < sampleCount; i++) {
    if (dpArr[i] < winMin) winMin = dpArr[i];
    if (dpArr[i] > winMax) winMax = dpArr[i];
  }

  return (winMax < DRIFT_MAX_DP && (winMax - winMin) <= DRIFT_BAND_PA);
}

void analyzeAndPrintResults() {
  int validEnd = sampleCount - tailTrim - 1;
  if (validEnd >= sampleCount) validEnd = sampleCount - 1;
  if (validEnd < 0) validEnd = 0;

  if (validEnd < 2) {
    Serial.println("[BATAL] Tiupan terlalu singkat.\n");
    return;
  }

  float fvc = volArr[validEnd];
  float fet = tArr[validEnd];

  // Cari FEV1 dengan interpolasi linear tepat pada t = 1.0 detik
  float fev1 = fvc;
  for (int i = 1; i <= validEnd; i++) {
    if (tArr[i] >= 1.0) {
      float t0 = tArr[i - 1], t1 = tArr[i];
      float v0 = volArr[i - 1], v1 = volArr[i];
      fev1 = (t1 > t0) ? (v0 + (v1 - v0) * ((1.0 - t0) / (t1 - t0))) : v1;
      break;
    }
  }

  float ratio = (fvc > 0.01) ? (fev1 / fvc) * 100.0 : 0.0;

  // Hitung FEF 25-75%
  float v25 = 0.25 * fvc;
  float v75 = 0.75 * fvc;
  float t25 = -1.0, t75 = -1.0;

  for (int i = 0; i <= validEnd; i++) {
    if (t25 < 0.0 && volArr[i] >= v25) t25 = tArr[i];
    if (t75 < 0.0 && volArr[i] >= v75) {
      t75 = tArr[i];
      break;
    }
  }
  float fef25_75 = (t75 > t25 && t25 >= 0.0) ? ((v75 - v25) / (t75 - t25)) : 0.0;

  Serial.println("\n================ HASIL SPIROMETRI ================");
  Serial.printf("FVC          : %.2f L\n", fvc);
  Serial.printf("FEV1         : %.2f L\n", fev1);
  Serial.printf("FEV1 / FVC   : %.1f %%\n", ratio);
  Serial.printf("PEF          : %.2f L/s  (%.0f L/menit)\n", pef_Ls, pef_Ls * 60.0);
  Serial.printf("FEF 25-75%%   : %.2f L/s\n", fef25_75);
  Serial.printf("FET          : %.2f detik\n", fet);
  Serial.println("==================================================\n");
}

void finishMeasurement(const char* reason) {
  isBlowing = false;
  isArmed = false;
  Serial.println(reason);
  analyzeAndPrintResults();
  clearSerialBuffer();
  Serial.println("[STANDBY] Ketik 's' + Enter (atau tekan tombol BOOT) untuk tes berikutnya.");
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  pinMode(BTN_START, INPUT_PULLUP);

  Serial.println("=== SPIROMETER VENTURI ESP32-S3 (TERKALIBRASI + ANTI-DRIFT) ===");
  Serial.printf("[CONFIG] RHO=%.3f kg/m3 | Cd=%.2f | CAL_GAIN=%.3f\n", RHO, Cd, CAL_GAIN);
  Serial.printf("[THRESH] START=%.1f Pa | STOP=%.1f Pa | DRIFT<%.1f Pa (band %.1f Pa)\n",
                DP_START_THRESHOLD, DP_STOP_THRESHOLD, DRIFT_MAX_DP, DRIFT_BAND_PA);

  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setClock(400000); // Ubah ke 100000 jika I2C kurang stabil

  setupSensor(bmp1, 0x76, "BMP1 (P1)");
  setupSensor(bmp2, 0x77, "BMP2 (P2)");

  Serial.println("\n[STANDBY] Ketik 's' + Enter (atau tekan tombol BOOT) untuk mulai tes.");
}

void loop() {
  // 1. Mode STANDBY: menunggu trigger manual
  if (!isArmed && !isBlowing) {
    if (Serial.available()) {
      char cmd = Serial.read();
      if (cmd == 's' || cmd == 'S') {
        armSystem();
      }
    }
    if (digitalRead(BTN_START) == LOW) {
      delay(200);
      while (digitalRead(BTN_START) == LOW) delay(10);
      armSystem();
    }
    return;
  }

  // Perintah batal/stop manual ('x') saat ARMED atau sedang merekam
  if (Serial.available()) {
    char cmd = Serial.read();
    if (cmd == 'x' || cmd == 'X') {
      if (isBlowing) {
        tailTrim = lowFlowCounter;
        finishMeasurement("[STOP MANUAL]");
      } else {
        isArmed = false;
        clearSerialBuffer();
        Serial.println("[BATAL] Kembali ke STANDBY. Ketik 's' atau tekan BOOT untuk mulai.");
      }
      return;
    }
  }

  // 2. Sampling presisi 50 Hz (20 ms)
  unsigned long now = micros();
  if (now - lastSampleTime >= SAMPLE_INTERVAL_US) {
    float dt = (now - lastSampleTime) / 1000000.0;
    if (dt > 0.05) dt = 0.02; // Pengaman agar dt tidak melonjak
    lastSampleTime = now;

    float dP = getFilteredDP();

    // Deteksi awal tiupan
    if (!isBlowing && dP >= DP_START_THRESHOLD) {
      isBlowing = true;
      sampleCount = 0;
      lowFlowCounter = 0;
      tailTrim = 0;
      currentVol = 0.0;
      prevFlow = 0.0;
      pef_Ls = 0.0;
      Serial.println("Time_s,P1_rel_Pa,P2_rel_Pa,dP_Pa,Flow_Ls,Volume_L");
    }

    // Perekaman selama tiupan berlangsung
    if (isBlowing) {
      float flow_Ls = (dP >= DP_NOISE_FLOOR) ? (CAL_GAIN * Cd * K_FLOW * sqrt(dP)) : 0.0;
      currentVol += 0.5 * (prevFlow + flow_Ls) * dt;
      prevFlow = flow_Ls;

      if (flow_Ls > pef_Ls) pef_Ls = flow_Ls;

      float elapsed_s = (sampleCount == 0) ? 0.0 : (tArr[sampleCount - 1] + dt);

      if (sampleCount < MAX_SAMPLES) {
        tArr[sampleCount] = elapsed_s;
        dpArr[sampleCount] = dP;
        flowArr[sampleCount] = flow_Ls;
        volArr[sampleCount] = currentVol;
        sampleCount++;
      }

      Serial.printf("%.3f,%.2f,%.2f,%.2f,%.3f,%.3f\n",
                    elapsed_s, last_P1_rel, last_P2_rel, dP, flow_Ls, currentVol);

      // 1) Deteksi akhir tiupan normal dengan hysteresis
      if (dP < DP_STOP_THRESHOLD) {
        lowFlowCounter++;
      } else if (dP > DP_STOP_THRESHOLD + 1.0) {
        lowFlowCounter = 0;
      }

      if (lowFlowCounter >= STOP_HOLD_SAMPLES) {
        tailTrim = lowFlowCounter;
        finishMeasurement("[AUTO-STOP] Aliran selesai normal.");
      }
      // 2) Deteksi flat-line thermal drift di ekor tiupan
      else if (isThermalDriftFlatline(elapsed_s)) {
        tailTrim = DRIFT_HOLD_SAMPLES;
        finishMeasurement("[AUTO-STOP] Thermal drift / flat-line terdeteksi (ekor dipotong).");
      }
      // 3) Pengaman batas maksimal 10 detik
      else if (sampleCount >= MAX_SAMPLES) {
        tailTrim = lowFlowCounter;
        finishMeasurement("[AUTO-STOP] Batas waktu maksimal 10 detik.");
      }
    }
  }
}
