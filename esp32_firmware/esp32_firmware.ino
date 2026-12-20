/**
 * ============================================================================
 * POWERWATCH IoT v3.0 - FIRMWARE ESP32 (Dead Man's Switch + Telemetría)
 * ============================================================================
 * Placa: ESP32 Dev Module / NodeMCU-32S / ESP32-WROOM
 * Novedades v3.0:
 * - Envía uptime real en segundos (64-bit, sin overflow a los 49 días) para que
 *   el servidor distinga automáticamente "Corte Eléctrico" vs "Caída de Internet".
 * - Envía motivo del último reinicio (POWERON, BROWNOUT, WDT, etc.) y señal Wi-Fi (RSSI).
 * - Reintento rápido automático (3s) si falla una petición HTTP puntual.
 * ============================================================================
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <esp_system.h>
#include <esp_timer.h>

// ============================================================================
// 1. CONFIGURACIÓN DE RED Y SERVIDOR
// ============================================================================
const char* WIFI_SSID       = "Oikos";
const char* WIFI_PASSWORD   = "madretierraparirasfelicidad";
const char* SERVER_BASE_URL = "https://electricidad-cuji.onrender.com";
const char* PING_SECRET_KEY = "madretierraparirasfelicidad";

// Intervalo de ping: 30 segundos (al cargar este firmware, puedes bajar GRACE_PERIOD_SECONDS en Render a 100s)
const unsigned long PING_INTERVAL_MS = 30000;
const int LED_PIN = 2;

unsigned long lastPingMillis = 0;
unsigned long pingCount = 0;
String bootResetReason = "UNKNOWN";

String getResetReasonName(esp_reset_reason_t reason) {
  switch (reason) {
    case ESP_RST_POWERON:  return "POWERON";
    case ESP_RST_SW:       return "SW";
    case ESP_RST_PANIC:    return "PANIC";
    case ESP_RST_INT_WDT:  return "INT_WDT";
    case ESP_RST_TASK_WDT: return "TASK_WDT";
    case ESP_RST_WDT:      return "WDT";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    default:               return "OTHER";
  }
}

void blinkLed(int times, int delayMs) {
  for (int i = 0; i < times; i++) {
    digitalWrite(LED_PIN, HIGH);
    delay(delayMs);
    digitalWrite(LED_PIN, LOW);
    if (i < times - 1) delay(delayMs);
  }
}

void connectToWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.println("\n-------------------------------------------");
  Serial.printf("[WIFI] Conectando a red: %s\n", WIFI_SSID);

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    Serial.print(".");
    digitalWrite(LED_PIN, !digitalRead(LED_PIN));
    attempts++;
  }

  digitalWrite(LED_PIN, LOW);

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n[WIFI] ¡Conexión exitosa!");
    Serial.printf("[WIFI] IP: %s | RSSI: %d dBm\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
    Serial.println("-------------------------------------------");
    blinkLed(3, 100);
  } else {
    Serial.println("\n[WIFI] No se pudo conectar. Reintentando en el siguiente ciclo.");
  }
}

bool executePingRequest() {
  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(15000);

  HTTPClient http;
  unsigned long long uptimeSec = (unsigned long long)(esp_timer_get_time() / 1000000ULL);
  int rssi = WiFi.RSSI();

  String fullUrl = String(SERVER_BASE_URL)
    + "/api/ping?key=" + String(PING_SECRET_KEY)
    + "&uptime=" + String((unsigned long)uptimeSec)
    + "&resetReason=" + bootResetReason
    + "&rssi=" + String(rssi);

  if (!http.begin(client, fullUrl)) {
    Serial.println("[PING] No se pudo inicializar HTTP.");
    return false;
  }

  http.setTimeout(15000);
  http.addHeader("User-Agent", "ESP32-PowerWatch/3.0");

  unsigned long startReq = millis();
  int httpResponseCode = http.GET();
  unsigned long responseTime = millis() - startReq;

  bool success = false;
  if (httpResponseCode > 0) {
    Serial.printf("[PING] HTTP %d (%lu ms) | uptime=%lus | RSSI=%d dBm\n",
                  httpResponseCode, responseTime, (unsigned long)uptimeSec, rssi);
    if (httpResponseCode == 200) {
      Serial.printf("[PING] OK: %s\n", http.getString().c_str());
      blinkLed(2, 80);
      success = true;
    } else {
      blinkLed(1, 400);
    }
  } else {
    Serial.printf("[PING] Error HTTP: %s\n", http.errorToString(httpResponseCode).c_str());
    blinkLed(4, 50);
  }

  http.end();
  return success;
}

void sendPing() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[PING] Sin Wi-Fi, reconectando...");
    connectToWiFi();
    if (WiFi.status() != WL_CONNECTED) return;
  }

  pingCount++;
  Serial.printf("\n[PING #%lu] Enviando latido...\n", pingCount);

  if (!executePingRequest()) {
    Serial.println("[PING] Reintentando en 3 segundos...");
    delay(3000);
    if (WiFi.status() == WL_CONNECTED) {
      executePingRequest();
    }
  }
}

void setup() {
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);

  Serial.begin(115200);
  delay(1500);

  bootResetReason = getResetReasonName(esp_reset_reason());

  Serial.println("\n=======================================================");
  Serial.println("  POWERWATCH IoT v3.0 - MONITOR DE APAGONES           ");
  Serial.printf("  Motivo de arranque: %s\n", bootResetReason.c_str());
  Serial.println("=======================================================");

  connectToWiFi();
  sendPing();
  lastPingMillis = millis();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectToWiFi();
  }

  unsigned long currentMillis = millis();
  if (currentMillis - lastPingMillis >= PING_INTERVAL_MS) {
    lastPingMillis = currentMillis;
    sendPing();
  }

  delay(50);
}
